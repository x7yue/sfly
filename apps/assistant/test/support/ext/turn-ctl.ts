// 本轮配置用例的扩展入口：照产品入口接线，本轮配置从控制目录里的 `turn.json` 读，`spec.json` 的 `variant` 选处理函数的组合（v0～v5）。
import { join } from "node:path";
import type { ExtensionAPI, MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { maskValue } from "../../../src/extension/session-mask.js";
import type { TurnState } from "../../../src/extension/turn-state.js";
import { readTurnConfig } from "../../../src/turn-config.js";
import { controlDir, readSpec } from "./control.js";
import { wire } from "./wiring.js";

type Variant = "v0" | "v1" | "v2" | "v3" | "v4" | "v5";

/** 照 `real` 的状态对象，`refresh`、`invalidate` 可以换。 */
function derived(
	real: TurnState,
	over: Partial<Pick<TurnState, "refresh" | "invalidate">>,
): TurnState {
	return {
		get known() {
			return real.known;
		},
		get fresh() {
			return real.fresh;
		},
		refresh: over.refresh ?? (() => real.refresh()),
		invalidate: over.invalidate ?? (() => real.invalidate()),
	};
}

export default function (pi: ExtensionAPI) {
	const { variant } = readSpec<{ variant: Variant }>();
	const file = join(controlDir(), "turn.json");
	const readSecrets = () => readTurnConfig(file).secrets;
	if (variant === "v1") {
		let reads = 0;
		wire(pi, {
			readSecrets: () => {
				reads += 1;
				if (reads === 1) throw new Error("first read");
				return readSecrets();
			},
		});
	} else if (variant === "v2") {
		wire(pi, {
			readSecrets,
			state: (real) =>
				derived(real, {
					refresh: () => {
						const first = [...real.known][0] ?? "";
						throw new Error(`read failed ${first.slice(3)}`);
					},
				}),
		});
	} else if (variant === "v3") {
		wire(pi, { readSecrets, state: (real) => derived(real, { invalidate: () => {} }) });
	} else if (variant === "v5") {
		let state: TurnState | undefined;
		wire(pi, {
			readSecrets,
			state: (real) => {
				state = real;
				return real;
			},
			messageEnd: () => async (event: MessageEndEvent) => {
				const message = event.message;
				if (message.role !== "assistant" && message.role !== "toolResult") return undefined;
				if (!state) return undefined;
				if (!state.fresh) state.refresh();
				return { message: maskValue(message, state.known) as typeof message };
			},
		});
	} else {
		wire(pi, { readSecrets });
		if (variant === "v4") {
			pi.on("before_agent_start", async () => {
				readTurnConfig(file);
				return undefined;
			});
		}
	}
}
