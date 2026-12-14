import { type LogLineView, logsApi } from "@sfly/schema";
import { apiUrl, callApi } from "#/lib/api";
import { readerKey, useReader } from "#/lib/reader";
import { openEventSource } from "#/lib/sse";
import type { LogMoment } from "./monitor-scope";
import {
	createTaskLogReader,
	emptyTaskLogs,
	type TaskLogPorts,
	type TaskLogState,
} from "./task-log-reader";

/** 每页行数。 */
const PAGE = 300;

export const taskLogDownloadPath = (taskId: string) =>
	apiUrl(logsApi.download, { params: { id: taskId } });

/** 搜索时不接实时流：事件流的查询不支持关键字（只有序号）。 */
const NO_LIVE: TaskLogPorts["subscribeLive"] = () => () => {};

/** 读取器的生产适配器：分页请求加上级别筛选（`levelKey` 为空表示不筛选）和关键字（`grep`，在控制面执行），实时流是契约里的 SSE。 */
function taskLogPorts(taskId: string, levelKey: string, grep: string): TaskLogPorts {
	return {
		readPage: (position) =>
			callApi(logsApi.page, {
				params: { id: taskId },
				query: {
					limit: PAGE,
					...(levelKey ? { level: levelKey } : {}),
					...(grep ? { grep } : {}),
					...position,
				},
			}),
		// 实时流的查询不支持关键字（只有序号），搜索时不接实时流：翻页时接着往前读。
		subscribeLive: grep
			? NO_LIVE
			: (afterSeq, { onChunk, onFileProblem }) =>
					openEventSource(
						logsApi.events,
						{ params: { id: taskId }, query: { after_seq: String(afterSeq) } },
						{ logs: onChunk, file_problem: (event) => onFileProblem(event.file_problem) },
					),
		accepts: (line) => levelKey === "" || levelKey.split(",").includes(line.level),
	};
}

export interface TaskLogs extends TaskLogState {
	loadOlder: () => void;
	loadNewer: () => void;
}

const noop = () => {};

/**
 * 一个任务的日志（`taskId` 为 null 时不读，状态是空的）：先读最后一页历史（levels 为空表示不筛选，服务端筛选），再用 `after_seq` 接上实时流，
 * `loadOlder()` 往前翻页。合并规则和读取时序在 task-log-reader.ts（有单测）；这里只在任务、筛选条件或
 * 定位的时刻变化时换一个读取器，并把它的状态接到组件上。
 *
 * 给了 `moment` 时先读包含那一刻的一页（#347）：它在日志中间，之后还有行（`hasNewer`）时不连实时流，
 * `loadNewer()` 用 `after` 往后翻页，读到文件末尾后再接上实时流，之后与最后一页的情形相同。
 *
 * `grep` 是关键字（空表示不搜索）：在服务端按打码之后的正文匹配（#459），`limit` 数的是匹配的行；
 * 搜索时不接实时流（事件流的查询不支持关键字），定位的时刻也不与搜索一起用（契约不允许）。
 */
export function useTaskLogs(
	taskId: string | null,
	levels: readonly LogLineView["level"][],
	moment: LogMoment | null = null,
	grep = "",
): TaskLogs {
	const levelKey = levels.join(",");
	const at = moment === null ? null : new Date(moment.at).toISOString();
	const { state, reader } = useReader(
		() =>
			taskId === null ? null : createTaskLogReader(taskLogPorts(taskId, levelKey, grep), { at }),
		// request 变了（同一时刻再次请求）也要重新定位
		readerKey(taskId, levelKey, at, moment?.request, grep || null),
		emptyTaskLogs,
	);
	return {
		...state,
		loadOlder: reader?.loadOlder ?? noop,
		loadNewer: reader?.loadNewer ?? noop,
	};
}
