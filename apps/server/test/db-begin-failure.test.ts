// BEGIN 失败时借出去的连接泄漏（#646 第 1 条）：drizzle 0.45 的 transaction() 把 begin 放在 try 外面，begin 失败时借出去的连接
// 永远不还，连接池一个个少到没有（#563 实测：10 个池槽泄了 9 个，之后请求和 /health 全超时、SIGTERM 20 秒不退出）。
// 这里用进程内的控制面（不传 onFatalDatabaseError：借出去的连接出错只记日志，进程不退出）在 BEGIN 上断开 12 次，
// 断言借出去的连接每轮都还回来、库这一侧没有池子不认识的连接，并且 20 个并发请求全部成功。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { sql } from "./support/db-sabotage.js";
import { eventually } from "./support/eventually.js";
import { PgProxy } from "./support/pg-proxy.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const BEGIN = /^begin/i;
const DOCUMENT = { nodes: [{ id: "entry", kind: "entry", params: [] }], edges: [], packages: {} };
const ROUNDS = 12;

describe("BEGIN 失败不泄漏连接（#646）", () => {
	let cp: TestControlPlane;
	let proxy: PgProxy;

	beforeAll(async () => {
		// 控制面连库经过一个按语句断开连接的转发；转发在拿到真正的地址时才起。
		cp = await startTestControlPlane({
			databaseUrl: async (url) => {
				proxy ??= await PgProxy.start(url);
				return proxy.urlFor(url);
			},
			// 后台扫描（任务过期、保留期清理、指标写入……）一直在借连接，两三条轮着用：热着的时候「借出去的连接是 0」
			// 这个时刻根本不存在（实测空转 10 秒里 462 次采样，每次都有 2 条借在外面），泄漏的信号被它们盖住。
			// 这个用例只看请求路径上 BEGIN 失败的那条连接，把后台任务的间隔拉长到用例跑不完（`backgroundMinIntervalMs`
			// 取默认与它之间的较大值），池子就只剩请求自己的借出。
			backgroundMinIntervalMs: 60_000,
		});
	}, 120_000);
	afterAll(async () => {
		await cp?.close();
		await proxy?.close();
	});

	/** 这个库上的连接数（不含查这一条自己的）。 */
	const connections = async () => {
		const name = new URL(cp.database.url).pathname.slice(1);
		const [row] = await sql<{ n: number }>(
			cp.database.url,
			`select count(*)::int as n from pg_stat_activity
			 where datname = '${name}' and pid <> pg_backend_pid()`,
		);
		return row?.n ?? 0;
	};

	/**
	 * 借出去还没有还的连接数。**泄漏的判据是这一条，不是库这一侧的条数**：`begin` 失败之后连接上什么都没有，
	 * 数据库那一侧看起来就是一条空闲连接，和连接池里正常空闲的连接分不出来；只有连接池自己知道这条连接还攥在别人手里。
	 */
	const checkedOut = () => cp.current.pool.totalCount - cp.current.pool.idleCount;

	it("在 BEGIN 上断开 12 次：借出去的连接每轮都还回来、pg_stat_activity 不涨，20 个并发 GET /orchestrations 全部成功", async () => {
		const api = new ApiClient(cp);
		const created = await api.post("/projects/default/orchestrations", { name: "BEGIN 失败" });
		expect(created.status, await created.clone().text()).toBe(201);
		const { id } = (await created.json()) as { id: string };

		// 先成功保存一次：确认这条路由本来是通的，也让池子先借过一次连接（之后的轮次量的都是泄漏，不是冷启动）。
		let baseVersion = 0;
		const saved = await api.post(`/orchestrations/${id}/versions`, {
			base_version: baseVersion,
			document: DOCUMENT,
		});
		expect(saved.status, await saved.clone().text()).toBe(201);
		baseVersion += 1;
		expect(await connections()).toBeGreaterThan(0);
		// 断开之前的连接池总数：之后每轮都回到这里（泄漏的话每轮多一条，第 12 轮就超过池子上限 10）。
		const baseline = cp.current.pool.totalCount;
		expect(baseline).toBeGreaterThan(0);

		for (let round = 0; round < ROUNDS; round++) {
			proxy.arm(BEGIN, "terminate-backend", `begin-${round}`);
			const res = await api.post(`/orchestrations/${id}/versions`, {
				base_version: baseVersion,
				document: DOCUMENT,
			});
			await res.arrayBuffer();
			// 保存要么在这次断开里失败（500），要么断开已经被别的请求接下（保存照常成功）。
			expect([500, 201]).toContain(res.status);
			if (res.status === 201) baseVersion += 1;
			await eventually(() => expect(proxy.fired.length).toBe(round + 1));
			// terminate-backend 没做成（这条连接还没收到后端进程号之类）也要说出来，不然这条语句一直悬着。
			expect(proxy.failures).toEqual([]);
			// 借出去的连接都还回来了：泄漏的话每轮多一条，第 12 轮就是 12 条，池子上限 10，后面的请求连连接都借不到
			// （#563：泄漏到 9 条之后请求和 /health 全超时）。库这一侧的条数做不到这个判断，见 checkedOut 的说明。
			await eventually(() => expect(checkedOut()).toBe(0));
			// 连接池的总数回到断开之前（丢掉的连接从池子的账上去掉了，下一条按需新建，不多留）。
			await eventually(() => expect(cp.current.pool.totalCount).toBeLessThanOrEqual(baseline));
			// 库这一侧的连接没有池子不认识的：所有后端都记在池子的账上（真正的泄漏在池子那一侧，这一条抓的是别的路子上
			// 漏出去的连接——借出没还的连接池子仍然认识，所以这条自己不抓泄漏）。
			await eventually(async () => {
				expect(await connections()).toBeLessThanOrEqual(cp.current.pool.totalCount);
			});
		}

		expect(proxy.fired).toHaveLength(ROUNDS);
		// 12 轮之后借出去的连接是 0，库这一侧也没有池子不认识的连接。
		expect(checkedOut()).toBe(0);
		expect(cp.current.pool.totalCount).toBeLessThanOrEqual(baseline);
		expect(await connections()).toBeLessThanOrEqual(cp.current.pool.totalCount);
		// 20 个并发请求全部成功（泄漏到后面这条会超时，连 503 都没有——#563）。
		const responses = await Promise.all(
			Array.from({ length: 20 }, () => cp.fetch("/projects/default/orchestrations")),
		);
		expect(responses.map((r) => r.status)).toEqual(Array.from({ length: 20 }, () => 200));
	}, 120_000);
});
