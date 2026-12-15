import {
	type ActionBatch,
	type ActionEvent,
	type ActionField,
	type AgentMessage,
	type Capability,
	type DevPackage,
	type Hello,
	type HostDisk,
	type HostInfo,
	type HostProblem,
	type HostSnapshot,
	type HostTaskUsage,
	type InstalledPackage,
	type LogBatch,
	type LogLine,
	type MetricBatch,
	type MetricPoint,
	type PeerEndpoint,
	type RunningTask,
	TaskStatus,
} from "@sfly/proto";
import { escapeUnsafeCharacters, nameProblem, utf8BytesWithin, utf8Length } from "@sfly/schema";
import {
	type AggregateKey,
	clipBytes,
	clipEnds,
	DROPPED_POINTS_MAX,
	type FieldKey,
	HELLO_NAME_BYTES,
	ID_CHARS,
	LOG_BATCH_TEXT_BYTES,
	limitOf,
	PACKAGE_PARSE_BUDGET,
	PACKAGE_TEXT_BUDGET,
	quotaOf,
	REPLACED_NUL_BYTES,
	runningTasksLimit,
	withinBytes,
} from "./field-quota.js";

// Agent 自报的文字怎么过表（逐个字段的归类、旧值怎么显示）：docs/SEMANTICS.md §2.5.1。
// 各字段的大小限制：./field-quota.ts。

const NUL = "\u0000";
const REPLACEMENT = "\uFFFD";
/** JSON 文本里 NUL 的写法（JSON 不允许原样的控制字符）。 */
const ESCAPED_NUL = "\\u0000";
const ELLIPSIS = "…";
const ERROR_CUT_MARKER = "\n…（内容太长，中间一部分没有保留）…\n";
const LOG_CUT_MARKER = "…（这一行太长，后面的没有记录）";

export interface ClampNote {
	field: string;
	count: number;
}

let clamps: Map<string, number> | undefined;

function noted(field: string, count = 1): void {
	if (clamps) clamps.set(field, (clamps.get(field) ?? 0) + count);
}

const droppedLineCounts = new WeakMap<object, number>();

export function droppedLines(batch: LogBatch): number {
	return droppedLineCounts.get(batch) ?? 0;
}

/**
 * Agent 上报的字符串里的 NUL（U+0000）换成 U+FFFD（#207，docs/SEMANTICS.md §2.5）。
 *
 * PostgreSQL 的 text 和 jsonb 都存不下 NUL，写库会报错。网关在把 Agent 的消息（握手的 Hello 和之后的每一条）
 * 交给控制面的其他部分之前统一在这里处理，之后写库的地方不用再管 NUL。逐类说明：
 *
 * | 消息 | 处理的字段 | 写到哪里 |
 * |---|---|---|
 * | Hello | name、agent_version、os、arch、已安装节点包、开发版节点包、能力名、对外地址与监听失败的原因 | agents.name、agents.info |
 * | Heartbeat | 更新状态的 reason | agents.info |
 * | TaskResult | outputs_json（键和值）、错误信息、出错位置 | tasks.outputs、tasks.error_message、tasks.error_location |
 * | Progress | 进度说明 | tasks.progress |
 * | InstallStatus | 节点包名、版本、已安装节点包、开发版节点包 | agents.info |
 * | DevPackages | 节点包名、来源、元信息 | agents.info |
 * | MetricBatch | 指标名、标签键、标签值 | metric_series、metric_segments |
 * | HostSnapshot | 主机名、系统版本、内核版本、磁盘的挂载点与设备、任务的 ID、没采到的原因 | agents.host_snapshot |
 * | Notification | event_json（键和值） | feishu_messages |
 * | ActionSummary | event_json（键和值） | task_action_summaries |
 * | ActionBatch | 名称、字段的键和值、失败原因 | task_actions |
 *
 * 不处理的：
 * - LogBatch：日志写在日志文件里（每行一个 JSON，NUL 转义为 `\u0000`），不进数据库，原样保存。
 * - 任务 ID：只用来查找（含 NUL 时不是合法的 UUID，按不存在的任务处理）。
 * - Hello.token：只用来比对，不保存。InstallStatus.output：不保存。
 *
 * `*_json` 字段（TaskResult.outputs_json、DevPackage.metadata_json、Notification.event_json、ActionSummary.event_json）是 JSON 文本，NUL 在里面写作转义 `\u0000`：
 * 含这个转义时解析出来，把键和值里的 NUL 换掉后重新序列化；不是合法 JSON 的原样留给使用方按原来的规则处理。
 *
 * 只检查（`includes`），不含 NUL 的部分原样返回、不复制：日志批次直接返回，指标每个点只多检查名称和标签。
 */
