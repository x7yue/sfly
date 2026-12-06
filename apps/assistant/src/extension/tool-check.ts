// 会话开始时核对四个工具。

import { realpathSync } from "node:fs";
import type {
	ExtensionContext,
	SessionStartEvent,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { Code } from "./log.js";

export interface ToolCheckDeps {
	/** 本扩展的文件路径。 */
	ownPath: string;
	getAllTools: () => readonly Pick<ToolInfo, "name" | "sourceInfo">[];
	getActiveTools: () => readonly string[];
	log: (code: Code) => void;
}

/** 文件的真实路径；不是文件时原样返回。 */
function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

/** 核对的处理函数：读、写、编辑、命令四个工具都由本扩展注册并且启用，否则结束会话。 */
export function createToolCheck(deps: ToolCheckDeps) {
	return async (_event: SessionStartEvent, ctx: ExtensionContext): Promise<void> => {
		try {
			const own = canonical(deps.ownPath);
			const all = deps.getAllTools();
			const active = deps.getActiveTools();
			const missing = (name: string): boolean => {
				const found = all.filter((tool) => tool.name === name);
				const ours = found.every((tool) => {
					const path = tool.sourceInfo?.path;
					return typeof path === "string" && canonical(path) === own;
				});
				return found.length === 0 || !ours || !active.includes(name);
			};
			let complete = true;
			if (missing("read")) {
				deps.log("tools-missing:read");
				complete = false;
			}
			if (missing("bash")) {
				deps.log("tools-missing:bash");
				complete = false;
			}
			if (missing("edit")) {
				deps.log("tools-missing:edit");
				complete = false;
			}
			if (missing("write")) {
				deps.log("tools-missing:write");
				complete = false;
			}
			if (!complete) ctx.shutdown();
		} catch {
			deps.log("failed");
			try {
				ctx.shutdown();
			} catch {}
		}
	};
}
