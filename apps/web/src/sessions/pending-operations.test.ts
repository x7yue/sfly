import type {
	PendingOperationStatus,
	PendingOperationView,
	SessionDetailResponse,
	SessionEvent,
} from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { projectScopesFrom } from "#/lib/project";
import {
	approvableCount,
	decider,
	decisionState,
	missingScopes,
	OPERATION_RECORD_STATUS,
	OPERATION_STATUS,
	orderOperations,
	pathTarget,
	pendingBySession,
	requestPath,
	requiredScopes,
} from "./pending-operations";
import { applyEvent, emptyTimeline } from "./timeline";
import { initialSession, reduceSession } from "./use-session-timeline";

// 会话页的待批准的操作（#496）：按钮可不可用（按会话所属项目的范围，不知道时不可用）、状态和结果怎么写、原请求怎么写
// （查询参数只写名字）、路径里哪一段链到页面、卡片的顺序，时间线上的那一行，
// 以及事件流推来 `operation` 事件时右栏重新读清单的信号。

const SCENARIO = "6a1e4f3c-9b7d-4e58-a2c1-5d0f8e7b3a96";
const RUN = "e5b8a0d2-4c36-4f19-8b7a-1d2c3e4f5a6b";
const OP = "0f3a9c1e-7d52-4b86-9e0a-3c4d5e6f7a81";
const SESSION_ID = "5d1c0a7e-3b2f-4c68-9a41-000000000001";

const view = (over: Partial<PendingOperationView> = {}): PendingOperationView => ({
	id: OP,
	project: "default",
	session_id: SESSION_ID,
	kind: "scenario",
	method: "POST",
	path: `/orchestrations/${SCENARIO}/versions`,
	reason: "会话令牌只能改这个会话建的和勾选了的场景",
	agents: null,
	summary: {
		state: "computed",
		lines: [
			[{ text: "改节点 " }, { member: "ping" }, { text: "：改 " }, { member: "inputs.host" }],
		],
	},
	status: "pending",
	requested_by: "小编",
	created_at: "2026-01-01T00:00:05.000Z",
	decided_by: null,
	decided_at: null,
	result: null,
	outcome: null,
	...over,
});

const EDITOR = {
	known: true,
	scopes: ["read", "run", "edit", "session_build", "publish"],
} as const;
const READER = { known: true, scopes: ["read"] } as const;

