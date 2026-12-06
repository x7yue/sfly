import {
	DiagnosticBudget,
	type JsonSize,
	SCENARIO_DOCUMENT_MAX_BYTES,
	scanJson,
} from "@sfly/schema";

export const MAX_CLEARANCE_ATTEMPTS = 3;

export const STALE = Symbol("stale");

export type ClearancePurpose = "save" | "restore" | "copy";

export type Clearance =
	| { kind: "pass"; document: object }
	| { kind: "against_head"; document: object; headNumber: number }
	| { kind: "reject"; document: object; allowance: number; headNumber: number | undefined };

/** 一个场景的最新版本。 */
export interface HeadOfScenario {
	number: number;
	document: object | undefined;
}

export type SizeEvent =
	| { kind: "count"; stopAfter: number; bytes: number; complete: boolean; unitsRead: number }
	| { kind: "read_head" }
	| { kind: "clear"; purpose: ClearancePurpose; outcome: Clearance["kind"]; headNumber?: number }
	| { kind: "transaction"; phase: "open" | "close" };

/** 测试用的注入口。 */
export interface SizeHooks {
	limit?: number;
	probe?: (event: SizeEvent) => void;
	afterClearance?: (purpose: ClearancePurpose) => Promise<void> | void;
}

/** 文档不能成为新版本：`issues` 指出位置和原因。 */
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

	/** 保存、局部编辑、恢复的大小检查。场景已经不存在时返回 undefined。 */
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

	/** 复制的大小检查。 */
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

	issue(_clearance: Extract<Clearance, { kind: "reject" }>, purpose: ClearancePurpose) {
		return { path: [], message: refusal(purpose) };
	}
}

function refusal(purpose: ClearancePurpose): string {
	return purpose === "copy" ? "场景文档超过大小上限，不能复制" : "场景文档超过大小上限";
}

export const stillCurrent = (cleared: Clearance, headVersion: number): boolean =>
	cleared.kind !== "against_head" || cleared.headNumber === headVersion;

export function assertCleared(cleared: Clearance, document: object): void {
	if (cleared.kind === "reject" || cleared.document !== document) {
		throw new Error("放行凭证不是针对这份文档的");
	}
}

/** 过期时重试，用完了返回 {@link STALE}。 */
export async function untilFresh<T>(
	attempt: () => Promise<T | typeof STALE>,
): Promise<T | typeof STALE> {
	for (let tries = 0; tries < MAX_CLEARANCE_ATTEMPTS; tries++) {
		const result = await attempt();
		if (result !== STALE) return result;
	}
	return STALE;
}
