// 关键处理（Mutex.run 的回调）里被 await 的数据库操作都经统一入口 engineTransaction；事务的回调里够不着 Mutex.run。
// 用 TypeScript 的类型检查器按符号核，不看文本：起点是每个传给 Mutex.run 的回调，沿调用往下走到 src 里声明的函数和方法。
// 解析不到实现的调用（接口成员、函数类型的字段和参数）和不往下走的函数都要在登记表里有一行理由；没登记就是无法证明，报红。
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { Finding, Registries, Scan } from "./support/mutex-db-model.js";
import { ENGINE_TRANSACTION, LATER, WAITS_FILE } from "./support/mutex-db-model.js";
import { scanMutexDb } from "./support/mutex-db-scan.js";
import { openFixtureProject, openProject } from "./support/write-site-scan.js";

const SERVER = join(import.meta.dirname, "..");
const FIXTURE = join(import.meta.dirname, "fixtures/mutex-db");

const REAL: Registries = {
	functions: {
		[ENGINE_TRANSACTION]: "它自己开事务",
		"src/engine/dispatch-protocol.ts:DispatchProtocol.recover":
			"启动：开始接受连接和请求之前跑一次（control-plane.ts），没有别的处理在等它",
		"src/engine/released.ts:Releases.#deleteLater": `${LATER}：删除运行的加密副本，放进 afterCommit，不等它`,
		"src/feishu/feishu-delivery.ts:FeishuDelivery.wake": `${LATER}：起投递循环、立即返回，不等投递`,
		"src/secrets/run-secrets.ts:RunSecrets.#bump": `${LATER}：提交之后给进程内缓存换代，同步，没有数据库`,
		"src/secrets/run-secrets.ts:RunSecrets.#remember": `${LATER}：提交之后换进程内缓存里的副本，同步，没有数据库`,
		"src/sessions/session-events.ts:SessionEvents.announce": `${LATER}：交给会话的推送链（void），不等它`,
	},
	members: {
		"src/engine/step.ts:ChainDriver.event": `${LATER}：派发的后续事件，自己进 Mutex.run；只在 void 里另起、不等它`,
		"src/engine/step.ts:Step.afterCommit": `${LATER}：回调是 () => void、这里不等；放回调的地方都在 step 的事务里，反向那一遍检查它们直接调用的`,
		"src/sse/topics.ts:Topics.#listeners": `${LATER}：订阅者（SSE 推送）收到通知后另起读库（void、serial），不等它`,
		"src/engine/dispatch-hooks.ts:DispatchHooks.*":
			"测试钩子：生产里不传（control-plane-options.ts 的 dispatchHooks 只有测试给）",
		"src/orchestrations/document-size.ts:SizeHooks.probe":
			"测试钩子：生产里不传（control-plane-options.ts 的 scenarioSizeHooks 只有测试给）",
		"src/sessions/session-rows.ts:SessionStoreDeps.afterDetailRow": "测试钩子：生产里不传",
		"src/util/async-queue.ts:AsyncQueue.#wake": "没有数据库：迭代器等下一条消息时留下的 resolve",
		"src/agents/peer-tickets.ts:PeerTickets.constructor(onTruncated)":
			"没有数据库：写一行日志（control-plane.ts 给的）",
		"src/logs/secrets.ts:Lazy.watch": "没有数据库：值集合的缓存按字节数记账（secretSetOf 给的）",
		"src/engine/assign-content.ts:createAssignContent(options).wireBytes":
			"测试钩子：生产里来自 dispatchHooks，不传（control-plane.ts）",
	},
};

/** 登记表里没有用到的行。 */
function staleRows(registries: Registries, used: ReadonlySet<string>): string[] {
	return (["functions", "members"] as const).flatMap((kind) =>
		Object.keys(registries[kind])
			.map((key) => `${kind}:${key}`)
			.filter((row) => !used.has(row)),
	);
}

/** 没写理由的行。 */
function blankReasons(registries: Registries): string[] {
	return (["functions", "members"] as const).flatMap((kind) =>
		Object.entries(registries[kind])
			.filter(([, reason]) => reason.trim() === "")
			.map(([key]) => `${kind}:${key}`),
	);
}

