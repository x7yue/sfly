// 运行视图里子流程实例的参数有上界（#735）：以前链实例的 `params` 原样放进视图，子流程实例和参数都没有上限——几十个实例各有几百 KB
// 的参数时一次响应就是几 MB，和输入输出（#633）是同一个问题。现在：
// - 单个链实例的参数超过 16 KiB 的，视图里只给大小（`params_omitted_bytes`，存着的大小向上取整到 KiB，只在内容被省略时不是 null），
//   内容是空对象（契约只增不改：`params` 不能变成 null，「确认为空」和「被截断」只靠 `params_omitted_bytes` 区分）；
// - 整份视图内联的合计（1 MiB）里，每条链先放它自己的参数，再放链上的节点；
// - 全文用 `GET /runs/:id/chains/:chain/params` 取，打码和视图走同一条路；写入时打码的运行（#505）的大参数不从数据库读出来。
// 真实控制面和数据库，运行是直接写库种出来的。数字写成字面量（16 KiB、1 MiB）：测试钉死契约的数。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/database.js";
import { getRunView } from "../src/runs/run-read.js";
import { countingProxy } from "./support/counting-proxy.js";
import { publishPackage } from "./support/package-archive.js";
import { incompressibleAs, seedRunIo, storedAs, writtenBytes } from "./support/seed-run-io.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const VALUE_LIMIT = 16 * 1024;
const TOTAL_LIMIT = 1024 * 1024;
const KIB = 1024;

interface ChainJson {
	id: string;
	chain_id: string;
	name: string | null;
	params: Record<string, unknown>;
	params_omitted_bytes: number | null;
	nodes: Array<{
		node_id: string;
		outputs: Record<string, unknown> | null;
		outputs_omitted_bytes: number | null;
		attempts: Array<{
			inputs: Record<string, unknown> | null;
			inputs_omitted_bytes: number | null;
			outputs: Record<string, unknown> | null;
			outputs_omitted_bytes: number | null;
		}>;
	}>;
}
interface RunJson {
	chains: ChainJson[];
}

