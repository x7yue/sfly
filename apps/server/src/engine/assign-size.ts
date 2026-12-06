import type { MessageInitShape } from "@bufbuild/protobuf";
import type { AssignTaskSchema } from "@sfly/proto";
import {
	type DiagnosticBudget,
	type InputSizeSummary,
	inputsTooLargeMessage,
	MAX_SERVER_MESSAGE_BYTES,
	scanJson,
	utf8BytesWithin,
} from "@sfly/schema";

/** 派发消息编码后的字节数，逐字段累加得到，不生成字节数组；超过额度就停止。 */
export type AssignFields = MessageInitShape<typeof AssignTaskSchema>;

export interface WireCount {
	/** 超过额度（这条消息不能发）。 */
	overflow: boolean;
	/** 记账值：没超限时是整条消息的精确字节数，超限时是 `limit + 1`。 */
	bytes: number;
	/** 超限时说明里写的大小下界（大于 `limit`）；没超限时等于 `bytes`。 */
	lowerBound: number;
	/** 实际读过的 UTF-16 码元数之和（检查的工作量）。 */
	scannedUnits: number;
}

/** 超限的计数结果（`lowerBound` 至少是 `limit + 1`）。 */
export function overflowedWire(limit: number, lowerBound: number, scannedUnits: number): WireCount {
	return {
		overflow: true,
		bytes: limit + 1,
		lowerBound: Math.max(limit + 1, lowerBound),
		scannedUnits,
	};
}

/** 一个 varint 占几个字节（非负整数）。 */
function varintLength(value: number | bigint): number {
	if (typeof value === "bigint") {
		let n = 1;
		let rest = value;
		while (rest >= 128n) {
			rest >>= 7n;
			n++;
		}
		return n;
	}
	let n = 1;
	let rest = value;
	while (rest >= 128) {
		rest = Math.floor(rest / 128);
		n++;
	}
	return n;
}

/** 内层长度最大是多少时，外层（一个字节的标签加长度前缀）加起来不超过 `limit`。 */
export function maxWireBody(limit: number): number {
	let body = limit - 2;
	while (body >= 0 && body + 1 + varintLength(body) > limit) body--;
	return body;
}

class Counter {
	used = 0;
	scannedUnits = 0;
	overflow = false;
	lowerBound = 0;

	constructor(readonly max: number) {}

	#add(size: number): void {
		if (this.overflow) return;
		if (size > this.max - this.used) {
			this.overflow = true;
			this.lowerBound = this.used + size;
			return;
		}
		this.used += size;
	}

	/** 字符串字段：空串不编码。 */
	text(tag: number, value: string | undefined): void {
		if (value === undefined || value.length === 0) return;
		this.#string(tag, value);
	}

	/** 重复的字符串字段：空串也编码。 */
	element(tag: number, value: string): void {
		this.#string(tag, value);
	}

	#string(tag: number, value: string): void {
		if (this.overflow) return;
		const room = this.max - this.used - tag - 1;
		const counted = utf8BytesWithin(value, room);
		this.scannedUnits += counted.units;
		if (!counted.complete) {
			this.overflow = true;
			this.lowerBound = this.used + tag + 1 + counted.bytes;
			return;
		}
		this.#add(tag + varintLength(counted.bytes) + counted.bytes);
	}

	/** 整数字段：0 不编码。 */
	uint(tag: number, value: number | bigint | undefined): void {
		if (this.overflow || value === undefined || value === 0 || value === 0n) return;
		this.#add(tag + varintLength(value));
	}

	/** 固定长度的字符串字段（任务令牌）。 */
	fixed(tag: number, bytes: number): void {
		if (bytes > 0) this.#add(tag + varintLength(bytes) + bytes);
	}

	/** 重复的内层消息：空消息也编码。 */
	message(tag: number, fields: () => void): void {
		if (this.overflow) return;
		const before = this.used;
		fields();
		if (this.overflow) return;
		const inner = this.used - before;
		this.#add(tag + varintLength(inner));
	}
}

type AgentFields = NonNullable<AssignFields["referencedAgents"]>[number];

function referencedAgent(counter: Counter, agent: AgentFields): void {
	counter.text(1, agent.name);
	counter.text(1, agent.address);
	counter.uint(1, agent.port);
	counter.text(1, agent.unavailableReason);
	counter.text(1, agent.ticket);
}

/**
 * `assign` 加上长度固定的任务令牌（`tokenBytes` 个字节）之后，整条消息有多少字节；超过 `limit` 时停止（见上）。
 * `limit` 默认是 Agent 收一条消息的上限。
 */
export function assignWireBytes(
	assign: AssignFields,
	tokenBytes: number,
	limit: number = MAX_SERVER_MESSAGE_BYTES,
): WireCount {
	const counter = new Counter(maxWireBody(limit));
	counter.text(1, assign.taskId);
	counter.uint(1, assign.attempt);
	counter.text(1, assign.package);
	counter.text(1, assign.packageVersion);
	counter.text(1, assign.node);
	counter.text(1, assign.inputsJson);
	counter.uint(1, assign.timeoutSeconds);
	counter.text(1, assign.runId);
	counter.text(1, assign.nodeId);
	counter.text(1, assign.packageSha256);
	counter.text(1, assign.packageUrl);
	counter.text(1, assign.artifactUploadUrl);
	for (const agent of assign.referencedAgents ?? []) {
		counter.message(1, () => referencedAgent(counter, agent));
		if (counter.overflow) break;
	}
	for (const bot of assign.referencedFeishuBots ?? []) {
		counter.element(1, bot);
		if (counter.overflow) break;
	}
	counter.uint(1, assign.artifactLimitBytes as number | bigint | undefined);
	counter.fixed(2, tokenBytes);
	if (counter.overflow) {
		return overflowedWire(limit, counter.lowerBound, counter.scannedUnits);
	}
	const total = counter.used + 1 + varintLength(counter.used);
	return { overflow: false, bytes: total, lowerBound: total, scannedUnits: counter.scannedUnits };
}

/** 一次诊断扫描访问的情况，测试用。 */
export interface DiagnosticOutcome {
	message: string;
	listed: number;
	/** 额度用完时还有没统计的输入：不再往下数，个数不明。 */
	more: boolean;
}

/**
 * 派发消息超限的失败说明：逐个输入的大小（只列大小，没有值）。逐输入扫描共用 `budget`，
 * 额度用完就停止枚举，只提示还有其他输入没有统计。
 */
export function assignTooLargeMessage(options: {
	subject: string;
	inputs: Record<string, unknown>;
	budget: DiagnosticBudget;
	lowerBound: number;
	/** `lowerBound` 是不是整条消息的精确大小（精确编码得到的）。 */
	exact?: boolean;
	limit?: number;
}): DiagnosticOutcome {
	const {
		subject,
		inputs,
		budget,
		lowerBound,
		exact = false,
		limit = MAX_SERVER_MESSAGE_BYTES,
	} = options;
	const sizes: InputSizeSummary[] = [];
	let more = false;
	for (const name in inputs) {
		if (!Object.hasOwn(inputs, name)) continue;
		if (budget.exhausted) {
			more = true;
			break;
		}
		const size = scanJson(inputs[name], budget);
		sizes.push({ name, bytes: size.bytes, exact: size.complete });
	}
	const message = inputsTooLargeMessage({
		subject,
		of: "message",
		size: lowerBound,
		exact,
		limit,
		inputs: sizes,
		unlisted: 0,
		more,
	});
	return { message, listed: sizes.length, more };
}
