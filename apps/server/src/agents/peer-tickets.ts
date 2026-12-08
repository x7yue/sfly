// 能力端口的票据（#504）：控制面签名的 JWT（RFC 7519），签名是 Ed25519（RFC 8037 的 EdDSA）。被调用的 Agent 用 Welcome、
// PeerKeys 里公布的公钥离线验签，核对目标、项目和过期时间（RFC 8725：只认 EdDSA，必查 aud、exp）。
import {
	createCipheriv,
	createDecipheriv,
	createPrivateKey,
	generateKeyPairSync,
	hkdfSync,
	type KeyObject,
	randomBytes,
	sign,
} from "node:crypto";
import { eq, lt, sql } from "drizzle-orm";
import type { Db } from "../db/database.js";
import { peerTicketKeys } from "../db/peer-ticket-schema.js";
import { limitWriteLockWait } from "../db/write-waits.js";

/** 票据里 `typ` 的值：和别的 JWT 区分开（RFC 8725 §3.11）。 */
export const PEER_TICKET_TYPE = "sfly-peer+jwt";
/** 一张票据最长的有效期：任务的超时可以很长（uint32 秒），票据不跟着无限长；超过它的任务之后的远端调用以票据过期失败。 */
export const TICKET_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** 任务票据在任务超时之外多留的余量：取消、上报结果期间远端命令还要收尾。 */
export const TASK_TICKET_GRACE_MS = 10 * 60 * 1000;
/** 轮换时新钥匙先公布、过这么久才用来签：让在线的 Agent 先收到新公钥（控制面每 {@link REFRESH_MS} 看一次库）。 */
export const PUBLISH_LEAD_MS = 2 * 60 * 1000;
/** 控制面多久看一次库里的钥匙：管理命令轮换之后，新公钥最晚这么久推给在线的 Agent。 */
export const REFRESH_MS = 30 * 1000;

/** 同时公布的钥匙最多这么多把（Welcome、PeerKeys 里的公钥；每把 54 字节）。 */
const MAX_PUBLISHED_PEER_KEYS = 64;

/** 公布中的钥匙已经有 {@link MAX_PUBLISHED_PEER_KEYS} 把时再轮换（不带 `--revoke-old`）。 */
export class PeerKeyLimitError extends Error {
	override readonly name = "PeerKeyLimitError";
	constructor() {
		super(
			`公布中的钥匙已有 ${MAX_PUBLISHED_PEER_KEYS} 把（旧钥匙最长保留 7 天，短时间内轮换太多次）：用 --revoke-old 立即停用旧钥匙，或等旧钥匙停用后再轮换`,
		);
	}
}

/** 公布的钥匙被截到 {@link MAX_PUBLISHED_PEER_KEYS} 把时报告：库里有几把、公布几把、签名钥匙的编号、被截掉的最早启用时间。 */
export interface PeerKeysTruncated {
	readonly stored: number;
	readonly published: number;
	readonly signingKid: string | undefined;
	readonly oldestDroppedActivatesAt: Date;
}

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** 票据说的事：谁（`subject`）在哪个项目里调用哪台 Agent（`audience`），到什么时候为止。 */
export interface TicketClaims {
	project: string;
	/** 被调用的 Agent 名称。 */
	audience: string;
	/** 调用方：`agent:<名称>`、`session:<会话 id>`、`admin:<系统用户>`。 */
	subject: string;
	task?: { id: string; attempt: number };
	expiresAt: Date;
}

export interface PublishedKey {
	kid: string;
	publicKey: Uint8Array;
}

/** 钥匙解不开或者没有可用的钥匙：写明是哪一把、怎么了。 */
export class PeerTicketKeyError extends Error {
	override readonly name = "PeerTicketKeyError";
}

interface Key {
	kid: string;
	publicKey: Buffer;
	sealedPrivateKey: Buffer;
	activatesAt: Date;
	retiresAt: Date | null;
}

/** 加密私钥用的钥匙：从保险库钥匙派生（HKDF），和运行副本用的不是同一把。 */
function wrappingKey(vaultKey: Buffer): Buffer {
	return Buffer.from(hkdfSync("sha256", vaultKey, Buffer.alloc(0), "sfly peer ticket keys", 32));
}

