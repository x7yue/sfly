import {
	DiagnosticBudget,
	type JsonSize,
	SCENARIO_DOCUMENT_MAX_BYTES,
	scanJson,
} from "@sfly/schema";

/**
 * 场景文档的大小上限（{@link SCENARIO_DOCUMENT_MAX_BYTES}，紧凑 JSON 的 UTF-8 字节数）。
 *
 * 写进版本表的每份文档都要带一张「放行凭证」（{@link Clearance}）：凭证在事务之前、不持任何锁时出（有界地数，超过额度就停），
 * 事务里只做整数比较，不扫文档。规则：保存、局部编辑、恢复允许 ⇔ 新文档不超过 `max(上限, 当前最新版本的大小)`；
 * 复制允许 ⇔ 不超过上限。已有的超限文档照常能读、能运行，只能改小、不能变大。
 */

/** 放行凭证的最多次数：最新版本在放行之后、进事务之前变了就重新放行，超过这个次数就是版本冲突。 */
export const MAX_CLEARANCE_ATTEMPTS = 3;

/** 凭证过期（放行时看到的最新版本在进事务时已经不是最新）：事务回滚，在事务之外重新放行。 */
export const STALE = Symbol("stale");

/** 放行凭证是针对哪一类写入出的（说明文字不同）。 */
export type ClearancePurpose = "save" | "restore" | "copy";

export type Clearance =
	/** 不超过上限，和最新版本无关。 */
	| { kind: "pass"; document: object }
	/** 放行的结论对「放行时看到的最新版本」成立：进事务后最新版本号还得是它。 */
	| { kind: "against_head"; document: object; headNumber: number }
	/** 超过允许的大小（`allowance`）；`headNumber` 是放行时看到的最新版本号。 */
	| { kind: "reject"; document: object; allowance: number; headNumber: number | undefined };

/** 一个场景的最新版本（`document` 为 undefined：还没有版本）。 */
export interface HeadOfScenario {
	number: number;
	document: object | undefined;
}

export type SizeEvent =
	| { kind: "count"; stopAfter: number; bytes: number; complete: boolean; unitsRead: number }
	| { kind: "read_head" }
	| { kind: "clear"; purpose: ClearancePurpose; outcome: Clearance["kind"]; headNumber?: number }
	| { kind: "transaction"; phase: "open" | "close" };

/** 测试用的注入口：默认都不设。 */
export interface SizeHooks {
	/** 上限（默认 {@link SCENARIO_DOCUMENT_MAX_BYTES}）。 */
	limit?: number;
	/** 每次计数、读最新版本、出凭证、开关事务时被调用。 */
	probe?: (event: SizeEvent) => void;
	/** 放行之后、进事务之前被调用（测试里在这里改库）。 */
	afterClearance?: (purpose: ClearancePurpose) => Promise<void> | void;
}

/** 文档不能成为新版本：`issues` 指出位置和原因（入口参数叫 `__proto__`、超过大小上限）。 */
export class DocumentRejected extends Error {
	constructor(readonly issues: Array<{ path: Array<string | number>; message: string }>) {
		super(issues.map((issue) => issue.message).join("；"));
	}
}

export class DocumentSizer {
	readonly limit: number;

	constructor(private readonly hooks: SizeHooks = {}) {
		this.limit = hooks.limit ?? SCENARIO_DOCUMENT_MAX_BYTES;
	}

