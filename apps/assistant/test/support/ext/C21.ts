import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { wire } from "./wiring.js";

export default function (pi: ExtensionAPI) {
	wire(pi, { tree: false, treeCommand: true });
}
