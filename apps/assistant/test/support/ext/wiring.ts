// 测试用扩展入口的接线：和 src/extension/extension.ts 同样的接线，可以换掉其中的某一处依赖。

import {
	compact,
	type ExtensionAPI,
	type ExtensionContext,
	type MessageEndEvent,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
} from "@earendil-works/pi-coding-agent";
import { connectAgent } from "../../../src/agent.js";
import {
	createCompactionHandler,
	createTreeGuard,
	registryStream,
} from "../../../src/extension/compaction.js";
import { log } from "../../../src/extension/log.js";
import { modelSnapshot } from "../../../src/extension/model-snapshot.js";
import {
	createMessageEndHandler,
	createTurnStartHandler,
	maskValue,
} from "../../../src/extension/session-mask.js";
import { createToolCheck } from "../../../src/extension/tool-check.js";
import { createTurnState, type TurnState } from "../../../src/extension/turn-state.js";
import { TURN_CONFIG_ENV } from "../../../src/launch-env.js";
import { exitNow, readAllEnv, readEnv } from "../../../src/process-env.js";
import { createRemoteTools } from "../../../src/remote-tools.js";
import { readTurnConfig } from "../../../src/turn-config.js";

type Compact = typeof compact;
type MessageEnd = (
	event: MessageEndEvent,
) => Promise<{ message: MessageEndEvent["message"] } | undefined>;
type Compaction = (
	event: SessionBeforeCompactEvent,
	ctx: ExtensionContext,
) => Promise<SessionBeforeCompactResult | undefined>;
type Tree = () => Promise<SessionBeforeTreeResult | undefined>;

/** 接线时可以换掉的部分；没给的用产品的。 */
export interface Replace {
	/** 换掉本轮配置里 `secrets` 的读取。 */
	readSecrets?: () => string[];
	/** 换掉状态对象（拿到产品的那份）。 */
	state?: (real: TurnState) => TurnState;
	/** 换掉生成摘要的函数。 */
	compact?: Compact;
	/** 换掉摘要内容的打码。 */
	mask?: (value: unknown, known: ReadonlySet<string>) => unknown;
	/** 套住 `message_end` 的处理函数（拿到产品的那份）。 */
	messageEnd?: (real: MessageEnd) => MessageEnd;
	/** 套住压缩的处理函数；`false` 是不注册。 */
	compaction?: false | ((real: Compaction) => Compaction);
	/** 换掉分支摘要的处理函数；`false` 是不注册。 */
	tree?: false | ((real: Tree) => Tree);
	/** 额外注册一条命令：进入会话树里的第一条用户消息并带摘要。 */
	treeCommand?: boolean;
	/** 让 `die` 的行为换成别的。 */
	die?: () => never;
}

/** 照产品入口的接线注册；`replace` 里给了的部分换掉。 */
export function wire(pi: ExtensionAPI, replace: Replace = {}): void {
	const path = readEnv(TURN_CONFIG_ENV);
	if (!path) throw new Error("config-unreadable");
	const modelValues = modelSnapshot(readAllEnv());
	const real = createTurnState({
		initial: modelValues,
		readSecrets: replace.readSecrets ?? (() => readTurnConfig(path).secrets),
	});
	const state = replace.state ? replace.state(real) : real;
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
	const messageEnd = createMessageEndHandler({
		state,
		log,
		die: replace.die ?? (() => exitNow(70)),
	});
	pi.on("message_end", replace.messageEnd ? replace.messageEnd(messageEnd) : messageEnd);
	if (replace.compaction !== false) {
		const handler = createCompactionHandler({
			compact: replace.compact ?? compact,
			mask: (value) => (replace.mask ?? maskValue)(value, state.known),
			state,
			log,
			getThinkingLevel: () => pi.getThinkingLevel(),
			streamFor: registryStream,
		});
		pi.on("session_before_compact", replace.compaction ? replace.compaction(handler) : handler);
	}
	if (replace.tree !== false) {
		const guard = createTreeGuard({ log });
		pi.on("session_before_tree", replace.tree ? replace.tree(guard) : guard);
	}
	if (replace.treeCommand) {
		pi.registerCommand("tree-command", {
			description: "tree",
			handler: async (_args, ctx) => {
				const first = ctx.sessionManager
					.getEntries()
					.find((entry) => entry.type === "message" && entry.message.role === "user");
				let cancelled: boolean | undefined;
				try {
					if (first) cancelled = (await ctx.navigateTree(first.id, { summarize: true })).cancelled;
				} finally {
					pi.appendEntry("tree-command-done", { cancelled });
				}
			},
		});
	}
}

/** 内容一读就抛错的消息：处理它的打码和只保留结构的重建都会失败。 */
export function unreadable(
	message: MessageEndEvent["message"],
	error: string,
): MessageEndEvent["message"] {
	const out = { role: message.role };
	Object.defineProperty(out, "content", {
		enumerable: true,
		get() {
			throw new Error(error);
		},
	});
	return out as MessageEndEvent["message"];
}