export function storable(
	message: AgentMessage,
	onClamp?: (notes: ClampNote[]) => void,
): AgentMessage {
	const outer = clamps;
	clamps = onClamp ? new Map() : undefined;
	let body: AgentMessage["body"];
	let collected: Map<string, number> | undefined;
	try {
		body = storableBody(message.body);
	} finally {
		collected = clamps;
		clamps = outer;
	}
	if (onClamp && collected && collected.size > 0) {
		onClamp([...collected].map(([field, count]) => ({ field, count })));
	}
	return body === message.body ? message : { ...message, body };
}

function storableBody(body: AgentMessage["body"]): AgentMessage["body"] {
	switch (body.case) {
		case "hello":
			return replaced(body, hello(body.value));
		case "heartbeat": {
			const hb = body.value;
			const runningTasks = list(cap(hb.runningTasks, "Heartbeat.running_tasks"), runningTask);
			// 更新失败的原因：长的自由文字（给人读的原因），和监听失败的原因同一类（docs/SEMANTICS.md §2.5.1）。
			const reason =
				hb.update &&
				freeText(hb.update.reason, quotaOf("AgentUpdate.reason"), "AgentUpdate.reason");
			if (runningTasks === hb.runningTasks && reason === hb.update?.reason) return body;
			const update = hb.update && { ...hb.update, reason: reason as string };
			return { ...body, value: { ...hb, runningTasks, update } };
		}
		case "started": {
			const taskId = idOf(body.value.taskId, "TaskStarted.task_id");
			return taskId === body.value.taskId ? body : { ...body, value: { ...body.value, taskId } };
		}
		case "logs":
			return replaced(body, logBatch(body.value));
		case "result": {
			const result = body.value;
			const taskId = idOf(result.taskId, "TaskResult.task_id");
			const outputsJson = outputsOf(result.status, result.outputsJson);
			const message = result.error && clippedEnds(result.error.message);
			const location = result.error && clippedText(result.error.location, "TaskError.location");
			if (
				taskId === result.taskId &&
				outputsJson === result.outputsJson &&
				message === result.error?.message &&
				location === result.error?.location
			) {
				return body;
			}
			const error =
				result.error && message !== undefined && location !== undefined
					? { ...result.error, message, location }
					: undefined;
			return { ...body, value: { ...result, taskId, outputsJson, error } };
		}
		case "progress": {
			const taskId = idOf(body.value.taskId, "Progress.task_id");
			const message = clippedText(body.value.message, "Progress.message");
			if (taskId === body.value.taskId && message === body.value.message) return body;
			return { ...body, value: { ...body.value, taskId, message } };
		}
		case "install": {
			const status = body.value;
			// 包名、版本、任务 ID：短的标识类（docs/SEMANTICS.md §2.5.1）。
			const pkg = shortId(status.package, "InstallStatus.package", ID_CHARS.name);
			const version = shortId(status.version, "InstallStatus.version", ID_CHARS.short);
			const taskId = shortId(status.taskId, "InstallStatus.task_id", ID_CHARS.short);
			const budget = packageBudget();
			const installedPackages = packageList(
				cap(status.installedPackages, "InstallStatus.installed_packages"),
				budget,
				installed,
			);
			const devPackages = packageList(
				cap(status.devPackages, "InstallStatus.dev_packages"),
				budget,
				devPackage,
			);
			if (
				pkg === status.package &&
				version === status.version &&
				taskId === status.taskId &&
				installedPackages === status.installedPackages &&
				devPackages === status.devPackages
			) {
				return body;
			}
			return {
				...body,
				value: { ...status, package: pkg, version, taskId, installedPackages, devPackages },
			};
		}
		case "metrics":
			return replaced(body, metrics(body.value));
		case "hostSnapshot":
			return replaced(body, hostSnapshot(body.value));
		case "notification":
			return replaced(
				body,
				eventJsonOf(body.value, "Notification.task_id", "Notification.event_json"),
			);
		case "actionSummary":
			return replaced(
				body,
				eventJsonOf(body.value, "ActionSummary.task_id", "ActionSummary.event_json"),
			);
		case "actions":
			return replaced(body, actionBatch(body.value));
		case "devPackages": {
			// 和 Hello.dev_packages、InstallStatus.dev_packages 同一套清洗与预算（#1215）。
			const packages = packageList(
				cap(body.value.packages, "DevPackages.packages"),
				packageBudget(),
				devPackage,
			);
			return packages === body.value.packages
				? body
				: { ...body, value: { ...body.value, packages } };
		}
		case undefined:
			return body;
		default:
			return body satisfies never;
	}
}

