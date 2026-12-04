import type { PeerTickets } from "../agents/peer-tickets.js";
import type { Clock } from "../clock.js";
import type { AssistantClient } from "./assistant-client.js";
import type { AssistantSetup } from "./assistant-config.js";
import type { AssistantReadiness } from "./assistant-readiness.js";
import type { SessionRow, SessionStore } from "./session-store.js";

export interface SessionServiceDeps {
	sessions: SessionStore;
	clock: Clock;
	/** 给每一轮签调用工作台用的票据（#504）。 */
	peerTickets: Pick<PeerTickets, "sign">;
	setup: AssistantSetup;
	/** 助手配置好了才有。 */
	client: AssistantClient | undefined;
	/**
	 * 助手此刻能不能用（./assistant-readiness.ts）：建会话、说话、开始排队的之前用它挡掉起不了的一轮。和会话路由拿的是**同一个**
	 * （`/health` 的缓存和「同时来的请求共用一次」靠只有一个实例）。
	 */
	readiness: AssistantReadiness;
	/** 停止之后等助手服务带回结局的宽限（毫秒），默认 {@link STOP_GRACE_MS}。 */
	stopGraceMs?: number;
	/**
	 * 控制面和助手服务的事件连接此刻连着没有（`AssistantConnection.connected`，没有配置助手服务时不传）。连不上期间助手服务那边
	 * 这一轮可能还在做，安静不是出事了：兜底（{@link SessionService.expireStale}）这时不把在做的会话判成中断，等连上之后由 `hello` 说了算
	 * （{@link SessionService.assistantRestarted}、{@link SessionService.assistantEventsLost}）。**没连上时也不开始新的一轮**：就绪状态写助手服务
	 * 连不上、建会话和说话 503 `assistant_unavailable`（{@link AssistantReadiness.ready}）：这时助手服务发出的增量、工具输出到不了控制面。
	 */
	assistantConnected?: () => boolean;
	/**
	 * 会话结束（会话已经改成 `ended`、`session_ended` 已经写下）之后调用（#544 留好的接口）：尽力而为，抛的错只进日志，不影响结束。
	 * 会话令牌的吊销不在这里：它在会话结束的事务里（{@link SessionStore.end}，#547），不靠一个事后的回调。
	 */
	onEnded?: (session: SessionRow) => Promise<void>;
	/**
	 * 助手服务出问题时写日志（连不上、拒绝、`/health` 不通……）：底层错误的原文（带着助手服务的地址和端口）只进这里，
	 * 回给请求的人和写进就绪状态、`turn_end` 的只有稳定的一句说明。
	 */
	log?: (message: string, error?: unknown) => void;
}
