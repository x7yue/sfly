// 按消息类型分测控制面处理 Agent 消息的耗时（#1222）：先量出哪一类消息慢，再决定修哪一段。
// 负载与数值见 perf/message-types.ts；这一项只启动独立的数据库与打包后的控制面（假 Agent 代替真实 Agent）。
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { startBundledServer } from "../../test/support/bundled-server.js";
import { createTestDatabase } from "../../test/support/test-database.js";
import { definePerfItem, type PerfContext } from "../item.js";
import { messageTypes } from "../message-types.js";
import { allowAgents, PERF_ADMIN_ENV, PerfApi } from "../stack.js";

export default definePerfItem({
	id: "message-handling-by-type",
	title: "控制面处理各类 Agent 消息的耗时",
	scope: null,
	needsArtifacts: true,
	run: (ctx) => run(ctx),
});

async function run(ctx: PerfContext) {
	ctx.log("启动被测对象：数据库与打包后的控制面（假 Agent 代替真实 Agent）");
	const database = await createTestDatabase("sfly_perf");
	ctx.defer(() => database.drop());
	const server = await startBundledServer({
		dir: ctx.artifacts.bundleDir,
		databaseUrl: database.url,
		dataDir: await mkdtemp(join(ctx.tmpDir, "data-")),
		env: PERF_ADMIN_ENV,
	});
	ctx.defer(() => server.stop());
	const cookie = await allowAgents(ctx, server);
	return messageTypes(ctx, {
		api: new PerfApi(server.httpUrl, cookie),
		grpcUrl: server.grpcUrl,
		databaseUrl: database.url,
		serverPid: server.child.pid as number,
	});
}
