import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queryRows } from "./support/assign-size-fixture.js";
import {
	connectPreparing,
	goodDocument,
	PARAMS,
	type Rig,
	startRig,
} from "./support/dispatch-fixture.js";
import { eventually } from "./support/eventually.js";
import type { FakeAgent } from "./support/fake-agent.js";

const INSTALL = `
create function reject_second_token() returns trigger language plpgsql as $$
begin
	if (select count(*) from api_tokens where task_id is not null) >= 1 then
		raise exception 'injected failure';
	end if;
	return new;
end $$;
create trigger reject_second_token before insert on api_tokens
	for each row execute function reject_second_token();`;
const REMOVE =
	"drop trigger reject_second_token on api_tokens; drop function reject_second_token();";

describe("派发中途数据库报错：整个事务回滚，库里不留令牌、输入、状态变化", () => {
	let rig: Rig;
	let agent: FakeAgent;
	const errors: string[] = [];

	beforeEach(async () => {
		errors.length = 0;
		rig = await startRig({ log: errors });
	});
	afterEach(async () => {
		await agent?.disconnect();
		await rig.close();
	});

	const sql = (text: string) => queryRows(rig.cp.database.url, text);
	const count = async (text: string) =>
		Number((await queryRows<{ n: string }>(rig.cp.database.url, text))[0]?.n);

	it("第二个任务入库令牌时报错：第一个任务的令牌和状态一起回滚，没有消息发给 Agent，也不登记后续事件", async () => {
		agent = await connectPreparing(rig, "agent-a", 4);
		const scenario = await rig.api.orchestrationWith(goodDocument("agent-a"), "good");
		const first = await rig.api.triggerOk(scenario, PARAMS);
		const second = await rig.api.triggerOk(scenario, PARAMS);
		await sql(INSTALL);

		await agent.ready();
		await eventually(async () =>
			expect(await count("select count(*)::text as n from tasks where status = 'queued'")).toBe(2),
		);
		await agent.expectNoAssign(500);

		expect(
			await count("select count(*)::text as n from api_tokens where task_id is not null"),
		).toBe(0);
		expect(
			await count(
				"select count(*)::text as n from tasks where node_id = 'sink' and inputs is not null",
			),
		).toBe(0);
		expect(
			await count(
				"select count(*)::text as n from tasks where node_id = 'sink' and status <> 'queued'",
			),
		).toBe(0);
		expect(rig.pending).toEqual([]);
		expect((await rig.api.node(first, "sink")).status).toBe("queued");
		expect((await rig.api.node(second, "sink")).status).toBe("queued");

		await sql(REMOVE);
		const third = await rig.api.triggerOk(scenario, PARAMS);
		const seen = [];
		for (let i = 0; i < 3; i++) seen.push(await agent.nextAssign({ timeoutMs: 10_000 }));
		expect(seen.map((t) => t.runId).sort()).toEqual([first, second, third].sort());
		expect(new Set(seen.map((t) => t.taskId)).size).toBe(3);
		await agent.expectNoAssign();
		expect(
			await count("select count(*)::text as n from api_tokens where task_id is not null"),
		).toBe(3);
	}, 60_000);
});