describe("批准、拒绝的按钮可不可用", () => {
	it("待批准、当前用户有这一种要的范围：两个按钮都可用", () => {
		expect(decisionState(view(), EDITOR)).toEqual({ show: true, enabled: true });
	});

	it("只读成员：按钮在但不可用，写明缺「编辑」", () => {
		const state = decisionState(view(), READER);
		expect(state).toEqual({
			show: true,
			enabled: false,
			reason: "你没有「编辑」范围，不能批准或拒绝这一条",
		});
	});

	it("取消运行、用 Agent 要「运行」，发布要「发布」，都还要写会话的「编辑」", () => {
		expect(requiredScopes("scenario")).toEqual(["edit"]);
		expect(requiredScopes("cancel_run")).toEqual(["run", "edit"]);
		expect(requiredScopes("agent")).toEqual(["run", "edit"]);
		expect(requiredScopes("publish")).toEqual(["publish", "edit"]);
		expect(missingScopes("publish", ["read", "run", "edit"])).toEqual(["publish"]);
		expect(missingScopes("cancel_run", ["read"])).toEqual(["run", "edit"]);
		const state = decisionState(view({ kind: "cancel_run" }), READER);
		expect(state.show && !state.enabled && state.reason).toBe(
			"你没有「运行」「编辑」范围，不能批准或拒绝这一条",
		);
	});

	it("不知道范围（项目清单还没读到、读失败了、会话的项目不在清单里）：按钮不可用，写为什么，不当作有权限", () => {
		expect(decisionState(view(), { known: false, why: "loading" })).toEqual({
			show: true,
			enabled: false,
			reason: "还不知道你在这个项目里的权限，暂时不能批准或拒绝",
		});
		expect(decisionState(view(), { known: false, why: "failed" })).toEqual({
			show: true,
			enabled: false,
			reason: "读不到你在这个项目里的权限，暂时不能批准或拒绝：刷新页面重试",
		});
		expect(decisionState(view(), { known: false, why: "missing" })).toMatchObject({
			show: true,
			enabled: false,
		});
		// 处理过的照样没有按钮。
		expect(decisionState(view({ status: "succeeded" }), { known: false, why: "failed" })).toEqual({
			show: false,
		});
	});

	it("范围取会话所属项目的那一项；清单没读到、读失败了、项目不在清单里时是不知道", () => {
		const data = {
			projects: [
				{ id: "default", scopes: [...EDITOR.scopes] },
				{ id: "beta", scopes: [...READER.scopes] },
			],
		};
		const ok = { status: "success" as const, data };
		expect(projectScopesFrom(ok, "beta")).toEqual(READER);
		expect(projectScopesFrom(ok, "default")).toEqual(EDITOR);
		expect(projectScopesFrom(ok, "gamma")).toEqual({ known: false, why: "missing" });
		expect(projectScopesFrom({ status: "pending" }, "default")).toEqual({
			known: false,
			why: "loading",
		});
		// 先读成功、后台刷新失败：缓存里还有上次的数据，也算不知道（旧的范围可能已经不对了）。
		expect(projectScopesFrom({ status: "error", data }, "default")).toEqual({
			known: false,
			why: "failed",
		});
		// 在默认项目里是编辑者、在会话的项目里只读：按会话的项目，不可用。
		expect(decisionState(view({ project: "beta" }), projectScopesFrom(ok, "beta"))).toMatchObject({
			show: true,
			enabled: false,
		});
		// 在项目里但一个范围都没有（空数组）是知道了、缺范围，不是不知道。
		expect(
			decisionState(
				view(),
				projectScopesFrom(
					{ status: "success", data: { projects: [{ id: "default", scopes: [] }] } },
					"default",
				),
			),
		).toEqual({ show: true, enabled: false, reason: "你没有「编辑」范围，不能批准或拒绝这一条" });
	});

	it("不是待批准的（正在执行、处理过、失效、作废）：没有按钮", () => {
		const others: PendingOperationStatus[] = [
			"executing",
			"succeeded",
			"failed",
			"rejected",
			"expired",
			"void",
		];
		for (const status of others) {
			expect(decisionState(view({ status }), EDITOR)).toEqual({ show: false });
		}
	});
});

describe("状态和结果的写法", () => {
	it("每种状态一句话和一个状态形状：只有待批准的用提醒的形状", () => {
		expect(OPERATION_STATUS.pending).toEqual({ kind: "warn", text: "待批准" });
		expect(OPERATION_STATUS.executing).toEqual({ kind: "running", text: "已批准，正在执行" });
		expect(OPERATION_STATUS.succeeded).toEqual({ kind: "ok", text: "已批准，执行成功" });
		expect(OPERATION_STATUS.failed).toEqual({ kind: "failed", text: "已批准，执行失败" });
		expect(OPERATION_STATUS.rejected).toEqual({ kind: "stopped", text: "已拒绝" });
		expect(OPERATION_STATUS.expired).toEqual({ kind: "cancelled", text: "已失效" });
		expect(OPERATION_STATUS.void).toEqual({ kind: "skipped", text: "已作废" });
	});

	it("时间线上新建的那一行是经过，不喊人处理：「等人批准」、中性的形状；其余和卡片一样", () => {
		expect(OPERATION_RECORD_STATUS.pending).toEqual({ kind: "pending", text: "等人批准" });
		expect(OPERATION_RECORD_STATUS.succeeded).toEqual(OPERATION_STATUS.succeeded);
		expect(OPERATION_RECORD_STATUS.void).toEqual(OPERATION_STATUS.void);
	});

	it("谁处理的：批准（执行中、成功、失败）、拒绝写处理的人；待批准、失效、作废没有处理的人", () => {
		expect(decider(view({ status: "succeeded", decided_by: "小审" }))).toEqual({
			by: "小审",
			verb: " 批准",
		});
		expect(decider(view({ status: "failed", decided_by: "小审" }))).toEqual({
			by: "小审",
			verb: " 批准",
		});
		expect(decider(view({ status: "rejected", decided_by: "小审" }))).toEqual({
			by: "小审",
			verb: " 拒绝",
		});
		expect(decider(view())).toBeNull();
		expect(decider(view({ status: "expired" }))).toBeNull();
		expect(decider(view({ status: "void" }))).toBeNull();
	});
});