	#count(document: object, stopAfter: number): JsonSize {
		const budget = new DiagnosticBudget(stopAfter);
		const size = scanJson(document, budget);
		this.hooks.probe?.({ kind: "count", stopAfter, ...size, unitsRead: budget.unitsRead });
		return size;
	}

	#issued(purpose: ClearancePurpose, clearance: Clearance): Clearance {
		this.hooks.probe?.({
			kind: "clear",
			purpose,
			outcome: clearance.kind,
			...(clearance.kind === "pass" || clearance.headNumber === undefined
				? {}
				: { headNumber: clearance.headNumber }),
		});
		return clearance;
	}

	/**
	 * 保存、局部编辑、恢复的放行。不超过上限就放行，不读最新版本；超过上限才读最新版本（`readHead`，普通查询，不在事务里）：
	 * 新文档不超过最新版本的大小时放行，否则拒绝，允许的大小是 `max(上限, 最新版本的大小)`。场景已经不存在时返回 undefined。
	 */
	async clearDocument(
		document: object,
		purpose: ClearancePurpose,
		readHead: () => Promise<HeadOfScenario | undefined>,
	): Promise<Clearance | undefined> {
		if (this.#count(document, this.limit).complete) {
			return this.#issued(purpose, { kind: "pass", document });
		}
		this.hooks.probe?.({ kind: "read_head" });
		const head = await readHead();
		if (head === undefined) return undefined;
		const n = this.#count(document, Number.POSITIVE_INFINITY).bytes;
		// 只需要证明「最新版本不小于新文档」：数到超过 n - 1 就停；数完了就是精确的大小，比新文档小。
		const current =
			head.document === undefined
				? { bytes: 0, complete: true }
				: this.#count(head.document, n - 1);
		if (!current.complete) {
			return this.#issued(purpose, { kind: "against_head", document, headNumber: head.number });
		}
		return this.#issued(purpose, {
			kind: "reject",
			document,
			allowance: Math.max(this.limit, current.bytes),
			headNumber: head.number,
		});
	}

	/**
	 * 复制的放行：要复制的就是源场景的最新版本，所以不超过上限时也记下它的版本号（进事务后核对）；超过上限就拒绝。
	 * 版本号和文档必须出自同一次读取。
	 */
	clearCopy(source: { headNumber: number; document: object }): Clearance {
		const { document, headNumber } = source;
		if (this.#count(document, this.limit).complete) {
			return this.#issued("copy", { kind: "against_head", document, headNumber });
		}
		return this.#issued("copy", {
			kind: "reject",
			document,
			allowance: this.limit,
			headNumber,
		});
	}

	async afterClearance(purpose: ClearancePurpose): Promise<void> {
		await this.hooks.afterClearance?.(purpose);
	}

	transaction(phase: "open" | "close"): void {
		this.hooks.probe?.({ kind: "transaction", phase });
	}

	/** 凭证拒绝的说明（`document` 的位置由调用方接）。 */
	issue(clearance: Extract<Clearance, { kind: "reject" }>, purpose: ClearancePurpose) {
		return { path: [], message: refusal(purpose, this.limit, clearance.allowance) };
	}
}

function refusal(purpose: ClearancePurpose, limit: number, allowance: number): string {
	if (purpose === "copy") {
		return `不能复制：这个场景的文档超过 ${limit} 字节的上限。先保存一个更小的版本再复制。`;
	}
	if (purpose === "restore") {
		return `不能恢复这个版本：它比这个场景现在的文档（上限 ${allowance} 字节）更大。先把现在的文档改小。`;
	}
	return allowance > limit
		? `这个场景的文档已经超过 ${limit} 字节的上限，只能改小，不能比现在更大（现在最新版本 ${allowance} 字节）。`
		: `场景文档太大：序列化之后超过 ${limit} 字节的上限。把它拆成子流程或几个更小的场景。`;
}

/** 进事务之后核对：凭证对应的最新版本号还是锁住时的最新版本号（整数比较）。 */
export const stillCurrent = (cleared: Clearance, headVersion: number): boolean =>
	cleared.kind !== "against_head" || cleared.headNumber === headVersion;

/** 写之前核对凭证是针对这份文档的、没有被拒绝（类型保护；该有的放行已经在事务之前做完）。 */
export function assertCleared(cleared: Clearance, document: object): void {
	if (cleared.kind === "reject" || cleared.document !== document) {
		throw new Error("放行凭证不是针对这份文档的");
	}
}

/**
 * 在事务之外放行、事务里核对：凭证过期（{@link STALE}）就重来，最多 {@link MAX_CLEARANCE_ATTEMPTS} 次；
 * 用完了返回 {@link STALE}。
 */
export async function untilFresh<T>(
	attempt: () => Promise<T | typeof STALE>,
): Promise<T | typeof STALE> {
	for (let tries = 0; tries < MAX_CLEARANCE_ATTEMPTS; tries++) {
		const result = await attempt();
		if (result !== STALE) return result;
	}
	return STALE;
}
