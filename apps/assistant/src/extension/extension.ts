// 远程工具扩展（#540）的入口：注册四个工具（remote-tools.ts）和各事件的处理函数。

import { compact, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectAgent } from "../agent.js";
import { TURN_CONFIG_ENV } from "../launch-env.js";
import { exitNow, readAllEnv, readEnv } from "../process-env.js";
import { createRemoteTools } from "../remote-tools.js";
import { readTurnConfig } from "../turn-config.js";
import { createCompactionHandler, createTreeGuard, registryStream } from "./compaction.js";
import { log } from "./log.js";
import { modelSnapshot } from "./model-snapshot.js";
import { createMessageEndHandler, createTurnStartHandler, maskValue } from "./session-mask.js";
import { createToolCheck } from "./tool-check.js";
import { createTurnState } from "./turn-state.js";

/** pi 加载扩展时调用：配置文件的路径由助手服务经环境变量给出。 */
export default function (pi: ExtensionAPI) {
	try {
		const path = readEnv(TURN_CONFIG_ENV);
		if (!path) throw new Error("config-unreadable");
		const modelValues = modelSnapshot(readAllEnv());
		const state = createTurnState({
			initial: modelValues,
			readSecrets: () => readTurnConfig(path).secrets,
		});
		createRemoteTools((tool) => pi.registerTool(tool), {
			config: () => readTurnConfig(path),
			connect: connectAgent,
			modelSecrets: modelValues,
		});
		pi.on(
			"session_start",
			createToolCheck({
				ownPath: import.meta.filename,
				getAllTools: () => pi.getAllTools(),
				getActiveTools: () => pi.getActiveTools(),
				log,
			}),
		);
		pi.on("before_agent_start", createTurnStartHandler({ state, log }));
		pi.on("message_end", createMessageEndHandler({ state, log, die: () => exitNow(70) }));
		pi.on(
			"session_before_compact",
			createCompactionHandler({
				compact,
				mask: (value) => maskValue(value, state.known),
				state,
				log,
				getThinkingLevel: () => pi.getThinkingLevel(),
				streamFor: registryStream,
			}),
		);
		pi.on("session_before_tree", createTreeGuard({ log }));
	} catch {
		throw new Error("init-failed");
	}
}