describe("原请求怎么写：查询参数只写名字，值一律不写", () => {
	it("没有查询参数：原样", () => {
		expect(requestPath(`/orchestrations/${SCENARIO}/versions`)).toBe(
			`/orchestrations/${SCENARIO}/versions`,
		);
		expect(requestPath("/")).toBe("/");
	});

	it("有查询参数：只写名字，按原来的先后，重复的写一次", () => {
		expect(requestPath(`/runs/${RUN}/cancel?dry_run=1&force=yes`)).toBe(
			`/runs/${RUN}/cancel?dry_run&force`,
		);
		expect(requestPath("/x?force")).toBe("/x?force");
		expect(requestPath("/x?a=1&b=2&a=3")).toBe("/x?a&b");
	});

	it("值里有特殊字符（=、?、&、#、编码过的、空白、换行）：都不出现", () => {
		const secret = "s3cr%26et=x?y#z w\n";
		const shown = requestPath(`/x?token=${secret}&q=a=b=c&next=/y?z=1`);
		expect(shown).toBe("/x?token&q&next");
		for (const part of ["s3cr", "%26", "a=b", "/y", "z=1", "#z"]) {
			expect(shown).not.toContain(part);
		}
		// 名字不解码：编码过的名字原样写。
		expect(requestPath("/x?dry%5Frun=1")).toBe("/x?dry%5Frun");
	});

	it("没有名字的（只有问号、只有值、空的一段）：不写", () => {
		expect(requestPath("/x?")).toBe("/x");
		expect(requestPath("/x?=secret")).toBe("/x");
		expect(requestPath("/x?&&a=1&")).toBe("/x?a");
	});

	it("查询参数里的值不影响链到页面的那一段", () => {
		expect(pathTarget(requestPath(`/runs/${RUN}?reason=${SCENARIO}`))).toEqual({
			kind: "run",
			id: RUN,
			before: "/runs/",
			after: "?reason",
		});
	});
});

describe("原请求的路径里链到页面的一段", () => {
	it("场景的路径：ID 链到场景页，前后原样", () => {
		expect(pathTarget(`/orchestrations/${SCENARIO}/versions`)).toEqual({
			kind: "scenario",
			id: SCENARIO,
			before: "/orchestrations/",
			after: "/versions",
		});
		expect(pathTarget(`/orchestrations/${SCENARIO}`)?.after).toBe("");
	});

	it("运行的路径：ID 链到运行监控", () => {
		expect(pathTarget(`/runs/${RUN}/cancel`)).toMatchObject({ kind: "run", id: RUN });
	});

	it("别的路径、ID 不是 UUID 的、UUID 后面还连着字的：不链", () => {
		expect(pathTarget("/projects/default/orchestrations")).toBeNull();
		expect(pathTarget("/orchestrations/巡检/versions")).toBeNull();
		expect(pathTarget(`/orchestrations/${SCENARIO}x/versions`)).toBeNull();
		expect(pathTarget(`/x/orchestrations/${SCENARIO}`)).toBeNull();
	});
});

describe("卡片的顺序", () => {
	it("待批准的在前，其余新的在前", () => {
		const list = [
			view({ id: "a", status: "succeeded", created_at: "2026-01-01T00:00:09.000Z" }),
			view({ id: "b", status: "pending", created_at: "2026-01-01T00:00:01.000Z" }),
			view({ id: "c", status: "rejected", created_at: "2026-01-01T00:00:05.000Z" }),
			view({ id: "d", status: "pending", created_at: "2026-01-01T00:00:07.000Z" }),
		];
		expect(orderOperations(list).map((op) => op.id)).toEqual(["d", "b", "a", "c"]);
	});
});