function replaced<B extends { value: unknown }>(body: B, value: B["value"]): B {
	return value === body.value ? body : { ...body, value };
}

function idOf(value: string, key: FieldKey): string {
	if (withinBytes(value, quotaOf(key))) return value;
	noted(key);
	return "";
}

/** 带 `event_json`（事件管道里那一行原文）的消息：Notification、ActionSummary。 */
function eventJsonOf<M extends { taskId: string; eventJson: string }>(
	message: M,
	taskKey: FieldKey,
	key: FieldKey,
): M {
	const taskId = idOf(message.taskId, taskKey);
	let eventJson = message.eventJson;
	if (withinBytes(eventJson, quotaOf(key))) {
		eventJson = json(eventJson);
		if (!withinBytes(eventJson, quotaOf(key))) {
			noted(key);
			eventJson = "";
		}
	} else {
		noted(key);
		eventJson = "";
	}
	return taskId === message.taskId && eventJson === message.eventJson
		? message
		: { ...message, taskId, eventJson };
}

function outputsOf(status: TaskStatus, outputsJson: string): string {
	if (status !== TaskStatus.SUCCESS) return "";
	return withinBytes(outputsJson, quotaOf("TaskResult.outputs_json"))
		? json(outputsJson)
		: outputsJson;
}

function clippedEnds(value: string): string {
	const max = quotaOf("TaskError.message");
	const clipped = clipEnds(value, max, ERROR_CUT_MARKER, REPLACED_NUL_BYTES);
	if (clipped !== value) noted("TaskError.message");
	return text(clipped);
}

function clippedText(value: string, key: FieldKey): string {
	const clipped = clipBytes(value, quotaOf(key), ELLIPSIS, REPLACED_NUL_BYTES);
	if (clipped !== value) noted(key);
	return text(clipped);
}

/**
 * Agent 自己报的文字（#670）：只是显示用的附带信息，存下来之后会显示在别人的命令行和控制台里，所以写入时过一遍名字的那张表
 * （`@sfly/schema` 的 `nameProblem`），连接不因为这些字段失败（名称除外，由网关拒绝）。分两类：
 * - **短的标识类**（版本、系统、架构、包名、能力名、对外地址，应当是一个词的）：含表里的字符或超过上限的整段换成空串；
 * - **长的自由文字**（给人读的说明、原因：开发包的来源、对外监听失败的原因、开发包元信息里的字符串）：不整段丢，
 *   表里的字符写成看得见的 `\uXXXX`，超过上限的截断、末尾加「…」。
 * 逐个字段的归类见 docs/SEMANTICS.md §2.5.1。
 */