function report(title: string, reds: readonly Finding[]): string {
	const lines = reds.map((f) => `- ${f.at} ${f.why}\n    经过：${f.path.join(" → ")}`);
	return [title, ...lines].join("\n");
}

describe("Mutex.run 的回调和事务的回调", () => {
	let scan: Scan;
	beforeAll(() => {
		scan = scanMutexDb(openProject(SERVER), SERVER, REAL);
	}, 300_000);

	it("关键处理里的数据库操作都经统一入口", () => {
		expect(scan.roots.length, "找不到 Mutex.run 的起点").toBeGreaterThan(0);
		const reds = scan.reds.filter((f) => f.check === "mutex");
		const title =
			"Mutex.run 的回调里，下面这些被 await 的数据库操作没有经 engineTransaction（或解析不到实现、没有登记）。" +
			"改成经 engineTransaction；确实碰不到数据库的注入成员，在 REAL.members 里登记一行理由：";
		expect(reds, report(title, reds)).toEqual([]);
	});

	it("事务的回调里够不着 Mutex.run", () => {
		expect(scan.transactionRoots.length, "找不到事务回调的起点").toBeGreaterThan(0);
		const reds = scan.reds.filter((f) => f.check === "transaction");
		const undecided = [...scan.undecided].map((key) => `- ${key}：${REAL.members[key]}`);
		const title = "engineTransaction 和 db.transaction 的回调里够得着 Mutex.run，或者判不出来：";
		const message = [
			report(title, reds),
			"这一遍判不出、靠登记的理由放行的：",
			...(undecided.length > 0 ? undecided : ["（无）"]),
		].join("\n");
		expect(reds, message).toEqual([]);
	});

	it("登记表的每一行都写了理由，也都还用得上", () => {
		expect(blankReasons(REAL), "这些行没写理由").toEqual([]);
		expect(staleRows(REAL, scan.used), "这些行没有哪一遍用到，删掉").toEqual([]);
	});

	it("事务和连接的设置只在统一入口里设", () => {
		expect(scan.referencedIn(WAITS_FILE, "limitEngineWaits")).toEqual([ENGINE_TRANSACTION]);
		expect(scan.referencedIn("src/db/transaction-context.ts", "withBorrowLimit")).toEqual([
			ENGINE_TRANSACTION,
		]);
	});
});

const FIXTURE_REGISTRIES: Registries = {
	functions: {
		[ENGINE_TRANSACTION]: "它自己开事务",
		"src/cases/05-after-commit.ts:Case05.#purge": `${LATER}：夹具`,
		"src/cases/09-timers-void.ts:Case09.#later": `${LATER}：夹具`,
		"src/cases/17-later-awaited.ts:Case17.#flush": `${LATER}：夹具`,
		"src/cases/18-startup.ts:Case18.start": "启动：夹具",
	},
	members: {
		"src/cases/10-registered-member.ts:Hooks10.*": "测试钩子：夹具",
		"src/cases/16-stale-registry.ts:Gone16.missing": "没有数据库：夹具",
	},
};