const operationEvent = (
	seq: number,
	status: PendingOperationStatus,
	over: Partial<Extract<SessionEvent, { type: "operation" }>> = {},
): SessionEvent => ({
	type: "operation",
	seq,
	at: `2026-01-01T00:00:0${seq}.000Z`,
	turn: 1,
	operation_id: OP,
	kind: "scenario",
	status,
	method: "POST",
	path: `/orchestrations/${SCENARIO}/versions`,
	result_status: null,
	outcome: null,
	...over,
});

describe("时间线上的 `operation` 事件", () => {
	it("新建、执行的结果、拒绝、失效、作废各一行平台记录；「正在执行」不单独一行", () => {
		const events = [
			operationEvent(1, "pending"),
			operationEvent(2, "executing"),
			operationEvent(3, "succeeded", { result_status: 201 }),
			operationEvent(4, "void", { outcome: "发起人已经被停用，操作作废" }),
		];
		const state = events.reduce(applyEvent, emptyTimeline("idle"));
		expect(state.items.map((item) => item.kind === "operation" && item.status)).toEqual([
			"pending",
			"succeeded",
			"void",
		]);
		expect(state.items[2]).toMatchObject({
			kind: "operation",
			operationKind: "scenario",
			outcome: "发起人已经被停用，操作作废",
		});
		// 「正在执行」不画，但序号照常往前走（同一条再来不重复处理）。
		expect(state.lastSeq).toBe(4);
	});

	it("同一个序号来两次不重复", () => {
		const once = applyEvent(emptyTimeline("idle"), operationEvent(1, "pending"));
		expect(applyEvent(once, operationEvent(1, "pending")).items).toHaveLength(1);
	});
});

describe("右栏重新读清单的信号", () => {
	const detail = {
		id: SESSION_ID,
		status: "idle",
		events: [operationEvent(1, "pending")],
		has_more: false,
		queue_position: null,
		waiting_for: null,
	} as unknown as SessionDetailResponse;

	it("打开页面时读到的历史不算（卡片自己读一次）；事件流推来的 `operation` 事件算，序号只往前走", () => {
		let state = initialSession(detail);
		expect(state.operationsSeq).toBe(0);
		state = reduceSession(state, { type: "event", event: operationEvent(3, "succeeded") });
		expect(state.operationsSeq).toBe(3);
		// 补发里重叠的旧事件不让信号倒回去。
		state = reduceSession(state, { type: "event", event: operationEvent(1, "pending") });
		expect(state.operationsSeq).toBe(3);
	});

	it("别的事件、往前翻页读到的不动它", () => {
		let state = initialSession(detail);
		state = reduceSession(state, {
			type: "event",
			event: { type: "turn_started", seq: 2, at: "2026-01-01T00:00:02.000Z", turn: 1 },
		});
		state = reduceSession(state, { type: "older", events: [], hasMore: false });
		expect(state.operationsSeq).toBe(0);
	});
});

describe("会话列表和侧边栏的待批准数（#1085）", () => {
	const op = (
		session_id: string,
		kind: "scenario" | "publish",
		status: "pending" | "succeeded" | "rejected" = "pending",
	) => ({ session_id, kind, status });
	it("按会话数待批准的，处理过的不算", () => {
		const counts = pendingBySession([
			op("a", "scenario"),
			op("a", "publish"),
			op("b", "scenario", "succeeded"),
		]);
		expect([...counts]).toEqual([["a", 2]]);
	});
	it("侧边栏只数当前用户能处理的；不知道他的范围时是 0", () => {
		const ops = [op("a", "scenario"), op("a", "publish"), op("b", "scenario", "rejected")];
		expect(approvableCount(ops, { known: true, scopes: ["read", "edit"] })).toBe(1);
		expect(approvableCount(ops, { known: true, scopes: ["read", "edit", "publish"] })).toBe(2);
		expect(approvableCount(ops, { known: true, scopes: ["read"] })).toBe(0);
		expect(approvableCount(ops, { known: false, why: "loading" })).toBe(0);
	});
});
