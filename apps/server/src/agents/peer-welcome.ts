// 能力端口票据（#504）在控制面和 Agent 之间的那一半：Welcome 里的项目、公钥和控制面时间，钥匙变了推 PeerKeys。
import { create } from "@bufbuild/protobuf";
import { ServerMessageSchema } from "@sfly/proto";
import type { Clock } from "../clock.js";
import type { ProjectId } from "../projects/project-id.js";
import type { AgentHub } from "./agent-hub.js";
import { type PeerTickets, REFRESH_MS } from "./peer-tickets.js";

export type PeerWelcomeFor = (project: ProjectId) => {
	project: string;
	peerKeys: { kid: string; publicKey: Uint8Array }[];
	serverTimeMs: bigint;
};

export function createPeerWelcome(tickets: PeerTickets, clock: Clock): PeerWelcomeFor {
	return (project) => {
		const now = clock.now();
		return { project, peerKeys: tickets.published(now), serverTimeMs: BigInt(now.getTime()) };
	};
}

/**
 * 管理命令轮换过钥匙、或旧钥匙到了停用时间：重新读库里的钥匙，公布的公钥变了就推给所有在线的 Agent。
 * 控制面每 {@link REFRESH_MS} 调一次（返回的函数）。
 */
export function peerKeyPublisher(
	tickets: PeerTickets,
	hub: Pick<AgentHub, "welcomed">,
	clock: Clock,
): () => Promise<void> {
	let last = clock.now();
	return async () => {
		const now = clock.now();
		const changed = await tickets.refresh(now, last);
		last = now;
		if (!changed) return;
		const message = create(ServerMessageSchema, {
			body: { case: "peerKeys", value: { keys: tickets.published(now) } },
		});
		for (const conn of hub.welcomed()) conn.send(message);
	};
}
