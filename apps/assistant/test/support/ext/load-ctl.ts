// 扩展加载用例的扩展入口：`spec.json` 给出工厂函数的结果、注册的工具、核对的设置。
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAgent } from "../../../src/agent.js";
import product from "../../../src/extension/extension.js";
import { log } from "../../../src/extension/log.js";
import { createToolCheck } from "../../../src/extension/tool-check.js";
import { TURN_CONFIG_ENV } from "../../../src/launch-env.js";
import { exitNow, readEnv } from "../../../src/process-env.js";
import { createRemoteTools } from "../../../src/remote-tools.js";
import { readTurnConfig } from "../../../src/turn-config.js";
import { readSpec } from "./control.js";

interface Spec {
	/** 工厂函数的结果：抛错、退出进程、产品入口在模型文件读不到时、产品入口在没有配置路径时。 */
	fail?: "throw" | "exit" | "no-models" | "no-env";
	/** 错误信息里附带的字符串。 */
	carry?: string;
	/** 注册哪几个工具；缺省四个都注册。 */
	register?: string[];
	/** 是否做会话开始时的核对；缺省做。 */
	check?: boolean;
	/** 核对用的本扩展路径；缺省是本文件。 */
	ownPath?: string;
	/** 核对之前停用的工具。 */
	deactivate?: string[];
}

export default function (pi: ExtensionAPI) {
	const spec = readSpec<Spec>();
	if (spec.fail === "throw") throw new Error(`/srv/internal/path ERR-MARK ${spec.carry ?? ""}`);
	if (spec.fail === "exit") exitNow(3);
	if (spec.fail === "no-models") {
		rmSync(join(String(readEnv("PI_CODING_AGENT_DIR")), "models.json"));
		return product(pi);
	}
	if (spec.fail === "no-env") {
		delete process.env[TURN_CONFIG_ENV];
		return product(pi);
	}
	const path = String(readEnv(TURN_CONFIG_ENV));
	const names = spec.register ?? ["read", "bash", "edit", "write"];
	createRemoteTools(
		(tool) => {
			if (names.includes(tool.name)) pi.registerTool(tool);
		},
		{
			config: () => readTurnConfig(path),
			connect: connectAgent,
			modelSecrets: [],
		},
	);
	const off = spec.deactivate;
	if (off) {
		pi.on("session_start", async () => {
			pi.setActiveTools(pi.getActiveTools().filter((name) => !off.includes(name)));
		});
	}
	if (spec.check !== false) {
		pi.on(
			"session_start",
			createToolCheck({
				ownPath: spec.ownPath ?? import.meta.filename,
				getAllTools: () => pi.getAllTools(),
				getActiveTools: () => pi.getActiveTools(),
				log,
			}),
		);
	}
}