/** 长的自由文字的长度上限（字符数）。 */
const FREE_TEXT_MAX = 2048;

function shortId(value: string, key: FieldKey, chars: number): string {
	if (!withinBytes(value, quotaOf(key), REPLACED_NUL_BYTES)) {
		noted(key);
		return "";
	}
	const t = text(value);
	return (t.length <= chars || [...t].length <= chars) && nameProblem(t) === undefined ? t : "";
}

function freeText(value: string, maxBytes: number, key: FieldKey): string {
	let v = value;
	let clipped = false;
	if (!withinBytes(v, maxBytes)) {
		v = clipBytes(v, maxBytes);
		clipped = true;
	}
	if (v.length > FREE_TEXT_MAX) {
		const chars = [...v];
		if (chars.length > FREE_TEXT_MAX) {
			v = chars.slice(0, FREE_TEXT_MAX).join("");
			clipped = true;
		}
	}
	// 上限按最终写下的样子算：NUL 换成替换字符、表里的字符写成 \uXXXX 之后，加上末尾的「…」也不超过。
	const shown = shownText(v);
	if (!clipped && withinBytes(shown, maxBytes)) return shown;
	noted(key);
	return `${shownPrefix(v, maxBytes - utf8Length(ELLIPSIS))}${ELLIPSIS}`;
}

/** 自由文字最终写下的样子。 */
function shownText(s: string): string {
	return escapeUnsafeCharacters(text(s));
}

/** `s` 开头的完整字符，写成 {@link shownText} 的样子后不超过 `budget` 个字节的最长一段。 */
function shownPrefix(s: string, budget: number): string {
	let out = "";
	let bytes = 0;
	for (const character of s) {
		const shown = shownText(character);
		bytes += utf8Length(shown);
		if (bytes > budget) break;
		out += shown;
	}
	return out;
}

/** 开发包元信息（JSON 文本）嵌套的层数上限：超过的整个按不合法处理（记成空），不递归到栈溢出、也不让连接因此连不上。 */
const METADATA_MAX_DEPTH = 64;

/** JSON 文本嵌套的层数（数括号，不递归；字符串里的括号不算）。 */
function jsonDepth(s: string): number {
	let depth = 0;
	let deepest = 0;
	let inString = false;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (inString) {
			if (c === "\\") i++;
			else if (c === '"') inString = false;
		} else if (c === '"') {
			inString = true;
		} else if (c === "{" || c === "[") {
			depth++;
			if (depth > deepest) deepest = depth;
		} else if (c === "}" || c === "]") {
			depth--;
		}
	}
	return deepest;
}

/**
 * 开发包元信息（JSON 文本）里的字符串（键和值）按长的自由文字处理（含 NUL 的换成替换字符）：键或值任何一个变了都重新序列化
 * （只有键有问题、值都正常时也算）；没有变化、不是合法 JSON 时原样返回。只解析一次。递归处理，嵌套的层数由调用方（{@link metadata}）先限制。
 * `__proto__` 这样的键也原样留着（用 `Object.fromEntries` 建对象，写 `out[key]` 会把它当成原型丢掉）。
 */
function freeJson(s: string): string {
	if (s === "") return s;
	let value: unknown;
	try {
		value = JSON.parse(s);
	} catch {
		return s;
	}
	const maxBytes = quotaOf("DevPackage.source");
	let changed = false;
	const clean = (v: string): string => {
		const cleaned = freeText(v, maxBytes, "DevPackage.source");
		if (cleaned !== v) changed = true;
		return cleaned;
	};
	const walk = (v: unknown): unknown => {
		if (typeof v === "string") return clean(v);
		if (Array.isArray(v)) return v.map(walk);
		if (v !== null && typeof v === "object") {
			return Object.fromEntries(Object.entries(v).map(([key, item]) => [clean(key), walk(item)]));
		}
		return v;
	};
	const walked = walk(value);
	return changed ? JSON.stringify(walked) : s;
}

