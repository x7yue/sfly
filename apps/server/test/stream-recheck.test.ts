// 打开着的事件流定期重新检查凭据（src/sse/stream-recheck.ts）的竞态（#596、#1064）：重新检查先拿「现在打开着的流」的凭据去查库，
// 查询是异步的，等它回来的这段时间里新打开的流（#596 凭据不在这次查的名单里、#1064 查询之后才打开）不能被当成「凭据已失效」关掉。
// 不起 HTTP 服务、不连数据库：流和存储都是假的，查询的结果由测试放行，竞态的时机由测试定。
import { httpContract } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { type AccessStore, membershipKey } from "../src/auth/access-store.js";
import { systemClock } from "../src/clock.js";
import type { ProjectId } from "../src/projects/project-id.js";
import type { Sse, StreamIdentity } from "../src/sse/sse.js";
import { recheckStreams } from "../src/sse/stream-recheck.js";

/** 一组打开着的流：只实现重新检查用到的两个方法。 */
class FakeSse {
	readonly streams: Array<{ name: string; identity: StreamIdentity; closed: boolean }> = [];
	open(name: string, identity: Partial<StreamIdentity>): void {
		this.streams.push({
			name,
			identity: { userId: null, loginId: null, tokenId: null, project: null, ...identity },
			closed: false,
		});
	}
	identities(): StreamIdentity[] {
		return this.streams.filter((s) => !s.closed).map((s) => s.identity);
	}
	closeWhere(predicate: (identity: StreamIdentity) => boolean): number {
		let closed = 0;
		for (const stream of this.streams) {
			if (!stream.closed && predicate(stream.identity)) {
				stream.closed = true;
				closed++;
			}
		}
		return closed;
	}
	get closedNames(): string[] {
		return this.streams.filter((s) => s.closed).map((s) => s.name);
	}
}

interface Live {
	loginIds: string[];
	tokenIds: string[];
	/** 还能读的「项目/用户」（成员或平台管理员）；不写是全部都能读。 */
	members?: string[];
}

/** 一次查询由测试放行：`release` 给出这次查询的结果（凭据和成员两条查询一起放行）。 */
function gatedStore() {
	const queries: Array<{ loginIds: string[]; tokenIds: string[] }> = [];
	const memberQueries: string[][] = [];
	const pending: Array<(live: Live) => void> = [];
	const pendingMembers: Array<(live: Live) => void> = [];
	const store = {
		liveCredentials(ids: { loginIds: readonly string[]; tokenIds: readonly string[] }) {
			queries.push({ loginIds: [...ids.loginIds], tokenIds: [...ids.tokenIds] });
			return new Promise<{ loginIds: Set<string>; tokenIds: Set<string> }>((resolve) => {
				pending.push((live) =>
					resolve({ loginIds: new Set(live.loginIds), tokenIds: new Set(live.tokenIds) }),
				);
			});
		},
		liveMemberships(pairs: readonly { project: string; userId: string }[]) {
			const asked = pairs.map((p) => `${p.project}/${p.userId}`);
			memberQueries.push(asked);
			return new Promise<Set<string>>((resolve) => {
				pendingMembers.push((live) =>
					resolve(
						new Set(
							pairs
								.filter((p) => (live.members ?? asked).includes(`${p.project}/${p.userId}`))
								.map((p) => membershipKey(p.project, p.userId)),
						),
					),
				);
			});
		},
	} as unknown as AccessStore;
	return {
		store,
		queries,
		memberQueries,
		release: (live: Live) => {
			pending.shift()?.(live);
			pendingMembers.shift()?.(live);
		},
	};
}

