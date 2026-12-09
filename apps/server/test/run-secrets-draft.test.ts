// 一步里一个运行的加密副本在提交之前写入库（#1238）：这一步第一次要改副本时从已提交的那一份拷出一份草稿，之后这一步里的改动都改它，
// 提交之前把最终的草稿写进库、提交之后换缓存；回滚了库和缓存都不变。不连数据库：`RunVaults` 用一个内存替身（记下每次写库的内容）。
import { describe, expect, it } from "vitest";
import type { Tx } from "../src/db/database.js";
import { RunSecrets, VaultDraft } from "../src/secrets/run-secrets.js";
import type { RunVault } from "../src/secrets/run-vault.js";

const empty = (): RunVault => ({ values: [], params: {}, outputs: {} });
const vaultOf = (over: Partial<RunVault> = {}): RunVault => ({ ...empty(), ...over });

/** 内存里的「库」：记每次 put 的内容，读出来的是存进去时的一份拷贝（和从库里读回来一样）。 */
function memory(initial: Record<string, RunVault> = {}) {
	const stored = new Map(Object.entries(initial));
	const puts: Array<{ runId: string; vault: RunVault }> = [];
	const vaults = {
		get: async (_db: unknown, runId: string) => {
			const v = stored.get(runId);
			return v && structuredClone(v);
		},
		put: async (_tx: unknown, runId: string, vault: RunVault) => {
			const sealed = JSON.parse(JSON.stringify(vault)) as RunVault;
			puts.push({ runId, vault: sealed });
			stored.set(runId, sealed);
		},
		delete: async () => true,
	};
	return { secrets: new RunSecrets(vaults as never), stored, puts };
}

/** 一步：事务（只当 WeakMap 的键）和两组收尾。 */
function step() {
	const beforeCommit: Array<(step: never) => Promise<void>> = [];
	const afterCommit: Array<() => void> = [];
	return {
		tx: {} as Tx,
		beforeCommit,
		afterCommit,
		/** 提交：先提交之前的收尾（按登记的顺序），再提交之后的。 */
		commit: async () => {
			for (const f of beforeCommit) await f(undefined as never);
			for (const f of afterCommit) f();
		},
		/** 回滚：什么都不跑。 */
		rollback: () => undefined,
	};
}