/** 开发包元信息的整理。 */
function metadata(s: string, budget: PackageBudget): string | undefined {
	const max = quotaOf("DevPackage.metadata_json");
	const measured = utf8BytesWithin(s, max);
	if (!measured.complete) {
		noted("DevPackage.metadata_json");
		return "";
	}
	if (measured.bytes > budget.parse) return undefined;
	budget.parse -= measured.bytes;
	if (jsonDepth(s) > METADATA_MAX_DEPTH) return "";
	const out = freeJson(s);
	if (withinBytes(out, max)) return out;
	noted("DevPackage.metadata_json");
	return "";
}

function hello(h: Hello): Hello {
	const name = withinBytes(h.name, HELLO_NAME_BYTES) ? text(h.name) : h.name;
	const agentVersion = shortId(h.agentVersion, "Hello.agent_version", ID_CHARS.short);
	const os = shortId(h.os, "Hello.os", ID_CHARS.short);
	const arch = shortId(h.arch, "Hello.arch", ID_CHARS.short);
	const budget = packageBudget();
	const installedPackages = packageList(
		cap(h.installedPackages, "Hello.installed_packages"),
		budget,
		installed,
	);
	const devPackages = packageList(cap(h.devPackages, "Hello.dev_packages"), budget, devPackage);
	const capabilities = list(cap(h.capabilities, "Hello.capabilities"), capability);
	const runningTasks = list(
		cap(h.runningTasks, "Hello.running_tasks", runningTasksLimit(h.slots)),
		runningTask,
	);
	const peer = h.peer && peerEndpoint(h.peer);
	if (
		name === h.name &&
		agentVersion === h.agentVersion &&
		os === h.os &&
		arch === h.arch &&
		installedPackages === h.installedPackages &&
		devPackages === h.devPackages &&
		capabilities === h.capabilities &&
		runningTasks === h.runningTasks &&
		peer === h.peer
	) {
		return h;
	}
	return {
		...h,
		name,
		agentVersion,
		os,
		arch,
		installedPackages,
		devPackages,
		capabilities,
		runningTasks,
		peer,
	};
}

function capability(c: Capability): Capability {
	const name = shortId(c.name, "Capability.name", ID_CHARS.short);
	return name === c.name ? c : { ...c, name };
}

function runningTask(t: RunningTask): RunningTask {
	const taskId = idOf(t.taskId, "RunningTask.task_id");
	return taskId === t.taskId ? t : { ...t, taskId };
}

function peerEndpoint(p: PeerEndpoint): PeerEndpoint {
	const publicAddress = shortId(p.publicAddress, "PeerEndpoint.public_address", ID_CHARS.address);
	const listenError = freeText(
		p.listenError,
		quotaOf("PeerEndpoint.listen_error"),
		"PeerEndpoint.listen_error",
	);
	return publicAddress === p.publicAddress && listenError === p.listenError
		? p
		: { ...p, publicAddress, listenError };
}

interface PackageBudget {
	/** 还能留下的文字字节数（留下的项按处理之后的样子算）。 */
	left: number;
	/** 还能送去解析的原始字节数（送去解析的项按原始大小算，不管之后有没有被留下）。 */
	parse: number;
}

function packageBudget(): PackageBudget {
	return { left: PACKAGE_TEXT_BUDGET, parse: PACKAGE_PARSE_BUDGET };
}

function installed(p: InstalledPackage, budget: PackageBudget): InstalledPackage | undefined {
	if (p.name.length + p.version.length > budget.left) return undefined;
	const name = shortId(p.name, "InstalledPackage.name", ID_CHARS.name);
	const version = shortId(p.version, "InstalledPackage.version", ID_CHARS.short);
	const cost = utf8Length(name) + utf8Length(version);
	if (cost > budget.left) return undefined;
	budget.left -= cost;
	return name === p.name && version === p.version ? p : { ...p, name, version };
}