const clock = { ...systemClock, now: () => new Date("2026-01-01T00:00:00.000Z") };
const run = (sse: FakeSse, store: AccessStore) =>
	recheckStreams({ sse: sse as unknown as Sse, store, clock });
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("重新检查打开着的流的凭据", () => {
	it("查询期间新打开的流（凭据不在这次查的名单里）不会被误关，下一次检查才查它", async () => {
		const sse = new FakeSse();
		const { store, queries, release } = gatedStore();
		sse.open("早就打开的", { loginId: "login-a" });
		const checking = run(sse, store);
		await settle();
		// 查询还没回来：另一个用户的流打开了（登录 b 有效，但不在这次查的名单里）。
		expect(queries).toEqual([{ loginIds: ["login-a"], tokenIds: [] }]);
		sse.open("刚打开的", { loginId: "login-b" });
		release({ loginIds: ["login-a"], tokenIds: [] });
		expect(await checking).toBe(0);
		expect(sse.closedNames).toEqual([]);
		// 下一次检查：两条都在名单里，都有效，都不关。
		const second = run(sse, store);
		await settle();
		expect(queries[1]).toEqual({ loginIds: ["login-a", "login-b"], tokenIds: [] });
		release({ loginIds: ["login-a", "login-b"], tokenIds: [] });
		expect(await second).toBe(0);
	});

	it("停用又启用：查询读到的是停用的那段时间，它的结果不能关掉之后用同一个登录新打开的流；查询之前就开着的照样关（#1064）", async () => {
		const sse = new FakeSse();
		const { store, release } = gatedStore();
		sse.open("停用前打开的", { userId: "u1", loginId: "login-a" });
		const checking = run(sse, store);
		await settle();
		// 查询已经发出、结果还没回来：用户被停用（进程内的通知关掉他的流），又被启用，用同一个登录（没被吊销）重新打开了流。
		sse.closeWhere((identity) => identity.userId === "u1");
		sse.open("启用后新打开的", { userId: "u1", loginId: "login-a" });
		sse.open("启用后新打开的，同一个登录的另一条", { userId: "u1", loginId: "login-a" });
		// 查询读到的是停用的那段时间：登录 a 不算有效。
		release({ loginIds: [], tokenIds: [] });
		expect(await checking).toBe(0);
		expect(sse.closedNames).toEqual(["停用前打开的"]);
		// 下一次检查：启用之后登录是有效的，都不关。
		const second = run(sse, store);
		await settle();
		release({ loginIds: ["login-a"], tokenIds: [] });
		expect(await second).toBe(0);
		expect(sse.closedNames).toEqual(["停用前打开的"]);

		// 真的失效了、查询之前就开着的流照样被这次检查关掉（同一个登录查询之后才打开的不关，下一次再查）。
		const third = run(sse, store);
		await settle();
		sse.open("查询期间打开的", { userId: "u1", loginId: "login-a" });
		release({ loginIds: [], tokenIds: [] });
		expect(await third).toBe(2);
		expect(sse.closedNames).not.toContain("查询期间打开的");
		const fourth = run(sse, store);
		await settle();
		release({ loginIds: [], tokenIds: [] });
		expect(await fourth).toBe(1);
		expect(sse.closedNames).toContain("查询期间打开的");
	});

	it("移出项目又加回来：查询读到的是不在项目里的那段时间，它的结果不能关掉之后新打开的流（#1064 同一类）", async () => {
		const sse = new FakeSse();
		const { store, release } = gatedStore();
		sse.open("移出前打开的", { userId: "u1", loginId: "l1", project: "p" as ProjectId });
		const checking = run(sse, store);
		await settle();
		sse.closeWhere((identity) => identity.userId === "u1" && identity.project === "p");
		sse.open("加回来之后打开的", { userId: "u1", loginId: "l1", project: "p" as ProjectId });
		release({ loginIds: ["l1"], tokenIds: [], members: [] });
		expect(await checking).toBe(0);
		expect(sse.closedNames).toEqual(["移出前打开的"]);
		const second = run(sse, store);
		await settle();
		release({ loginIds: ["l1"], tokenIds: [], members: ["p/u1"] });
		expect(await second).toBe(0);
	});

	it("令牌的流也一样：查询期间新打开的令牌的流不会被误关", async () => {
		const sse = new FakeSse();
		const { store, release } = gatedStore();
		sse.open("早就打开的", { tokenId: "token-a" });
		const checking = run(sse, store);
		await settle();
		sse.open("刚打开的", { tokenId: "token-b" });
		release({ loginIds: [], tokenIds: ["token-a"] });
		expect(await checking).toBe(0);
		expect(sse.closedNames).toEqual([]);
	});

	it("查出已经失效的登录和令牌，关掉用它们的流；有效的、没查的都不动", async () => {
		const sse = new FakeSse();
		const { store, release } = gatedStore();
		sse.open("登录失效", { loginId: "login-dead" });
		sse.open("登录有效", { loginId: "login-live" });
		sse.open("令牌失效", { tokenId: "token-dead" });
		sse.open("令牌有效", { tokenId: "token-live" });
		sse.open("同一个失效登录的另一条流", { loginId: "login-dead" });
		const checking = run(sse, store);
		await settle();
		sse.open("查询期间打开的，登录已经失效", { loginId: "login-dead-late" });
		release({ loginIds: ["login-live"], tokenIds: ["token-live"] });
		expect(await checking).toBe(3);
		expect(sse.closedNames.sort()).toEqual(
			["令牌失效", "登录失效", "同一个失效登录的另一条流"].sort(),
		);
		// 查询期间才打开的、登录已经失效的那条：这次不查它，下一次检查关掉。
		const second = run(sse, store);
		await settle();
		release({ loginIds: ["login-live"], tokenIds: ["token-live"] });
		expect(await second).toBe(1);
		expect(sse.closedNames).toContain("查询期间打开的，登录已经失效");
	});

	it("移出项目（直接改库）：他在这个项目里的流关掉（公共项目也一样），别的项目里的、别人的不动；查询期间新打开的不误关（#499）", async () => {
		const sse = new FakeSse();
		const { store, memberQueries, release } = gatedStore();
		sse.open("移出的项目里", { userId: "u1", loginId: "l1", project: "p" as ProjectId });
		sse.open("他在别的项目里", { userId: "u1", loginId: "l1", project: "q" as ProjectId });
		sse.open("别人", { userId: "u2", tokenId: "t2", project: "p" as ProjectId });
		sse.open("公共项目", { userId: "u1", loginId: "l1", project: "public" as ProjectId });
		sse.open("项目令牌（没有用户）", { tokenId: "t3", project: "p" as ProjectId });
		const checking = run(sse, store);
		await settle();
		// 公共项目不整个豁免：不要求是成员的读只有节点包，事件流里没有节点包的流（下一条用例），运行、任务的流要是成员。
		expect(memberQueries).toEqual([["p/u1", "q/u1", "p/u2", "public/u1"]]);
		sse.open("查询期间打开的", { userId: "u3", loginId: "l3", project: "p" as ProjectId });
		release({ loginIds: ["l1", "l3"], tokenIds: ["t2", "t3"], members: ["q/u1", "p/u2"] });
		expect(await checking).toBe(2);
		expect(sse.closedNames).toEqual(["移出的项目里", "公共项目"]);
	});

	it("事件流里没有节点包的流：不要求是成员的读（公共项目的节点包）不会落在事件流上，所以成员的复查对每条流都做", () => {
		const streams = httpContract.filter((def) => "kind" in def && def.kind === "stream");
		expect(streams.length).toBeGreaterThan(0);
		expect(streams.filter((def) => def.resource.kind === "package").map((def) => def.path)).toEqual(
			[],
		);
	});

	it("没有带凭据的流：不查库", async () => {
		const sse = new FakeSse();
		const { store, queries } = gatedStore();
		sse.open("没有身份的", {});
		expect(await run(sse, store)).toBe(0);
		expect(queries).toEqual([]);
	});
});