describe("检查本身（夹具）", () => {
	let scan: Scan;
	beforeAll(() => {
		scan = scanMutexDb(openFixtureProject(FIXTURE), FIXTURE, FIXTURE_REGISTRIES);
	}, 120_000);
	const redsIn = (name: string) =>
		scan.reds.filter((f) => f.at.startsWith(`src/cases/${name}.ts:`));
	const whys = (name: string) =>
		redsIn(name)
			.map((f) => `${f.check} ${f.why}`)
			.sort();

	it("每个 Mutex.run 的调用都是起点，起点外面的事务回调也都找得到", () => {
		expect(scan.roots.length).toBe(19);
		expect(scan.transactionRoots.length).toBe(4);
	});

	it("关键处理里直接在 Db 上更新报红", () => {
		expect(whys("01-bare-update")).toEqual([
			"mutex 直接在 Db 上调用 this.deps.db.update：不经 engineTransaction",
		]);
	});

	it("经 engineTransaction 的数据库操作不报红", () => {
		expect(whys("02-engine-transaction")).toEqual([]);
	});

	it("往下两层调用里的 db.select 报红，路径写出经过的函数", () => {
		const [red, ...rest] = redsIn("03-two-deep");
		expect(rest).toEqual([]);
		expect(red?.why).toBe("直接在 Db 上调用 this.deps.db.select：不经 engineTransaction");
		expect(red?.path.slice(1)).toEqual([
			"src/cases/03-two-deep.ts:Case03.#outer",
			"src/cases/03-two-deep.ts:Case03.#inner",
		]);
	});

	it("没登记、找不到实现的注入成员报红", () => {
		expect(whys("04-unregistered-member")).toEqual([
			"mutex 解析不到实现的调用没有登记，无法证明不碰数据库：src/cases/04-unregistered-member.ts:Hooks04.onDone",
		]);
	});

	it("放进 afterCommit 的闭包不往下走", () => {
		expect(whys("05-after-commit")).toEqual([]);
	});

	it("换名导入、存进变量、解构出来的 run 都是起点", () => {
		expect(whys("06-alias-roots")).toEqual([
			"mutex 直接在 Db 上调用 this.deps.db.delete：不经 engineTransaction",
			"mutex 直接在 Db 上调用 this.deps.db.insert：不经 engineTransaction",
		]);
	});

	it("Mutex.run 被当作值拿走时报红", () => {
		expect(whys("07-run-as-value")).toEqual(["mutex Mutex.run 被当作值用了，找不到起点"]);
	});

	it("直接在 pg.Pool 上查询报红", () => {
		expect(whys("08-pool-query")).toEqual([
			"mutex 直接在 pg.Pool 上调用 this.deps.database.pool.query：不经 engineTransaction",
		]);
	});

	it("定时器里的和 void 另起的不往下走", () => {
		expect(whys("09-timers-void")).toEqual([]);
	});

	it("登记过的注入成员放行", () => {
		expect(whys("10-registered-member")).toEqual([]);
	});

	it("事务的回调里直接或往下调用 Mutex.run 都报红", () => {
		expect(whys("11-transaction-reaches-mutex")).toEqual([
			"transaction 事务的回调里够得着 Mutex.run",
			"transaction 事务的回调里够得着 Mutex.run",
		]);
	});

	it("事务的回调里只做数据库操作不报红", () => {
		expect(whys("12-transaction-plain")).toEqual([]);
	});

	it("Db | Tx 形参按传进来的算：传事务的不报红，传 Db 的报红", () => {
		const [red, ...rest] = redsIn("13-db-or-tx-param");
		expect(rest).toEqual([]);
		expect(red?.why).toBe("直接在 Db 上调用 db.select：不经 engineTransaction");
		expect(red?.path.at(-1)).toBe("src/cases/13-db-or-tx-param.ts:countItems");
	});

	it("调用外层函数的函数形参时按调用方传进来的往下走", () => {
		expect(whys("14-callback-param")).toEqual([
			"mutex 直接在 Db 上调用 this.deps.db.delete：不经 engineTransaction",
		]);
	});

	it("接口成员找得到实现时往实现里走", () => {
		expect(whys("15-interface-impl")).toEqual([
			"mutex 直接在 Db 上调用 db.select：不经 engineTransaction",
		]);
	});

	it("没有哪一遍用到的登记行算过时，没写理由的行也找得出来", () => {
		expect(staleRows(FIXTURE_REGISTRIES, scan.used)).toEqual([
			"members:src/cases/16-stale-registry.ts:Gone16.missing",
		]);
		expect(blankReasons({ functions: { "a.ts:f": " " }, members: {} })).toEqual([
			"functions:a.ts:f",
		]);
	});

	it("登记为提交之后另起的函数在关键处理里被 await 时报红", () => {
		expect(whys("17-later-awaited")).toEqual([
			"mutex 登记为「提交之后另起」的调用在这里被 await：src/cases/17-later-awaited.ts:Case17.#flush",
		]);
	});

	it("起点所在的函数登记为启动时不往下走", () => {
		expect(whys("18-startup")).toEqual([]);
	});

	it("统一入口之外引用连接的设置的地方都列出来", () => {
		expect(scan.referencedIn(WAITS_FILE, "limitEngineWaits")).toEqual([ENGINE_TRANSACTION]);
		expect(scan.referencedIn("src/db/transaction-context.ts", "withBorrowLimit")).toEqual([
			ENGINE_TRANSACTION,
			"src/cases/19-outside-entry.ts:borrowElsewhere",
		]);
	});
});