describe("运行视图里子流程实例的参数：照输入输出同样处理", () => {
	let cp: TestControlPlane;

	beforeAll(async () => {
		cp = await startTestControlPlane();
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
	}, 60_000);
	afterAll(async () => {
		await cp?.close();
	});

	const runJson = async (run: string): Promise<{ body: string; view: RunJson }> => {
		const res = await cp.fetch(`/runs/${run}`);
		expect(res.status).toBe(200);
		const body = await res.text();
		return { body, view: JSON.parse(body) as RunJson };
	};
	const chainOf = (view: RunJson, chain: string): ChainJson => {
		const found = view.chains.find((c) => c.chain_id === chain);
		if (!found) throw new Error(`视图里没有链 ${chain}`);
		return found;
	};
	const writtenBytesOf = (value: unknown) => (value === null ? 0 : writtenBytes(value));
	const inlineBytes = (view: RunJson): number =>
		view.chains.reduce(
			(sum, chain) =>
				sum +
				(chain.params_omitted_bytes === null ? writtenBytesOf(chain.params) : 0) +
				chain.nodes.reduce(
					(s, node) =>
						s +
						writtenBytesOf(node.outputs) +
						node.attempts.reduce(
							(t, a) => t + writtenBytesOf(a.inputs) + writtenBytesOf(a.outputs),
							0,
						),
					0,
				),
			0,
		);
	/** 链实例的开始时间：按序号往后，决定链实例之间的顺序。 */
	const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
	const paramsOf = async (run: string, chain: string) => {
		const res = await cp.fetch(`/runs/${run}/chains/${chain}/params`);
		return { status: res.status, body: (await res.json()) as Record<string, unknown> };
	};

	it("小的参数原样返回；没有参数（`{}`）的链也是空对象，大小字段为 null", async () => {
		const params = { url: "https://example.test", n: 3 };
		const { run } = await seedRunIo(cp, [{ id: "a", attempts: [] }], {
			subflows: [
				{ name: "small", params },
				{ name: "empty", params: {} },
			],
		});

		const { view } = await runJson(run);

		expect(chainOf(view, "small")).toMatchObject({ params, params_omitted_bytes: null });
		expect(chainOf(view, "empty")).toMatchObject({ params: {}, params_omitted_bytes: null });
		// 主链没有入口参数时同样是空对象。
		expect(chainOf(view, "entry")).toMatchObject({ params: {}, params_omitted_bytes: null });
	});

	it("正好 16 KiB（存着的大小）仍然内联；多 1 个字节就是空对象加取整到 17 KiB 的大小", async () => {
		const exact = storedAs(VALUE_LIMIT);
		const over = storedAs(VALUE_LIMIT + 1);
		const { run } = await seedRunIo(cp, [], {
			subflows: [
				{ name: "exact", params: exact },
				{ name: "over", params: over },
			],
		});

		const { view } = await runJson(run);

		expect(chainOf(view, "exact")).toMatchObject({ params: exact, params_omitted_bytes: null });
		expect(chainOf(view, "over")).toMatchObject({ params: {}, params_omitted_bytes: 17 * KIB });
	});

	it.each([
		["16385", VALUE_LIMIT + 1, 17 * KIB],
		["17408（正好 17 KiB）", 17 * KIB, 17 * KIB],
		["17409", 17 * KIB + 1, 18 * KIB],
		["20000", 20_000, 20 * KIB],
		["1 MiB", 1024 * 1024, 1024 * KIB],
	])("被省略的大小向上取整到 KiB，不给精确值：存着 %s 字节 → %d", async (_, stored, expected) => {
		const { run } = await seedRunIo(cp, [], {
			subflows: [{ name: "big", params: storedAs(stored) }],
		});

		const { view } = await runJson(run);

		const omitted = chainOf(view, "big").params_omitted_bytes;
		expect(omitted).toBe(expected);
		expect((omitted as number) % KIB).toBe(0);
	});

	it("大小按字节算，不按字符数：8190 个 2 字节的字符（存着 16392 字节）被省略，8186 个（16384 字节）内联", async () => {
		const big = { text: "é".repeat(8190) };
		const fits = { text: "é".repeat(8186) };
		const { run } = await seedRunIo(cp, [], {
			subflows: [
				{ name: "big", params: big },
				{ name: "fits", params: fits },
			],
		});

		const { view } = await runJson(run);

		expect(chainOf(view, "big")).toMatchObject({ params: {}, params_omitted_bytes: 17 * KIB });
		expect(chainOf(view, "fits")).toMatchObject({ params: fits, params_omitted_bytes: null });
	});

	it("子流程实例再多响应也有上界：100 个实例各有 16 KiB 的参数，响应体不到 1.5 MiB，内联的合计不超过 1 MiB，前面的内联、后面的只给大小", async () => {
		const params = storedAs(VALUE_LIMIT);
		const { run } = await seedRunIo(cp, [], {
			subflows: Array.from({ length: 100 }, (_, i) => ({
				name: `sub${String(i + 1).padStart(3, "0")}`,
				params,
				// 链实例按开始时间排：顺序确定，前面的内联、后面的被省略。
				startedAt: at(i),
			})),
		});

		const { body, view } = await runJson(run);

		expect(inlineBytes(view)).toBeLessThanOrEqual(TOTAL_LIMIT);
		expect(Buffer.byteLength(body)).toBeLessThan(1.5 * TOTAL_LIMIT);
		expect(chainOf(view, "sub001").params).toEqual(params);
		expect(chainOf(view, "sub001").params_omitted_bytes).toBeNull();
		const last = chainOf(view, "sub100");
		expect(last.params).toEqual({});
		expect(last.params_omitted_bytes).toBe(VALUE_LIMIT);
	}, 60_000);

	it("链实例的参数先于它这条链上的节点放进合计：参数量到放不下为止（单个 16 KiB 的照样先内联），后面链上的节点都只给大小", async () => {
		// 主链的 `{}` 2 个字节先占；64 个子流程实例各 16384 字节（写进响应 16383）正好把 1 MiB 用到只剩 62 个字节。
		const params = storedAs(VALUE_LIMIT);
		const { run } = await seedRunIo(cp, [], {
			subflows: [
				...Array.from({ length: 64 }, (_, i) => ({
					name: `sub${String(i + 1).padStart(2, "0")}`,
					params,
					startedAt: at(i),
				})),
				// 最后一条链：参数 `{"a":1}`（7 个字节）放得下，这条链上的节点（60 个字节的输入）放不下。
				{
					name: "last",
					params: { a: 1 },
					startedAt: at(64),
					nodes: [{ id: "a", attempts: [{ inputs: { text: "y".repeat(49) } }] }],
				},
			],
		});

		const { view } = await runJson(run);

		expect(chainOf(view, "sub64").params_omitted_bytes).toBeNull();
		const last = chainOf(view, "last");
		expect(last.params).toEqual({ a: 1 });
		expect(last.params_omitted_bytes).toBeNull();
		// 这条链上的节点在参数之后：放不下，输入只要大小（字段语义没变）。
		const node = last.nodes.find((n) => n.node_id === "a");
		expect(node?.attempts[0]).toMatchObject({ inputs: null, inputs_omitted_bytes: KIB });
		expect(inlineBytes(view)).toBeLessThanOrEqual(TOTAL_LIMIT);
	});

	it("取全文的路由：被省略的大参数、小的参数、没有参数的链都原样返回（打码之后）；不存在的链、别的运行的链、不是 UUID 的 ID 是 404", async () => {
		const big = storedAs(30_000);
		const other = await seedRunIo(cp, [], { subflows: [{ name: "sub", params: { a: 1 } }] });
		const { run, chains } = await seedRunIo(cp, [], {
			subflows: [
				{ name: "sub", params: big },
				{ name: "empty", params: {} },
			],
		});

		expect(await paramsOf(run, chains.entry as string)).toEqual({
			status: 200,
			body: { chain_instance_id: chains.entry, params: {} },
		});
		expect(await paramsOf(run, chains.sub as string)).toEqual({
			status: 200,
			body: { chain_instance_id: chains.sub, params: big },
		});
		expect(await paramsOf(run, chains.empty as string)).toEqual({
			status: 200,
			body: { chain_instance_id: chains.empty, params: {} },
		});
		// 链实例是真的在，但不是这个运行的：当作不存在。
		expect((await paramsOf(other.run, chains.sub as string)).status).toBe(404);
		expect((await paramsOf(run, "00000000-0000-4000-8000-00000000dead")).status).toBe(404);
		expect((await paramsOf(run, "not-a-uuid")).status).toBe(404);
	});

	const TOKEN = `sfly_pat_${"0123456789abcdef".repeat(3)}`;

	it("打码：链实例参数里的 secret 值是掩码；被省略的大小是存着的（打码之前）大小向上取整；全文也是打码之后的", async () => {
		// 300 个令牌（每个 57 个字符加一个空格）：存着 17412 个字节（取整 18 KiB）；打码之后每个只剩 6 个掩码字符，
		// 共 2112 个字节（取整 3 KiB）——大小要是从打码之后的内容算出来，就是 3 KiB，不是 18 KiB。
		const text = `${TOKEN} `.repeat(300);
		const { run, chains } = await seedRunIo(cp, [], {
			subflowSecret: { name: "skey", value: TOKEN },
			subflows: [{ name: "big", params: { text } }],
		});

		const { body, view } = await runJson(run);

		expect(body).not.toContain(TOKEN);
		// 子流程实例上声明的 secret 参数：读出来的就是掩码。
		expect(chainOf(view, "secret_sub").params).toEqual({ skey: "******" });
		expect(chainOf(view, "secret_sub").params_omitted_bytes).toBeNull();
		const omitted = chainOf(view, "big").params_omitted_bytes;
		expect(omitted).toBe(18 * KIB);
		const full = await paramsOf(run, chains.big as string);
		expect(JSON.stringify(full.body)).not.toContain(TOKEN);
		expect((full.body.params as { text: string }).text).toBe("****** ".repeat(300));
		// 打码之后的内容取整到 KiB 是另一个数：大小字段不是从它算的。
		const maskedKib =
			Math.ceil(Buffer.byteLength(JSON.stringify({ text: "****** ".repeat(300) })) / KIB) * KIB;
		expect(maskedKib).toBeLessThan(omitted as number);
	});

	it("写入时打码的运行：大的参数不从数据库读出来（读视图时数据库发来的字节远小于存着的），视图只给大小", async () => {
		// 参数用压不动的随机内容（`incompressibleAs`）：重复串会被 PostgreSQL 的 TOAST 压掉，「存着 2 MB」要真的是 2 MB，
		// 才量得出读视图时有没有把它读出来。
		const { run, chains } = await seedRunIo(cp, [], {
			maskedOnWrite: true,
			subflows: Array.from({ length: 20 }, (_, i) => ({
				name: `sub${String(i + 1).padStart(2, "0")}`,
				params: incompressibleAs(100_000),
				startedAt: at(i),
			})),
		});
		const proxy = await countingProxy(cp.database.url);
		const opened = openDatabase(proxy.url, () => {});
		try {
			await getRunView(opened.db, run); // 预热：连接、类型信息
			const before = proxy.received();

			const view = await getRunView(opened.db, run);

			// 存着 2 MB，读视图时数据库只发来大小（远不到 1 MiB）。
			expect(proxy.received() - before).toBeLessThan(TOTAL_LIMIT);
			const first = view?.chains.find((c) => c.chain_id === "sub01");
			expect(first?.params).toEqual({});
			expect(first?.params_omitted_bytes).toBe(98 * KIB);
			// 全文照常取得到。
			expect((await paramsOf(run, chains.sub01 as string)).status).toBe(200);
		} finally {
			await opened.close();
			await proxy.close();
		}
	}, 60_000);
});
