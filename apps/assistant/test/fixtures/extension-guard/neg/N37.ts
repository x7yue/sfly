import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as m from "./N37.lib.js";
type Code = "failed" | "config-unreadable";
function log(code: Code): void {
	process.stderr.write(`[sfly-extension] ${code}\n`);
}
export default function (pi: ExtensionAPI) {
	try {
		pi.on("session_before_compact", m.make());
	} catch {
		throw new Error("init-failed");
	}
}
const table: Record<string, number> = { a: 1 };
const key = "a";
const pair = [table[key], table["a"]];
const same = table[key] === table["a"];
work(pair, same, ...[table[key]], { v: table[key] });