function devPackage(p: DevPackage, budget: PackageBudget): DevPackage | undefined {
	const metadataFloor =
		p.metadataJson.length <= quotaOf("DevPackage.metadata_json") ? p.metadataJson.length : 0;
	if (p.name.length + metadataFloor > budget.left) return undefined;
	const name = shortId(p.name, "DevPackage.name", ID_CHARS.name);
	const source = freeText(p.source, quotaOf("DevPackage.source"), "DevPackage.source");
	const metadataJson = metadata(p.metadataJson, budget);
	if (metadataJson === undefined) return undefined;
	const cost = utf8Length(name) + utf8Length(source) + utf8Length(metadataJson);
	if (cost > budget.left) return undefined;
	budget.left -= cost;
	return name === p.name && source === p.source && metadataJson === p.metadataJson
		? p
		: { ...p, name, source, metadataJson };
}

function packageList<T>(
	items: T[],
	budget: PackageBudget,
	clean: (item: T, budget: PackageBudget) => T | undefined,
): T[] {
	let out: T[] | undefined;
	for (let i = 0; i < items.length; i++) {
		const item = items[i] as T;
		const cleaned = clean(item, budget);
		if (cleaned === item) {
			out?.push(item);
			continue;
		}
		out ??= items.slice(0, i);
		if (cleaned !== undefined) out.push(cleaned);
		else noted("PackageText");
	}
	return out ?? items;
}

function logBatch(batch: LogBatch): LogBatch {
	const taskId = idOf(batch.taskId, "LogBatch.task_id");
	const lines = cap(batch.lines, "LogBatch.lines");
	let dropped = batch.lines.length - lines.length;
	let left = LOG_BATCH_TEXT_BYTES;
	let out: LogLine[] | undefined;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as LogLine;
		const cleaned = logLine(line);
		const bytes = utf8Length(cleaned.text);
		if (bytes > left) {
			dropped += lines.length - i;
			out ??= lines.slice(0, i);
			noted("LogBatch.lines", lines.length - i);
			break;
		}
		left -= bytes;
		if (cleaned !== line) out ??= lines.slice(0, i);
		out?.push(cleaned);
	}
	const kept = out ?? lines;
	if (kept === batch.lines && taskId === batch.taskId) return batch;
	const result = { ...batch, taskId, lines: kept };
	if (dropped > 0) droppedLineCounts.set(result, dropped);
	return result;
}

function logLine(line: LogLine): LogLine {
	let { text: body, before, after } = line;
	if (!withinBytes(body, quotaOf("LogLine.text"))) {
		body = clipBytes(body, quotaOf("LogLine.text"), LOG_CUT_MARKER);
		before = "";
		after = "";
		noted("LogLine.text");
	} else {
		if (!withinBytes(before, quotaOf("LogLine.before"))) {
			before = "";
			noted("LogLine.before");
		}
		if (!withinBytes(after, quotaOf("LogLine.after"))) {
			after = "";
			noted("LogLine.after");
		}
	}
	return body === line.text && before === line.before && after === line.after
		? line
		: { ...line, text: body, before, after };
}

function metrics(batch: MetricBatch): MetricBatch {
	const taskId = idOf(batch.taskId, "MetricBatch.task_id");
	const points = cap(batch.points, "MetricBatch.points");
	let dropped = batch.points.length - points.length;
	let out: MetricPoint[] | undefined;
	for (let i = 0; i < points.length; i++) {
		const p = points[i] as MetricPoint;
		const cleaned = point(p);
		if (cleaned === p) {
			out?.push(p);
			continue;
		}
		out ??= points.slice(0, i);
		if (cleaned !== undefined) out.push(cleaned);
		else dropped++;
	}
	const kept = out ?? points;
	const reported =
		batch.droppedPoints > BigInt(DROPPED_POINTS_MAX)
			? BigInt(DROPPED_POINTS_MAX)
			: batch.droppedPoints;
	if (kept === batch.points && reported === batch.droppedPoints && taskId === batch.taskId) {
		return batch;
	}
	return { ...batch, taskId, points: kept, droppedPoints: reported + BigInt(dropped) };
}