describe("一步里一个运行的副本在提交之前写入库", () => {
	it("同一步里反复改（值、参数、输出、整份换），提交之前写进库的是最后的草稿", async () => {
		const { secrets, puts } = memory({ r1: vaultOf({ values: ["a"] }) });
		const s = step();
		const draft = await secrets.draft(s, "r1");
		expect(await secrets.draft(s, "r1")).toBe(draft);
		draft.addValues(["b"]);
		draft.params.c1 = { k: "v" };
		draft.outputs.t1 = { out: 1 };
		await secrets.addValues(s, "r1", ["c", "a"]);
		await secrets.addValues(s, "r1", ["a"]);
		expect(puts).toHaveLength(0);
		await s.commit();
		expect(puts).toHaveLength(1);
		expect(puts[0]).toEqual({
			runId: "r1",
			vault: { values: ["a", "b", "c"], params: { c1: { k: "v" } }, outputs: { t1: { out: 1 } } },
		});
	});

	it("提交之后缓存里的那一份和写进库的内容一样：写库之后草稿不再被改", async () => {
		const { secrets, puts } = memory({ r1: vaultOf({ values: ["a"] }) });
		const s = step();
		const draft = await secrets.draft(s, "r1");
		draft.addValues(["b"]);
		draft.outputs.t1 = { out: 1 };
		await s.commit();
		expect(puts).toHaveLength(1);
		const written = structuredClone(puts[0]?.vault);
		// 提交之后下一步读到的是那份草稿，内容和写进库的一样。
		const cached = await secrets.vault(step(), "r1");
		expect(cached).toBe(draft);
		expect(JSON.parse(JSON.stringify(cached))).toEqual(written);
		expect(puts).toHaveLength(1);
	});

	it("每个运行各写入自己的一份；一步里没碰的运行不写", async () => {
		const { secrets, puts } = memory({ r1: vaultOf(), r2: vaultOf(), r3: vaultOf() });
		const s = step();
		(await secrets.draft(s, "r1")).addValues(["x"]);
		(await secrets.draft(s, "r2")).addValues(["y"]);
		await secrets.vault(s, "r3");
		await s.commit();
		expect(puts.map((p) => p.runId).sort()).toEqual(["r1", "r2"]);
	});

	it("草稿是从已提交的那一份拷出来的：提交之前已提交的那一份不变，提交之后下一步读到新的", async () => {
		const { secrets } = memory({ r1: vaultOf({ values: ["a"], params: { c: { p: 1 } } }) });
		const before = await secrets.vault(step(), "r1");
		const s = step();
		const draft = await secrets.draft(s, "r1");
		draft.addValues(["b"]);
		draft.params.d = { q: 2 };
		expect(before.values).toEqual(["a"]);
		expect(before.params).toEqual({ c: { p: 1 } });
		// 同一个事务里接着读到的是草稿。
		expect(await secrets.vault(s, "r1")).toBe(draft);
		// 别的事务（别的步）这时读到的还是已提交的。
		expect((await secrets.vault(step(), "r1")).values).toEqual(["a"]);
		await s.commit();
		expect((await secrets.vault(step(), "r1")).values).toEqual(["a", "b"]);
		expect((await secrets.vault(step(), "r1")).params).toEqual({ c: { p: 1 }, d: { q: 2 } });
	});

	it("回滚（提交之前的收尾和提交之后的都没跑）：库和已提交的那一份都不变", async () => {
		const { secrets, stored, puts } = memory({ r1: vaultOf({ values: ["a"] }) });
		const s = step();
		(await secrets.draft(s, "r1")).addValues(["b"]);
		s.rollback();
		expect(puts).toHaveLength(0);
		expect(stored.get("r1")?.values).toEqual(["a"]);
		expect((await secrets.vault(step(), "r1")).values).toEqual(["a"]);
		// 下一步从头开始：不会带着回滚了的那份草稿。
		const next = step();
		expect((await secrets.draft(next, "r1")).values).toEqual(["a"]);
	});

	it("提交之前的收尾失败（写库出错）：不换缓存，提交之后的收尾不会跑", async () => {
		const failing = {
			get: async () => structuredClone(vaultOf({ values: ["a"] })),
			put: async () => {
				throw new Error("写库失败");
			},
			delete: async () => true,
		};
		const secrets = new RunSecrets(failing as never);
		const s = step();
		(await secrets.draft(s, "r1")).addValues(["b"]);
		await expect(s.commit()).rejects.toThrow("写库失败");
		expect((await secrets.vault(step(), "r1")).values).toEqual(["a"]);
	});

	it("两个步的草稿互不相干（按事务分）", async () => {
		const { secrets } = memory({ r1: vaultOf() });
		const s1 = step();
		const s2 = step();
		const d1 = await secrets.draft(s1, "r1");
		const d2 = await secrets.draft(s2, "r1");
		expect(d1).not.toBe(d2);
		d1.addValues(["only-1"]);
		expect(d2.values).toEqual([]);
	});
});

