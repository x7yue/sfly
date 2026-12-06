import { spawn } from "node:child_process";
import { asFsError, type AgentClient } from "./agent.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
export const bundle = import.meta.filename;
export function createRemoteTools(register: (tool: ToolDefinition) => void, agent: () => AgentClient): void {
	register({
		name: "read",
		async execute(path: string, ctx: { cwd: string }) {
			const local = { ...ctx, cwd: "/work" };
			try {
				return await agent().readFile(path, local);
			} catch (error) {
				throw asFsError(error, "open", path);
			}
		},
	});
	void spawn;
}
export function fail(seconds: number): never {
	throw new Error(`timeout:${seconds}`);
}
