import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { maskValue } from "../../../src/extension/session-mask.js";
import { wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	let known: ReadonlySet<string> = new Set();
	wire(pi, {
		state: (real) => {
			known = real.known;
			return real;
		},
		messageEnd: () => async (event) => {
			const message = event.message;
			if (message.role !== "assistant" && message.role !== "toolResult") return undefined;
			const masked = maskValue(message, known) as Record<string, unknown>;
			const original = message as unknown as Record<string, unknown>;
			const content = (masked.content as Array<Record<string, unknown>>).map((block, index) => {
				const first = (original.content as Array<Record<string, unknown>>)[index];
				return block.type === "toolCall" ? { ...block, id: first?.id } : block;
			});
			return {
				message: {
					...masked,
					content,
					...(masked.toolCallId === undefined ? {} : { toolCallId: original.toolCallId }),
				} as unknown as typeof message,
			};
		},
	});
}
