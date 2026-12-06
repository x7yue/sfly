import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	wire(pi, {
		compaction: (real) => (event, ctx) =>
			real(event, Object.create(ctx, { model: { value: { ...ctx.model, api: "pi-virtual" } } })),
	});
}
