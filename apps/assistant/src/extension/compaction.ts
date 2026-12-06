// 压缩和分支摘要的处理函数。

import type {
	compact,
	ExtensionContext,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
	SessionBeforeTreeResult,
} from "@earendil-works/pi-coding-agent";
import type { Code } from "./log.js";
import type { TurnState } from "./turn-state.js";

type Compact = typeof compact;
type StreamFn = NonNullable<Parameters<Compact>[7]>;
type ThinkingLevel = NonNullable<Parameters<Compact>[6]>;
type Compaction = NonNullable<SessionBeforeCompactResult["compaction"]>;

export interface CompactionDeps {
	/** 生成摘要。 */
	compact: Compact;
	/** 摘要内容的打码。 */
	mask: (value: unknown) => unknown;
	/** 本轮配置。 */
	state: Pick<TurnState, "fresh" | "refresh">;
	log: (code: Code) => void;
	getThinkingLevel: () => ThinkingLevel;
	/** 生成摘要时调用模型的函数。 */
	streamFor: (ctx: ExtensionContext) => StreamFn;
}

/** 经模型表调用模型。 */
export function registryStream(ctx: ExtensionContext): StreamFn {
	return (model, context, options) => ctx.modelRegistry.streamSimple(model, context, options);
}

/** 压缩的处理函数：自己生成摘要，摘要和附带数据打码后交给 pi。 */
export function createCompactionHandler(deps: CompactionDeps) {
	return async (
		event: SessionBeforeCompactEvent,
		ctx: ExtensionContext,
	): Promise<SessionBeforeCompactResult> => {
		try {
			const model = ctx.model;
			if (!model) {
				deps.log("no-model");
				return { cancel: true };
			}
			if (model.api === "pi-virtual") {
				deps.log("virtual-model");
				return { cancel: true };
			}
			if (!deps.state.fresh && !deps.state.refresh()) {
				deps.log("config-unreadable");
				return { cancel: true };
			}
			const result = await deps.compact(
				event.preparation,
				model,
				undefined,
				undefined,
				event.customInstructions,
				event.signal,
				deps.getThinkingLevel(),
				deps.streamFor(ctx),
			);
			const summary = deps.mask(result.summary);
			if (typeof summary !== "string") throw new Error("failed");
			const compaction: Compaction = {
				summary,
				firstKeptEntryId: result.firstKeptEntryId,
				tokensBefore: result.tokensBefore,
				usage: result.usage,
				details: deps.mask(result.details),
			};
			const after: unknown = result.estimatedTokensAfter;
			if (typeof after === "number" && Number.isFinite(after))
				compaction.estimatedTokensAfter = after;
			return { compaction };
		} catch {
			deps.log("failed");
			return { cancel: true };
		}
	};
}

/** 分支摘要的处理函数。 */
export function createTreeGuard(deps: { log: (code: Code) => void }) {
	return async (): Promise<SessionBeforeTreeResult> => {
		try {
			return { cancel: true };
		} catch {
			deps.log("failed");
			return { cancel: true };
		}
	};
}
