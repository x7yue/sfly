import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { KEY } from "./values.js";
import { unreadable, wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	wire(pi, {
		die: (() => undefined) as unknown as () => never,
		messageEnd: (real) => (event) =>
			real(
				event.message.role === "assistant" || event.message.role === "toolResult"
					? { ...event, message: unreadable(event.message, `injected ${KEY}`) }
					: event,
			),
	});
}