function point(p: MetricPoint): MetricPoint | undefined {
	let name = p.name;
	if (withinBytes(name, quotaOf("MetricPoint.name"), REPLACED_NUL_BYTES)) {
		name = text(name);
	} else {
		name = "";
		noted("MetricPoint.name");
	}
	const labels = labelMap(p.labels);
	if (labels === undefined) return undefined;
	return name === p.name && labels === p.labels ? p : { ...p, name, labels };
}

/**
 * 标签值太长（按换掉 NUL 之后的样子算）的点整个不要，不逐个字符处理；键太长的换成空串。
 * 个数超过上限时在第一个多出的键处就停，不读后面的键。
 */
function labelMap(labels: Record<string, string>): Record<string, string> | undefined {
	const maxKeys = limitOf("MetricPoint.labels");
	const keyBytes = quotaOf("MetricPoint.labels.key");
	const valueBytes = quotaOf("MetricPoint.labels.value");
	let count = 0;
	let changed = false;
	for (const key in labels) {
		if (++count > maxKeys) {
			noted("MetricPoint.labels");
			return undefined;
		}
		const value = labels[key] as string;
		if (!withinBytes(value, valueBytes, REPLACED_NUL_BYTES)) {
			noted("MetricPoint.labels.value");
			return undefined;
		}
		if (!withinBytes(key, keyBytes, REPLACED_NUL_BYTES)) {
			noted("MetricPoint.labels.key");
			changed = true;
		} else if (key.includes(NUL) || value.includes(NUL)) {
			changed = true;
		}
	}
	if (!changed) return labels;
	// 一次建出对象（#917）：标签键可以叫 `__proto__`，写 `copy[key]` 会把它丢掉。
	return Object.fromEntries(
		Object.entries(labels).map(([k, v]) => [
			withinBytes(k, keyBytes, REPLACED_NUL_BYTES) ? text(k) : "",
			text(v),
		]),
	);
}

/**
 * 主机快照（#287）：主机名、系统版本这类标识与自由文字混在一起，磁盘的挂载点是路径（长的自由文字），
 * 其余是数字。每一项各自裁剪，数量超过上限的按登记的个数处理。
 */
function hostSnapshot(s: HostSnapshot): HostSnapshot {
	const host = s.host && hostInfo(s.host);
	const disks = list(cap(s.disks, "HostSnapshot.disks"), disk);
	const tasks = list(cap(s.tasks, "HostSnapshot.tasks"), taskUsage);
	const problems = list(cap(s.problems, "HostSnapshot.problems"), problem);
	return host === s.host && disks === s.disks && tasks === s.tasks && problems === s.problems
		? s
		: { ...s, host, disks, tasks, problems };
}

function hostInfo(h: HostInfo): HostInfo {
	const hostname = shortId(h.hostname, "HostInfo.hostname", ID_CHARS.name);
	const osPrettyName = freeText(
		h.osPrettyName,
		quotaOf("HostInfo.os_pretty_name"),
		"HostInfo.os_pretty_name",
	);
	const kernelRelease = shortId(h.kernelRelease, "HostInfo.kernel_release", ID_CHARS.short);
	return hostname === h.hostname &&
		osPrettyName === h.osPrettyName &&
		kernelRelease === h.kernelRelease
		? h
		: { ...h, hostname, osPrettyName, kernelRelease };
}

function disk(d: HostDisk): HostDisk {
	const mountPoint = clippedText(d.mountPoint, "HostDisk.mount_point");
	const device = shortId(d.device, "HostDisk.device", ID_CHARS.address);
	const fsType = shortId(d.fsType, "HostDisk.fs_type", ID_CHARS.short);
	return mountPoint === d.mountPoint && device === d.device && fsType === d.fsType
		? d
		: { ...d, mountPoint, device, fsType };
}

