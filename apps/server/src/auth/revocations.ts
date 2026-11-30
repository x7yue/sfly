// 凭据被吊销或失效时打开着的事件流要跟着关掉（ADR 0029「SSE」）：登录注销、用户停用、令牌吊销、移出项目都从这里广播，
// 路由层据此关掉受影响的流（src/http/api.ts）。单进程，按用户、登录、令牌和项目登记即可。
import type { ProjectId } from "../projects/project-id.js";

/**
 * 一批凭据被吊销或失效：
 * - `user`：这个用户的一切（停用：登录和令牌）；
 * - `logins`：这个用户的登录（`only` 只这一个，`except` 除了这一个）；
 * - `token`：这一个令牌（个人令牌、项目令牌）；
 * - `membership`：这个用户在这个项目里什么都读不了了（被移出项目，又不是平台管理员，#499）：他在这个项目里打开的流，
 *   不论用的是登录、个人令牌还是他发起的会话的令牌。
 */
export type Revocation =
	| { type: "user"; userId: string }
	| { type: "logins"; userId: string; only?: string; except?: string }
	| { type: "token"; tokenId: string }
	| { type: "membership"; project: ProjectId; userId: string };

/** 吊销的广播：账号服务、令牌服务和成员管理发，路由层收。 */
export class RevocationBus {
	readonly #listeners = new Set<(revocation: Revocation) => void>();

	/** 订阅；返回取消订阅的函数。 */
	subscribe(listener: (revocation: Revocation) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(revocation: Revocation): void {
		for (const listener of this.#listeners) listener(revocation);
	}
}
