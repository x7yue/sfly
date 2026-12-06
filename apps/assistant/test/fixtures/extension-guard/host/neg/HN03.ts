import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export type RegisterTool = ExtensionAPI["registerTool"];
export function setup(register: RegisterTool): void {
	void register;
}