function taskUsage(t: HostTaskUsage): HostTaskUsage {
	const taskId = idOf(t.taskId, "HostTaskUsage.task_id");
	return taskId === t.taskId ? t : { ...t, taskId };
}

function problem(p: HostProblem): HostProblem {
	const body = clippedText(p.text, "HostProblem.text");
	return body === p.text ? p : { ...p, text: body };
}

function actionBatch(batch: ActionBatch): ActionBatch {
	const taskId = idOf(batch.taskId, "ActionBatch.task_id");
	const events = list(cap(batch.events, "ActionBatch.events"), actionEvent);
	return events === batch.events && taskId === batch.taskId ? batch : { ...batch, taskId, events };
}

function actionEvent(e: ActionEvent): ActionEvent {
	const { kind } = e;
	switch (kind.case) {
		case "start": {
			const value = named(kind.value, "ActionStart.name", "ActionStart.fields");
			return value === kind.value ? e : { ...e, kind: { case: "start", value } };
		}
		case "mark": {
			const value = named(kind.value, "ActionMark.name", "ActionMark.fields");
			return value === kind.value ? e : { ...e, kind: { case: "mark", value } };
		}
		case "end": {
			const reason =
				kind.value.reason === undefined
					? undefined
					: clippedText(kind.value.reason, "ActionEnd.reason");
			const fields = list(cap(kind.value.fields, "ActionEnd.fields"), actionField);
			if (reason === kind.value.reason && fields === kind.value.fields) return e;
			return { ...e, kind: { case: "end", value: { ...kind.value, reason, fields } } };
		}
		case undefined:
			return e;
		default:
			return kind satisfies never;
	}
}

/** 动作开始、标记：名称和字段。 */
function named<V extends { name: string; fields: ActionField[] }>(
	v: V,
	nameKey: FieldKey,
	fieldsKey: AggregateKey,
): V {
	const name = clippedText(v.name, nameKey);
	const fields = list(cap(v.fields, fieldsKey), actionField);
	return name === v.name && fields === v.fields ? v : { ...v, name, fields };
}

function actionField(f: ActionField): ActionField {
	const key = clippedText(f.key, "ActionField.key");
	const value = clippedText(f.value, "ActionField.value");
	return key === f.key && value === f.value ? f : { ...f, key, value };
}

function cap<T>(items: T[], key: AggregateKey, max: number = limitOf(key)): T[] {
	if (items.length <= max) return items;
	noted(key, items.length - max);
	return items.slice(0, max);
}

/** 每一项都没变时返回原数组。 */
function list<T>(items: T[], clean: (item: T) => T): T[] {
	for (let i = 0; i < items.length; i++) {
		const item = items[i] as T;
		const cleaned = clean(item);
		if (cleaned === item) continue;
		const copy = items.slice();
		copy[i] = cleaned;
		for (let j = i + 1; j < copy.length; j++) copy[j] = clean(copy[j] as T);
		return copy;
	}
	return items;
}

function text(s: string): string {
	return s.includes(NUL) ? s.replaceAll(NUL, REPLACEMENT) : s;
}

/** JSON 文本：含 NUL 的转义时解析、换掉键和值里的 NUL 后重新序列化；不是合法 JSON 时原样返回。 */
function json(s: string): string {
	if (!s.includes(ESCAPED_NUL)) return s;
	let value: unknown;
	try {
		value = JSON.parse(s);
	} catch {
		return s;
	}
	return JSON.stringify(jsonValue(value));
}

function jsonValue(value: unknown): unknown {
	if (typeof value === "string") return text(value);
	if (Array.isArray(value)) return value.map(jsonValue);
	if (value !== null && typeof value === "object") {
		// 一次建出对象（#917）：键可以是 `__proto__`（输出名、开发包元信息里的名字），写 `out[key]` 会把它当成原型。
		return Object.fromEntries(Object.entries(value).map(([key, v]) => [text(key), jsonValue(v)]));
	}
	return value;
}
