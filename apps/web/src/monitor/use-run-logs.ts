import { encodeRunLogScope, type LogLineView, logsApi, type RunLogScope } from "@sfly/schema";
import { apiUrl, callApi } from "#/lib/api";
import { readerKey, useReader } from "#/lib/reader";
import { openEventSource } from "#/lib/sse";
import {
	createRunLogReader,
	emptyRunLogs,
	type RunLogPorts,
	type RunLogState,
} from "./run-log-reader";

const PAGE = 300;

/** 下载范围内整次运行合并后的日志（不受级别筛选影响）；`scope` 不给是全部节点。 */
export const runLogDownloadPath = (runId: string, scope: RunLogScope | undefined) =>
	apiUrl(logsApi.runDownload, {
		params: { id: runId },
		query: scope === undefined ? {} : { nodes: encodeRunLogScope(scope) },
	});

/** 搜索时不接实时推送：事件流的查询不支持关键字（只有序号、节点和级别）。 */
const NO_LIVE: RunLogPorts["subscribeLive"] = () => () => {};

/**
 * 读取器的生产适配器：读历史和实时推送都带上同一组范围（`nodes`）、级别（`level`，空表示不筛选）和关键字（`grep`），
 * 都在服务端执行（#224、#459）。
 */
function runLogPorts(
	runId: string,
	nodes: string | undefined,
	level: string,
	grep: string,
): RunLogPorts {
	const filters = {
		...(nodes === undefined ? {} : { nodes }),
		...(level ? { level } : {}),
		...(grep ? { grep } : {}),
	};
	return {
		readPage: (position) =>
			callApi(logsApi.runPage, {
				params: { id: runId },
				query: { ...filters, limit: PAGE, ...position },
			}),
		subscribeLive: grep
			? NO_LIVE
			: (after, { onLines, onReload, onFileProblems }) =>
					openEventSource(
						logsApi.runEvents,
						{ params: { id: runId }, query: { ...filters, after } },
						{
							logs: (chunk) => onLines(chunk.lines),
							reload: onReload,
							file_problems: onFileProblems,
						},
					),
	};
}

export interface RunLogs extends RunLogState {
	loadOlder: () => void;
}

const noop = () => {};

/**
 * 一次运行里范围内节点合并后的日志（没选中节点时的日志视图）：先读最新一页，再从它的 `live_after` 接上实时推送（#225），
 * `loadOlder()` 用 before 游标往前翻页（#223）。
 * `scope` 是节点范围（不给是全部节点），`levels` 是级别筛选（空表示不筛选）。
 * 合并规则和读取时序（筛选很少匹配时自动接着往前读、实时推送的行太多时重新读最新一页）在 run-log-reader.ts（有单测）；
 * 这里只在运行、范围、级别或关键字变化时换一个读取器，并把它的状态接到组件上。
 *
 * `grep` 是关键字（空表示不搜索）：在服务端按打码之后的正文匹配（#459），`limit` 数的是匹配的行；
 * 搜索时不接实时推送（事件流的查询不支持关键字）。
 */
export function useRunLogs(
	runId: string | null,
	scope: RunLogScope | undefined,
	levels: readonly LogLineView["level"][],
	grep = "",
): RunLogs {
	const nodes = scope && encodeRunLogScope(scope);
	const level = levels.join(",");
	const { state, reader } = useReader(
		() => (runId === null ? null : createRunLogReader(runLogPorts(runId, nodes, level, grep))),
		readerKey(runId, nodes, level, grep || null),
		emptyRunLogs,
	);
	return { ...state, loadOlder: reader?.loadOlder ?? noop };
}
