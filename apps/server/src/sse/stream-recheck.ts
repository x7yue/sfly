// 打开着的事件流定期重新检查它的凭据（ADR 0029「SSE」：登录被注销、用户被停用或凭据被吊销时，关掉受影响的事件流）。
//
// 进程内的注销、停用、吊销有立即的通知（src/auth/revocations.ts），但有的失效发生在通知够不着的地方：主机上的
// `reset-password` 命令是另一个进程，直接改库，空闲期限到了谁也没有通知。这里每隔一段时间（默认 30 秒，最迟这么久流被关）
// 把打开着的流用的登录和令牌按凭据去重，一次查询查一批（每种一次），查不到有效记录的，关掉用它们的流。
// 立即的通知保留，用来马上关；这里兜住其余所有的情形，以后新加的凭据（会话令牌、Agent 凭据）被吊销时也不用各写一套。
// 有用户、在某个项目里的流还要看用户此刻还能不能读这个项目（是成员或平台管理员，#499）：移出项目的广播够不着直接改库的情形。
// 公共项目也查：不要求是成员的读只有节点包（访问检查的 `publicRead`），事件流里没有节点包的流（契约测试守着），
// 公共项目里的会话、运行的流和别的项目一样要是成员。
import { type AccessStore, membershipKey } from "../auth/access-store.js";
import type { Clock } from "../clock.js";
import type { ProjectId } from "../projects/project-id.js";
import type { Sse, StreamIdentity } from "./sse.js";

/** 多久重新检查一次，默认 30 秒：文档里写「最迟这么久之后流被关」，所以不超过 60 秒。 */
const DEFAULT_STREAM_RECHECK_MS = 30_000;

export interface StreamRecheckOptions {
	sse: Sse;
	store: AccessStore;
	clock: Clock;
	intervalMs?: number | undefined;
	/** 检查出错（读库失败）：不关任何流（不能因为库一时连不上就把所有人的流断掉），下一轮再查；这里记一下。 */
	onError?: (error: unknown) => void;
}

/**
 * 立即检查一次，返回关了几条流（测试用；定期检查就是反复调它）。
 *
 * **只关查询之前就开着的流，而且只关「这次查过的」凭据里查出已经失效的**：查询是异步的，等它回来的这段时间里可能有新的流打开。
 * - 用的凭据不在这次查的名单里的，不能按「不在有效名单里」关掉，它们等下一次检查（#596：刚打开的、凭据完全有效的流被误关）。
 * - 用的凭据在名单里、但是查询之后才打开的，也不关：查询读到的是它打开之前的库。用户被停用又启用（登录没有吊销），或者被移出项目又加回来，
 *   查询恰好读到停用、不在项目里的那段时间，结果回来时这个登录已经又有效了，用它新打开的流不能被这个过时的结果关掉（#1064）。
 *   流有没有在查询之前开着，按 `identities()` 给出的身份对象认（每条流一个对象，`closeWhere` 的判断收到的是同一个）。
 */
export async function recheckStreams({ sse, store, clock }: StreamRecheckOptions): Promise<number> {
	const identities = sse.identities();
	const checked = new Set(identities);
	const loginIds = [...new Set(identities.flatMap((i) => (i.loginId === null ? [] : [i.loginId])))];
	const tokenIds = [...new Set(identities.flatMap((i) => (i.tokenId === null ? [] : [i.tokenId])))];
	const pairs = new Map<string, { project: ProjectId; userId: string }>();
	for (const { project, userId } of identities) {
		if (project !== null && userId !== null) {
			pairs.set(membershipKey(project, userId), { project, userId });
		}
	}
	if (loginIds.length === 0 && tokenIds.length === 0 && pairs.size === 0) return 0;
	const [live, members] = await Promise.all([
		store.liveCredentials({ loginIds, tokenIds }, clock.now()),
		pairs.size === 0 ? new Set<string>() : store.liveMemberships([...pairs.values()]),
	]);
	const checkedLogins = new Set(loginIds);
	const checkedTokens = new Set(tokenIds);
	return sse.closeWhere((stream) => {
		if (!checked.has(stream)) return false;
		const member =
			stream.project === null || stream.userId === null
				? undefined
				: membershipKey(stream.project, stream.userId);
		return (
			(stream.loginId !== null &&
				checkedLogins.has(stream.loginId) &&
				!live.loginIds.has(stream.loginId)) ||
			(stream.tokenId !== null &&
				checkedTokens.has(stream.tokenId) &&
				!live.tokenIds.has(stream.tokenId)) ||
			(member !== undefined && pairs.has(member) && !members.has(member))
		);
	});
}

/**
 * 一条流此刻还能不能开（刚登记、还没开始订阅时核对一次，`SseOptions.verify`）：和定期检查同一个判断——
 * 登录和令牌还有效，有用户、在项目里的还能读这个项目。
 */
export async function streamAllowed(
	{ store, clock }: Pick<StreamRecheckOptions, "store" | "clock">,
	identity: StreamIdentity,
): Promise<boolean> {
	const { loginId, tokenId, project, userId } = identity;
	const member = project !== null && userId !== null ? { project, userId } : undefined;
	const [live, members] = await Promise.all([
		loginId === null && tokenId === null
			? undefined
			: store.liveCredentials(
					{
						loginIds: loginId === null ? [] : [loginId],
						tokenIds: tokenId === null ? [] : [tokenId],
					},
					clock.now(),
				),
		member === undefined ? undefined : store.liveMemberships([member]),
	]);
	if (loginId !== null && !live?.loginIds.has(loginId)) return false;
	if (tokenId !== null && !live?.tokenIds.has(tokenId)) return false;
	return (
		member === undefined || members?.has(membershipKey(member.project, member.userId)) === true
	);
}

/** 开始定期检查；返回停止的函数（控制面关闭时调用）。 */
export function watchStreamCredentials(options: StreamRecheckOptions): () => void {
	let running = false;
	const timer = setInterval(() => {
		// 上一轮还没查完（库很慢）就跳过这一轮，不叠起来。
		if (running) return;
		running = true;
		recheckStreams(options)
			.catch((error) => options.onError?.(error))
			.finally(() => {
				running = false;
			});
	}, options.intervalMs ?? DEFAULT_STREAM_RECHECK_MS);
	timer.unref();
	return () => clearInterval(timer);
}
