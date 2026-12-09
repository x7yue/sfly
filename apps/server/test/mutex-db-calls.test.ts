// 关键处理里的数据库操作都经统一入口 engineTransaction；事务里不再进关键处理。登记表里的每一行写明理由。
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
		"src/feishu/engine-notifications.ts:EngineNotifications.#flush":
			"事务提交之前在这个 step 的事务里做：数据库操作都经 step.tx，不进 Mutex.run",
		"src/engine/run-chains.ts:loadChains":
			"建账本时在这个 step 的事务里读，经 step.tx，不进 Mutex.run",
		"src/secrets/run-vault.ts:RunVaults.put":
			"事务提交之前在这个 step 的事务里做：把这一步最终的副本写进库，经 step.tx，不进 Mutex.run",
		"src/engine/run-chains.ts:describeMismatch": "没有数据库：比较账本和读出来的行，只看内存",
		"src/engine/dispatch-protocol.ts:DispatchProtocol.recover":
			"启动：开始接受连接和请求之前跑一次（control-plane.ts），没有别的处理在等它",
		"src/engine/released.ts:Releases.#deleteLater": `${LATER}：删除运行的加密副本，放进 afterCommit，不等它`,
		"src/feishu/feishu-delivery.ts:FeishuDelivery.wake": `${LATER}：起投递循环、立即返回，不等投递`,
		"src/secrets/run-secrets.ts:RunSecrets.#bump": `${LATER}：提交之后给进程内缓存换代，同步，没有数据库`,
		"src/secrets/run-secrets.ts:RunSecrets.#remember": `${LATER}：提交之后换进程内缓存里的副本，同步，没有数据库`,
		"src/engine/dispatch-protocol.ts:MissedHeartbeats.record": `${LATER}：记下没上报心跳的任务，只改内存`,
		"src/engine/dispatch-protocol.ts:MissedHeartbeats.reset": `${LATER}：清掉记录，只改内存`,
		"src/agents/agent-hub.ts:AgentConnection.heartbeat": `${LATER}：把连接标为准备好，只改内存`,
		"src/sessions/session-events.ts:SessionEvents.announce": `${LATER}：交给会话的推送链（void），不等它`,
		"src/agents/install-status-writer.ts:InstallStatusWriter.#forgotten": `${LATER}：连接结束后放下它没写的安装状态、接着处理别的连接的，不等它`,
	},
	members: {
		"src/agents/agent-auth.ts:now": "没有数据库：读时钟",
		"src/engine/step.ts:ChainDriver.event": `${LATER}：派发的后续事件，自己进 Mutex.run；只在 void 里另起、不等它`,
		"src/engine/step.ts:Step.beforeCommit":
			"事务提交之前在这个 step 的事务里做：数据库操作都经 step.tx，不进 Mutex.run",
		"src/engine/step.ts:Step.afterCommit": `${LATER}：回调是 () => void、这里不等；放回调的地方都在 step 的事务里，反向那一遍检查它们直接调用的`,
		"src/runs/run-read.ts:planOf:plans.get(version.id)": "没有数据库：只读内存里的函数表",
		"src/runs/run-read.ts:plans": "没有数据库：内存里的函数表",
		"src/secrets/run-secrets.ts:InStep.afterCommit": `${LATER}：回调放进提交之后的列表`,
		"src/secrets/run-secrets.ts:InStep.beforeCommit":
			"事务提交之前在这个 step 的事务里做：数据库操作都经 step.tx，不进 Mutex.run",
		"src/engine/earlier-outputs.ts:loadEarlierOutputs(options).copied":
			"没有数据库：用本步里已经读到的副本，算哪些任务的输出有原样的副本",
		"src/orchestrations/orchestration-store.ts:AfterCommit.announce": `${LATER}：回调放进提交之后的列表`,
		"src/gateway/agent-gateway.ts:valid": "没有数据库：握手是否还有效的判断，只读内存",
		"src/agents/agent-hub.ts:AgentConnection.onClosed":
			"没有数据库：连接第一次关闭时放下它没写的安装状态（attach 里给的），只改内存",
		"src/sse/topics.ts:Topics.#listeners": `${LATER}：订阅者（SSE 推送）收到通知后另起读库（void、serial），不等它`,
		"src/orchestrations/version-check.ts:ErrorLog.error": "没有数据库：写一行日志（请求的 log）",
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

describe("关键处理和事务", () => {
	let scan: Scan;
	beforeAll(() => {
		scan = scanMutexDb(openProject(SERVER), SERVER, REAL);
	}, 300_000);

	it("关键处理里的数据库操作都经统一入口", () => {
		expect(scan.roots.length, "找不到关键处理").toBeGreaterThan(0);
		const reds = scan.reds.filter((f) => f.check === "mutex");
		const title = "关键处理里下面这些数据库操作没有经统一入口，或无法证明不碰数据库：";
		expect(reds, report(title, reds)).toEqual([]);
	});

	it("事务里不再进关键处理", () => {
		expect(scan.transactionRoots.length, "找不到事务").toBeGreaterThan(0);
		const reds = scan.reds.filter((f) => f.check === "transaction");
		expect(reds, report("事务里进了关键处理，或无法证明没有进：", reds)).toEqual([]);
	});

	it("登记表的每一行都写了理由，也都还用得上", () => {
		expect(blankReasons(REAL), "这些行没写理由").toEqual([]);
		expect(staleRows(REAL, scan.used), "这些行没有哪一遍用到，删掉").toEqual([]);
	});

	it("事务和连接的设置只在统一入口里设", () => {
		expect(scan.referencedIn(WAITS_FILE, "limitEngineWaits")).toEqual([ENGINE_TRANSACTION]);
		expect(scan.referencedIn("src/db/transaction-context.ts", "withBorrowLimit")).toEqual([
			ENGINE_TRANSACTION,
			"src/db/auth-transaction.ts:authTransaction",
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
		"src/cases/05-after-commit.ts:Step05.afterCommit": `${LATER}：夹具`,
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

	it("找得到全部关键处理和事务", () => {
		expect(scan.roots.length).toBe(26);
		expect(scan.transactionRoots.length).toBe(5);
	});

	it("关键处理里直接更新数据库报红", () => {
		expect(whys("01-bare-update")).toEqual([
			"mutex 直接在 Db 上调用 this.deps.db.update：不经 engineTransaction",
		]);
	});

	it("经 engineTransaction 的数据库操作不报红", () => {
		expect(whys("02-engine-transaction")).toEqual([]);
	});

	it("往下两层调用里的数据库查询报红，路径写出经过的函数", () => {
		const [red, ...rest] = redsIn("03-two-deep");
		expect(rest).toEqual([]);
		expect(red?.why).toBe("直接在 Db 上调用 this.deps.db.select：不经 engineTransaction");
		expect(red?.path.slice(1)).toEqual([
			"src/cases/03-two-deep.ts:Case03.#outer",
			"src/cases/03-two-deep.ts:Case03.#inner",
		]);
	});

	it("没登记、找不到实现的成员报红", () => {
		expect(whys("04-unregistered-member")).toEqual([
			"mutex 解析不到实现的调用没有登记，无法证明不碰数据库：src/cases/04-unregistered-member.ts:Hooks04.onDone",
		]);
	});

	it("提交之后才做的数据库操作，登记过的不报红", () => {
		expect(whys("05-after-commit")).toEqual([]);
	});

	it("换了写法拿到的 Mutex 同样检查", () => {
		expect(whys("06-alias-roots")).toEqual([
			"mutex 直接在 Db 上调用 this.deps.db.delete：不经 engineTransaction",
			"mutex 直接在 Db 上调用 this.deps.db.insert：不经 engineTransaction",
		]);
	});

	it("Mutex.run 被当作值拿走时报红", () => {
		expect(whys("07-run-as-value")).toEqual(["mutex Mutex.run 被当作值用了，找不到起点"]);
	});

	it("直接在连接池上查询报红", () => {
		expect(whys("08-pool-query")).toEqual([
			"mutex 直接在 pg.Pool 上调用 this.deps.database.pool.query：不经 engineTransaction",
		]);
	});

	it("稍后再做的数据库操作不报红", () => {
		expect(whys("09-timers-void")).toEqual([]);
	});

	it("登记过的成员放行", () => {
		expect(whys("10-registered-member")).toEqual([]);
	});

	it("事务里进关键处理报红", () => {
		expect(whys("11-transaction-reaches-mutex")).toEqual([
			"transaction 事务的回调里够得着 Mutex.run",
			"transaction 事务的回调里够得着 Mutex.run",
		]);
	});

	it("事务里只做数据库操作不报红", () => {
		expect(whys("12-transaction-plain")).toEqual([]);
	});

	it("传事务的不报红，传 Db 的报红", () => {
		const [red, ...rest] = redsIn("13-db-or-tx-param");
		expect(rest).toEqual([]);
		expect(red?.why).toBe("直接在 Db 上调用 db.select：不经 engineTransaction");
		expect(red?.path.at(-1)).toBe("src/cases/13-db-or-tx-param.ts:countItems");
	});

	it("调用传进来的函数时按调用方传的检查", () => {
		expect(whys("14-callback-param")).toEqual([
			"mutex 直接在 Db 上调用 this.deps.db.delete：不经 engineTransaction",
		]);
	});

	it("接口成员找得到实现时检查实现", () => {
		expect(whys("15-interface-impl")).toEqual([
			"mutex 直接在 Db 上调用 db.select：不经 engineTransaction",
		]);
	});

	it("没用到的登记行算过时，没写理由的行也找得出来", () => {
		expect(staleRows(FIXTURE_REGISTRIES, scan.used)).toEqual([
			"members:src/cases/16-stale-registry.ts:Gone16.missing",
		]);
		expect(blankReasons({ functions: { "a.ts:f": " " }, members: {} })).toEqual([
			"functions:a.ts:f",
		]);
	});

	it("登记为提交之后做的操作在关键处理里被等待时报红", () => {
		expect(whys("17-later-awaited")).toEqual([
			"mutex 登记为「提交之后另起」的调用在这里被 await：src/cases/17-later-awaited.ts:Case17.#flush",
		]);
	});

	it("启动时只跑一次的处理不报红", () => {
		expect(whys("18-startup")).toEqual([]);
	});

	it("来源追不到的调用报红", () => {
		expect(whys("20-trace-too-deep")).toEqual([
			"mutex 解析不到实现的调用没有登记，无法证明不碰数据库：src/cases/20-trace-too-deep.ts:Case20.#p1(cb)",
		]);
	});

	it("从容器里取出的函数报红", () => {
		expect(whys("21-container-function")).toEqual([
			"mutex 解析不到实现的调用没有登记，无法证明不碰数据库：src/cases/21-container-function.ts:Case21.#handlers",
		]);
	});

	it("没有登记的函数报红", () => {
		expect(whys("24-container-value")).toEqual([
			"mutex 解析不到实现的调用没有登记，无法证明不碰数据库：src/cases/24-container-value.ts:Case24.run:this.#handlers.get(name)",
		]);
	});

	it("没有登记的回调报红", () => {
		expect(whys("25-stored-library-typed")).toEqual([
			"mutex 解析不到实现的调用没有登记，无法证明不碰数据库：src/cases/25-stored-library-typed.ts:Case25.#callback",
		]);
	});

	it("没有登记的函数值报红", () => {
		expect(whys("26-direct-element")).toEqual([
			"mutex 解析不到实现的调用没有登记，无法证明不碰数据库：src/cases/26-direct-element.ts:15:this.#callbacks[0]",
		]);
	});

	it("放进没登记的集合的函数报红", () => {
		expect(whys("22-unregistered-store")).toEqual(["mutex 存下来的函数没有登记：step.later.push"]);
	});

	it("登记时的复核回调：传事务的不报红，漏传事务的报红", () => {
		const [red, ...rest] = redsIn("23-verify-callback");
		expect(rest).toEqual([]);
		expect(red?.why).toBe("直接在 Db 上调用 db.select：不经 engineTransaction");
		expect(red?.path.at(-1)).toBe("src/cases/23-verify-callback.ts:Auth23.recheck");
		expect(red?.path.some((p) => p.includes("Gateway23.bad"))).toBe(true);
		expect(red?.path.some((p) => p.includes("Gateway23.good"))).toBe(false);
	});

	it("统一入口之外引用连接设置的地方都列出来", () => {
		expect(scan.referencedIn(WAITS_FILE, "limitEngineWaits")).toEqual([ENGINE_TRANSACTION]);
		expect(scan.referencedIn("src/db/transaction-context.ts", "withBorrowLimit")).toEqual([
			ENGINE_TRANSACTION,
			"src/cases/19-outside-entry.ts:borrowElsewhere",
		]);
	});
});