function seal(vaultKey: Buffer, kid: string, privateKey: Buffer): Buffer {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", wrappingKey(vaultKey), iv);
	cipher.setAAD(Buffer.from(kid));
	const body = Buffer.concat([cipher.update(privateKey), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function unseal(vaultKey: Buffer, key: Key): KeyObject {
	try {
		const decipher = createDecipheriv(
			"aes-256-gcm",
			wrappingKey(vaultKey),
			key.sealedPrivateKey.subarray(0, IV_BYTES),
		);
		decipher.setAAD(Buffer.from(key.kid));
		decipher.setAuthTag(key.sealedPrivateKey.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
		const der = Buffer.concat([
			decipher.update(key.sealedPrivateKey.subarray(IV_BYTES + TAG_BYTES)),
			decipher.final(),
		]);
		return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
	} catch {
		throw new PeerTicketKeyError(
			`票据签名钥匙 ${key.kid} 解不开：数据目录里的 secrets.key 和这个数据库不是同一套部署的`,
		);
	}
}

/** 生成一把钥匙（还没写库）。 */
function generate(vaultKey: Buffer, activatesAt: Date, now: Date) {
	const kid = randomBytes(8).toString("hex");
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
	const der = privateKey.export({ format: "der", type: "pkcs8" });
	return {
		kid,
		publicKey: raw,
		sealedPrivateKey: seal(vaultKey, kid, der),
		createdAt: now,
		activatesAt,
		retiresAt: null,
	};
}

const published = (key: Key, now: Date) => key.retiresAt === null || key.retiresAt > now;

/** 签名用的钥匙：已经启用、还在公布的里面最晚启用的那把。 */
function signingKey(keys: readonly Key[], now: Date): Key | undefined {
	return keys
		.filter((k) => k.activatesAt <= now && published(k, now))
		.sort((a, b) => b.activatesAt.getTime() - a.activatesAt.getTime())[0];
}

const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** 用 `privateKey`（编号 `kid`）签一张票据。到期时间不超过签发后 {@link TICKET_MAX_MS}。Ed25519 的签名是确定的：同样的输入得到同样的票据。 */
export function signTicket(
	privateKey: KeyObject,
	kid: string,
	claims: TicketClaims,
	now: Date,
): string {
	const expires = Math.min(claims.expiresAt.getTime(), now.getTime() + TICKET_MAX_MS);
	const header = { alg: "EdDSA", typ: PEER_TICKET_TYPE, kid };
	const payload = {
		iss: "sfly",
		aud: claims.audience,
		sub: claims.subject,
		prj: claims.project,
		...(claims.task ? { tsk: claims.task.id, att: claims.task.attempt } : {}),
		iat: Math.floor(now.getTime() / 1000),
		exp: Math.floor(expires / 1000),
	};
	const signed = `${segment(header)}.${segment(payload)}`;
	return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString("base64url")}`;
}

/** 控制面手上的签名钥匙：签票据、回答公布哪些公钥。库里的钥匙由 {@link rotatePeerKey}（管理命令）改，{@link refresh} 读回来。 */
export class PeerTickets {
	#keys: Key[];
	readonly #privateKeys = new Map<string, KeyObject>();
	/** 上一次报告截断时被截掉的钥匙编号：同一批不重复报告。 */
	#truncationReported = "";

	private constructor(
		readonly db: Db,
		readonly vaultKey: Buffer,
		keys: Key[],
		private readonly onTruncated?: (event: PeerKeysTruncated) => void,
	) {
		this.#keys = keys;
	}

	/** 读出库里的钥匙；一把可用的都没有（第一次启动）就生成一把，立即启用。 */
	static async open(
		db: Db,
		vaultKey: Buffer,
		now: Date,
		onTruncated?: (event: PeerKeysTruncated) => void,
	): Promise<PeerTickets> {
		let keys = await db.select().from(peerTicketKeys);
		if (signingKey(keys, now) === undefined) {
			await db.insert(peerTicketKeys).values(generate(vaultKey, now, now));
			keys = await db.select().from(peerTicketKeys);
		}
		return new PeerTickets(db, vaultKey, keys, onTruncated);
	}

	/** 重新读库里的钥匙。返回此刻公布的公钥和读之前比有没有变（轮换、到了停用时间）。 */
	async refresh(now: Date, before: Date): Promise<boolean> {
		const old = this.#publishedIds(before);
		this.#keys = await this.db.select().from(peerTicketKeys);
		return old !== this.#publishedIds(now);
	}

	#publishedIds(now: Date): string {
		return this.published(now)
			.map((k) => k.kid)
			.join(",");
	}

	/**
	 * 此刻公布的公钥（Welcome、PeerKeys）：没到停用时间的都算，包括轮换后还没启用的新钥匙，按启用时间升序。
	 * 最多 {@link MAX_PUBLISHED_PEER_KEYS} 把（`rotatePeerKey` 不会让库里超过它，这里兜底更旧版本写进去的超量）：
	 * 超过时当前的签名钥匙一定保留，其余按启用时间从新到旧补满；被截掉的旧钥匙签过的票据在 Agent 那里验不过。
	 */
	published(now: Date): PublishedKey[] {
		const live = this.#keys
			.filter((k) => published(k, now))
			.sort((a, b) => a.activatesAt.getTime() - b.activatesAt.getTime());
		let chosen = live;
		if (live.length > MAX_PUBLISHED_PEER_KEYS) {
			const signing = signingKey(this.#keys, now);
			const others = live.filter((k) => k !== signing);
			const keep = new Set(
				others.slice(others.length - (MAX_PUBLISHED_PEER_KEYS - (signing ? 1 : 0))),
			);
			if (signing) keep.add(signing);
			chosen = live.filter((k) => keep.has(k));
			this.#reportTruncated(live, chosen, signing);
		}
		return chosen.map((k) => ({ kid: k.kid, publicKey: new Uint8Array(k.publicKey) }));
	}

	#reportTruncated(live: readonly Key[], chosen: readonly Key[], signing: Key | undefined): void {
		const dropped = live.filter((k) => !chosen.includes(k));
		const signature = dropped.map((k) => k.kid).join(",");
		if (signature === this.#truncationReported) return;
		this.#truncationReported = signature;
		this.onTruncated?.({
			stored: live.length,
			published: chosen.length,
			signingKid: signing?.kid,
			oldestDroppedActivatesAt: dropped[0]?.activatesAt ?? new Date(0),
		});
	}

	/** 签一张票据。到期时间不超过签发后 {@link TICKET_MAX_MS}。 */
	sign(claims: TicketClaims, now: Date): string {
		const key = signingKey(this.#keys, now);
		if (key === undefined) throw new PeerTicketKeyError("没有可以用来签票据的钥匙");
		let privateKey = this.#privateKeys.get(key.kid);
		if (privateKey === undefined) {
			privateKey = unseal(this.vaultKey, key);
			this.#privateKeys.set(key.kid, privateKey);
		}
		return signTicket(privateKey, key.kid, claims, now);
	}

	/** 一个任务尝试调用它引用的一台 Agent 用的票据：到任务超时之后再留 {@link TASK_TICKET_GRACE_MS}。 */
	forTask(
		task: { id: string; attempt: number; timeoutSeconds: number },
		project: string,
		caller: string,
		target: string,
		now: Date,
	): string {
		return this.sign(
			{
				project,
				audience: target,
				subject: `agent:${caller}`,
				task: { id: task.id, attempt: task.attempt },
				expiresAt: new Date(now.getTime() + task.timeoutSeconds * 1000 + TASK_TICKET_GRACE_MS),
			},
			now,
		);
	}
}

/** 会话的一轮调用工作台用的票据（助手服务和 pi 的扩展带着它），和这一轮的会话令牌一样长（`SESSION_TOKEN_TTL_MS`）。 */
export function sessionTicket(
	tickets: Pick<PeerTickets, "sign">,
	session: { id: string; projectId: string },
	workbench: string,
	ttlMs: number,
	now: Date,
): string {
	return tickets.sign(
		{
			project: session.projectId,
			audience: workbench,
			subject: `session:${session.id}`,
			expiresAt: new Date(now.getTime() + ttlMs),
		},
		now,
	);
}

/**
 * 轮换（管理命令）：生成一把新钥匙，{@link PUBLISH_LEAD_MS} 之后启用；在用的钥匙到新钥匙启用之后再过 {@link TICKET_MAX_MS}
 * 停用（它签过的票据那时都过期了）。`revokeOld`（旧钥匙泄露了）：新钥匙立即启用，旧钥匙立即停用，旧钥匙签过的票据马上失效，
 * 在线的 Agent 最晚 {@link REFRESH_MS} 之后才收到新公钥，这期间的远端调用会被拒绝。早已停用的钥匙顺便删掉。
 */
export async function rotatePeerKey(
	db: Db,
	vaultKey: Buffer,
	now: Date,
	revokeOld: boolean,
): Promise<{ kid: string; activatesAt: Date; retiresAt: Date }> {
	const activatesAt = revokeOld ? now : new Date(now.getTime() + PUBLISH_LEAD_MS);
	const retiresAt = revokeOld ? now : new Date(activatesAt.getTime() + TICKET_MAX_MS);
	const key = generate(vaultKey, activatesAt, now);
	await db.transaction(async (tx) => {
		await limitWriteLockWait(db, tx);
		// 先让所有轮换者排队、再读再数：后到的事务要看得到前一个事务刚插入的那一行。
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${"sfly:peer_ticket_keys:rotate"}, 0))`,
		);
		const keys = await tx.select().from(peerTicketKeys).for("update");
		const live = keys.filter((k) => published(k, now));
		if (!revokeOld && live.length >= MAX_PUBLISHED_PEER_KEYS) throw new PeerKeyLimitError();
		for (const old of live) {
			const until = old.retiresAt && old.retiresAt < retiresAt ? old.retiresAt : retiresAt;
			await tx
				.update(peerTicketKeys)
				.set({ retiresAt: until })
				.where(eq(peerTicketKeys.kid, old.kid));
		}
		await tx.delete(peerTicketKeys).where(lt(peerTicketKeys.retiresAt, now));
		await tx.insert(peerTicketKeys).values(key);
	});
	return { kid: key.kid, activatesAt, retiresAt };
}