describe("addValues：已经都有就不建草稿、不写库", () => {
	it("已提交的副本里都有：返回 false，不登记收尾，不写库", async () => {
		const { secrets, puts } = memory({ r1: vaultOf({ values: ["a", 1, { k: "v" }] }) });
		const s = step();
		expect(await secrets.addValues(s, "r1", ["a", 1, { k: "v" }])).toBe(false);
		expect(await secrets.addValues(s, "r1", [])).toBe(false);
		await s.commit();
		expect(puts).toHaveLength(0);
	});

	it("有新的：返回 true，建草稿，写进库的是最终的一份；之后同一步再加同样的返回 false", async () => {
		const { secrets, puts } = memory({ r1: vaultOf({ values: ["a"] }) });
		const s = step();
		expect(await secrets.addValues(s, "r1", ["a", "b"])).toBe(true);
		expect(await secrets.addValues(s, "r1", ["b"])).toBe(false);
		expect(await secrets.addValues(s, "r1", ["c"])).toBe(true);
		await s.commit();
		expect(puts).toHaveLength(1);
		expect(puts[0]?.vault.values).toEqual(["a", "b", "c"]);
	});

	it("和原写法 withValues 逐步对照：同一串加法，每一步的值集合一样，返回值一样", async () => {
		/** 原写法（engine/write-masking.ts 里原来的 withValues）。 */
		const withValues = (vault: RunVault, values: readonly unknown[]): RunVault => {
			const known = new Set(vault.values.map((v) => JSON.stringify(v)));
			const added = values.filter((v) => !known.has(JSON.stringify(v)));
			return added.length === 0 ? vault : { ...vault, values: [...vault.values, ...added] };
		};
		const pool: unknown[] = [
			"a",
			"b",
			"c",
			1,
			2,
			"1",
			null,
			true,
			{ k: 1 },
			{ k: 1 },
			[1, 2],
			"a b",
		];
		// 固定的伪随机序列：每次加 0–3 个值，里面有重复的（同一次传进来两个相同的新值也要和原写法一样）。
		let seed = 12345;
		const rand = (n: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed % n;
		};
		const { secrets } = memory({ r1: vaultOf({ values: ["a", 2] }) });
		let reference = vaultOf({ values: ["a", 2] });
		const s = step();
		for (let i = 0; i < 60; i++) {
			const values = Array.from({ length: rand(4) }, () => pool[rand(pool.length)]);
			const next = withValues(reference, values);
			const added = await secrets.addValues(s, "r1", values);
			expect(added, `第 ${i} 次 ${JSON.stringify(values)}`).toBe(next !== reference);
			reference = next;
			expect((await secrets.vault(s, "r1")).values, `第 ${i} 次`).toEqual(reference.values);
		}
	});

	it("VaultDraft.replace 整份换掉之后，判重按新的值集合重建", () => {
		const draft = new VaultDraft(vaultOf({ values: ["a"] }));
		expect(draft.addValues(["a"])).toBe(false);
		draft.replace(vaultOf({ values: ["z"] }));
		expect(draft.addValues(["a"])).toBe(true);
		expect(draft.addValues(["z"])).toBe(false);
		expect(draft.values).toEqual(["z", "a"]);
	});
});

describe("write：新运行的第一份和整份替换", () => {
	it("新运行：write 之后同一步读到它，再 write 换掉它，写进库的是最后一份", async () => {
		const { secrets, puts } = memory();
		const s = step();
		await secrets.write(s, "new", vaultOf({ values: ["a"] }));
		expect((await secrets.vault(s, "new")).values).toEqual(["a"]);
		await secrets.write(s, "new", vaultOf({ values: ["a", "b"], params: { c: { k: 1 } } }));
		await secrets.addValues(s, "new", ["c"]);
		await s.commit();
		expect(puts).toHaveLength(1);
		expect(puts[0]?.vault).toEqual({
			values: ["a", "b", "c"],
			params: { c: { k: 1 } },
			outputs: {},
		});
		expect((await secrets.vault(step(), "new")).values).toEqual(["a", "b", "c"]);
	});

	it("write 不会拿到传进来的那个对象改：之后改草稿不影响传进来的", async () => {
		const { secrets } = memory();
		const given = vaultOf({ values: ["a"], params: { c: { k: 1 } } });
		const s = step();
		await secrets.write(s, "new", given);
		(await secrets.draft(s, "new")).addValues(["b"]);
		expect(given.values).toEqual(["a"]);
	});
});

describe("副本已删除", () => {
	it("draft、addValues、vault 都抛出，不写库", async () => {
		const { secrets, stored, puts } = memory({ r1: vaultOf() });
		await secrets.deleting("r1", async () => {
			stored.delete("r1");
			return true;
		});
		const s = step();
		await expect(secrets.draft(s, "r1")).rejects.toThrow(/已经删除/);
		await expect(secrets.addValues(s, "r1", ["a"])).rejects.toThrow(/已经删除/);
		await expect(secrets.vault(s, "r1")).rejects.toThrow(/已经删除/);
		await s.commit();
		expect(puts).toHaveLength(0);
	});
});
