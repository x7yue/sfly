// 值是对象或数组的 json 类型 secret 参数（#479）：运行视图、列表、事件流、日志、仪表盘里都不出现原值里的叶子，
// 节点收到的输入仍是原值，打码不改变没有被打码的值的类型（docs/SEMANTICS.md §2.1 六条规则）。
// 动作和预检里的打码在 json-secret-params-actions.test.ts；节点打印的文本（数字写法、任务文件、很大的值）
// 在 json-secret-params-texts.test.ts（#1026）。
import { describe, expect, it } from "vitest";
import { ApiClient, type RunView } from "./support/api-client.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent } from "./support/fake-agent.js";
import {
	ARRAY,
	chainScenario,
	LEAKS,
	logTexts,
	MASK,
	NUMBER_LEAF,
	OPTS,
	type ParamDecl,
	parsedRun,
	scenario,
	withPlane,
} from "./support/json-secret-params-harness.js";
import { publishPackage } from "./support/package-archive.js";
import { pythonJson, pythonRepr, sortKeysDeep } from "./support/secret-forms.js";
import { SseClient } from "./support/sse-client.js";
import { startTestControlPlane } from "./support/test-control-plane.js";

describe("值是对象或数组的 json 类型 secret 参数", () => {
	it("运行视图、列表、事件流、日志、仪表盘里都没有原值里的叶子；节点收到的输入仍是原值", async () => {
		const cp = await startTestControlPlane();
		const agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		const streams: SseClient[] = [];
		try {
			const api = new ApiClient(cp);
			await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
			const id = await api.orchestrationWith(scenario());
			const runId = await api.triggerOk(id, { opts: OPTS, list: ARRAY });

			// 节点收到的是原值（打码只在读取和写日志的一侧）。
			const a = await agent.nextAssign();
			expect(a.inputs).toEqual({ opts: OPTS });
			const logStream = new Promise<SseClient>((resolve) => {
				void SseClient.open(cp, `/tasks/${a.taskId}/logs/events`).then(resolve);
			});
			streams.push(await logStream);

			// 日志、进度里出现整段 JSON、叶子（包括转义后的写法）。
			agent.logs(a, [
				// 节点收到的对象（键按字节序排好，和真实的 Agent 一样）原样写出来：整段换成一个掩码。
				[1, `opts=${JSON.stringify(a.inputs.opts)}`],
				[2, "leaf test-leaf-two and test-leaf-three"],
				[3, `array ${JSON.stringify(ARRAY)}`],
				[4, `escaped ${JSON.stringify("test-leaf-one")}`],
				// 键的顺序既不是节点收到的（排好序的），也不是参数里写的（整段对不上）：字符串叶子照样换掉，不少于 4 个字符的数字叶子也按值打码。
				[5, `reordered ${JSON.stringify({ port: OPTS.port, nested: OPTS.nested, key: OPTS.key })}`],
			]);
			agent.progress(a, 1, 2, "using test-leaf-one");
			await agent.succeed(a, {
				echoed: OPTS,
				again: ARRAY,
				text: "got test-leaf-three",
				port: NUMBER_LEAF,
			});

			await agent.succeed(await agent.nextAssign());
			const s1 = await agent.nextAssign();
			expect(s1.inputs).toEqual({ o: OPTS });
			await agent.fail(s1, "bad test-leaf-four near test-leaf-two");

			// 日志是异步写入的：等五行都写好。
			await eventually(async () => {
				const page = await api.getJson<{ lines: unknown[] }>(`/tasks/${a.taskId}/logs`);
				expect(page.lines).toHaveLength(5);
			});
			await eventually(async () => expect((await api.run(runId)).status).toBe("failed"));

			// 运行视图：参数、子流程链实例的参数、输入、输出、错误。
			const run: RunView = await api.run(runId);
			expect(run.params).toEqual({ opts: MASK, list: MASK });
			expect(run.chains[0]?.params).toEqual({ opts: MASK, list: MASK });
			expect(run.chains[1]?.params).toEqual({ o: MASK });
			const [nodeA] = run.chains[0]?.nodes.slice(1) ?? [];
			expect(nodeA?.attempts[0]?.inputs).toEqual({ opts: MASK });
			expect(nodeA?.outputs).toEqual({
				echoed: MASK,
				again: MASK,
				text: `got ${MASK}`,
				port: MASK,
			});
			expect(nodeA?.attempts[0]?.progress?.message).toBe(`using ${MASK}`);
			const nodeS1 = run.chains[1]?.nodes.find((n) => n.node_id === "s1");
			expect(nodeS1?.attempts[0]?.inputs).toEqual({ o: MASK });
			expect(nodeS1?.error?.message).toBe(`bad ${MASK} near ${MASK}`);

			// 日志：整段 JSON 换成一个掩码，叶子换成掩码，转义写法也换。
			const lines = (
				await api.getJson<{ lines: Array<{ text: string }> }>(`/tasks/${a.taskId}/logs`)
			).lines;
			expect(lines.map((l) => l.text)).toEqual([
				`opts=${MASK}`,
				`leaf ${MASK} and ${MASK}`,
				`array ${MASK}`,
				`escaped "${MASK}"`,
				`reordered {"port":${MASK},"nested":{"deep":"${MASK}","list":["${MASK}"]},"key":"${MASK}"}`,
			]);

			// 每一个会返回这次运行内容的出口：响应的全部文本里没有任何叶子。
			const text = async (path: string) => (await cp.fetch(path)).text();
			const outputs: Array<[string, string]> = [
				["运行视图", await text(`/runs/${runId}`)],
				["运行列表", await text("/projects/default/runs")],
				["场景的运行", await text(`/orchestrations/${id}/runs`)],
				["运行的日志", await text(`/runs/${runId}/logs`)],
				["任务的日志", await text(`/tasks/${a.taskId}/logs`)],
				["任务日志的下载", await text(`/tasks/${a.taskId}/logs/download`)],
				["运行日志的下载", await text(`/runs/${runId}/logs/download`)],
				["仪表盘", await text("/projects/default/dashboard")],
				["关注项", await text(`/runs/${runId}/focus?points=0`)],
				["Agent 列表", await text("/projects/default/agents")],
				["场景预检", await text(`/orchestrations/${id}/preflight`)],
			];
			for (const [what, body] of outputs) {
				for (const leaf of LEAKS) expect(body, `${what}：不能出现 ${leaf}`).not.toContain(leaf);
			}

			// 事件流：运行视图的第一条、任务日志的实时推送。
			const events = await SseClient.open(cp, `/runs/${runId}/events`);
			streams.push(events);
			const first = JSON.stringify((await events.next("run")).data);
			for (const leaf of LEAKS) expect(first, `运行的事件流：不能出现 ${leaf}`).not.toContain(leaf);
			expect(first).toContain(MASK);
			const live = JSON.stringify(streams[0]?.received);
			for (const leaf of LEAKS)
				expect(live, `任务日志的事件流：不能出现 ${leaf}`).not.toContain(leaf);

			// 日志文件里也不保存明文。
			const { readdir, readFile } = await import("node:fs/promises");
			const { join } = await import("node:path");
			const entries = await readdir(join(cp.dataDir, "logs"), {
				recursive: true,
				withFileTypes: true,
			});
			const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
			const stored = (await Promise.all(files.map((f) => readFile(f, "utf8")))).join("\n");
			for (const leaf of LEAKS) expect(stored, `日志文件：不能出现 ${leaf}`).not.toContain(leaf);
		} finally {
			for (const s of streams) s.close();
			await agent.disconnect();
			await cp.close();
		}
	}, 60_000);

	it("字符串、数字、布尔类型的 secret 参数：按值打码，不论多短；字符串另外认 JSON 转义和 \\uXXXX 的写法，数字、布尔和以前一样", async () => {
		await withPlane(async ({ api, agent }) => {
			const id = await api.orchestrationWith(
				chainScenario([
					{ name: "token", type: "string", secret: true },
					{ name: "short", type: "string", secret: true },
					{ name: "quoted", type: "string", secret: true },
					{ name: "zh", type: "string", secret: true },
					{ name: "pin", type: "number", secret: true },
					{ name: "flag", type: "boolean", secret: true },
					{ name: "user", type: "string" },
				]),
			);
			const values = {
				token: "test-secret-value",
				short: "ab",
				quoted: 'test-"quoted"-value',
				zh: "口令一二三",
				pin: 4242,
				flag: true,
				user: "alice",
			};
			const runId = await api.triggerOk(id, values);
			const a = await agent.nextAssign();
			expect(a.inputs).toMatchObject(values);
			const written = { q: values.quoted, zh: values.zh };
			const lines = [
				"token=test-secret-value short=ab",
				// JSON 里引号是转义的；非 ASCII 原样（JSON.stringify）
				`json ${JSON.stringify(written)}`,
				// Python 的 json.dumps 默认：非 ASCII 写成 \uXXXX
				`ascii ${pythonJson(written)}`,
				"user alice pin 4242 flag true",
			];
			agent.logs(
				a,
				lines.map((text, i) => [i + 1, text]),
			);
			await agent.succeed(a, {
				text: "got test-secret-value pin 4242",
				list: ["test-secret-value", 4242],
				short: "x ab y",
				flag: true,
				other: false,
			});
			expect(await logTexts(api, a.taskId, lines.length)).toEqual([
				`token=${MASK} short=${MASK}`,
				`json {"q":"${MASK}","zh":"${MASK}"}`,
				`ascii {"q": "${MASK}", "zh": "${MASK}"}`,
				`user alice pin ${MASK} flag ${MASK}`,
			]);
			await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
			const run = await parsedRun(api, runId);
			expect(run.params).toEqual({
				token: MASK,
				short: MASK,
				quoted: MASK,
				zh: MASK,
				pin: MASK,
				flag: MASK,
				user: "alice",
			});
			// 数字、布尔和以前一样：整个等于 secret 值时换成掩码，不相等的布尔不动。
			expect(run.chains[0]?.nodes[1]?.outputs).toEqual({
				text: `got ${MASK} pin ${MASK}`,
				list: [MASK, MASK],
				short: `x ${MASK} y`,
				flag: MASK,
				other: false,
			});
		});
	}, 60_000);

	const CONFIG = {
		env: "prod",
		region: "a",
		user: "admin",
		enabled: "1",
		zh: "好",
		opts: { on: true, k: "x" },
	};

	it("规则 3：短叶子不单独打码，整个对象被原样写出时整段盖住（评审用的那份配置，日志读出来仍然读得懂）", async () => {
		await withPlane(async ({ api, agent }) => {
			const id = await api.orchestrationWith(
				chainScenario([{ name: "cfg", type: "json", secret: true }]),
			);
			const runId = await api.triggerOk(id, { cfg: CONFIG });
			const a = await agent.nextAssign();
			// 节点收到的对象键是排好序的（和真实的 Agent 一样，agent/src/executor.rs 的 serde_json 对象是 BTreeMap）：它原样写出来的就是这个顺序。
			const received = a.inputs.cfg as typeof CONFIG;
			expect(received).toEqual(CONFIG);
			const lines = [
				"loading env=prod region=a user=admin enabled=1",
				// json.dumps(cfg)（默认）、ensure_ascii=False、紧凑的 separators、sort_keys=True：整段都要盖住，
				// 里面短的叶子（`1`、`a`、`好`、`x`）一个都不能留下明文。
				`cfg=${pythonJson(received)}`,
				`cfg=${pythonJson(received, false)}`,
				`cfg=${JSON.stringify(received)}`,
				`cfg=${pythonJson(sortKeysDeep(CONFIG), false)}`,
				`cfg=${pythonRepr(received)}`,
				"region is a and enabled is 1; took 1 s, 1 retry",
			];
			agent.logs(
				a,
				lines.map((text, i) => [i + 1, text]),
			);
			await agent.succeed(a, {
				region: "a",
				count: 1,
				on: true,
				cfg: received,
				text: "env prod",
			});
			expect(await logTexts(api, a.taskId, lines.length)).toEqual([
				`loading env=${MASK} region=a user=${MASK} enabled=1`,
				`cfg=${MASK}`,
				`cfg=${MASK}`,
				`cfg=${MASK}`,
				`cfg=${MASK}`,
				// print(dict)：整段对不上，不少于 4 个字符的叶子各自打码，短的原样。
				`cfg=${pythonRepr(received).replace("prod", MASK).replace("admin", MASK)}`,
				"region is a and enabled is 1; took 1 s, 1 retry",
			]);
			await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
			const run = await parsedRun(api, runId);
			expect(run.params).toEqual({ cfg: MASK });
			expect(run.chains[0]?.nodes[1]?.outputs).toEqual({
				region: "a",
				count: 1,
				on: true,
				cfg: MASK,
				text: `env ${MASK}`,
			});
		});
	}, 60_000);

	it("规则 3：对象里不少于 4 个字符的数字叶子按值打码（节点常见的写法下都是），更短的数字不单独打码", async () => {
		await withPlane(async ({ api, agent }) => {
			const id = await api.orchestrationWith(
				chainScenario([{ name: "nums", type: "json", secret: true }]),
			);
			const runId = await api.triggerOk(id, {
				nums: { pin: NUMBER_LEAF, port: 80, host: "db.internal", ratio: 1.5 },
			});
			const a = await agent.nextAssign();
			const received = a.inputs.nums as Record<string, unknown>;
			// 键倒过来：既不是节点收到的顺序（排好序的），也不是参数里写的顺序，整段对不上。
			const reversedKeys = Object.fromEntries(Object.entries(received).reverse());
			const indented = JSON.stringify(received, null, 2).split("\n");
			const lines = [
				`pin=${NUMBER_LEAF} port=80 ratio=1.5`,
				// json.dumps 默认（", "、": " 分隔）：整段盖住
				`nums=${pythonJson(received)}`,
				// 键的顺序变了，整段对不上，叶子各自打码（短的叶子留着）
				`nums=${pythonRepr(reversedKeys)}`,
				`nums=${JSON.stringify(reversedKeys)}`,
				// sort_keys=True：就是节点收到的顺序，整段盖住
				`nums=${pythonJson(sortKeysDeep(received), false)}`,
				// indent=2：一行一个叶子
				...indented,
			];
			agent.logs(
				a,
				lines.map((text, i) => [i + 1, text]),
			);
			await agent.succeed(a, {
				pin: NUMBER_LEAF,
				port: 80,
				ratio: 1.5,
				host: "db.internal",
				summary: pythonJson(received),
			});
			const leafwise = (text: string) =>
				text.replaceAll(String(NUMBER_LEAF), MASK).replaceAll("db.internal", MASK);
			expect(await logTexts(api, a.taskId, lines.length)).toEqual([
				`pin=${MASK} port=80 ratio=1.5`,
				`nums=${MASK}`,
				leafwise(`nums=${pythonRepr(reversedKeys)}`),
				leafwise(`nums=${JSON.stringify(reversedKeys)}`),
				`nums=${MASK}`,
				...indented.map(leafwise),
			]);
			await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
			const run = await parsedRun(api, runId);
			expect(run.chains[0]?.nodes[1]?.outputs).toEqual({
				pin: MASK,
				port: 80,
				ratio: 1.5,
				host: MASK,
				summary: MASK,
			});
		});
	}, 60_000);

	it("规则 3：没有内容的容器不打码；节点整个输出就是收到的 secret 对象时输出仍是对象；运行在每个状态下的响应都符合契约", async () => {
		await withPlane(async ({ api, agent }) => {
			const params: ParamDecl[] = [
				{ name: "opts", type: "json", secret: true },
				{ name: "token", type: "string", secret: true },
				...["e1", "e2", "e3", "e4", "e5"].map((name) => ({
					name,
					type: "json" as const,
					secret: true,
				})),
			];
			const id = await api.orchestrationWith(chainScenario(params, ["a", "b", "c", "d"]));
			// 没有任何可打码内容的值：`{}`、`[]`、`[[]]`、只有空串、只有空值。
			const empties = { e1: {}, e2: [], e3: [[]], e4: { k: "" }, e5: { n: null } };
			const triggerParams = { opts: OPTS, token: "test-secret-value", ...empties };
			const everyoneMasked = {
				opts: MASK,
				token: MASK,
				e1: MASK,
				e2: MASK,
				e3: MASK,
				e4: MASK,
				e5: MASK,
			};
			/** 运行视图：按契约解析，里面没有任何叶子，参数是掩码（secret 参数本身读出来是掩码）。 */
			const check = async (runId: string, status: string) => {
				const run = await parsedRun(api, runId);
				expect(run.status).toBe(status);
				expect(run.params).toEqual(everyoneMasked);
				const text = JSON.stringify(run);
				for (const leak of LEAKS) expect(text, `${status}：不能出现 ${leak}`).not.toContain(leak);
				return run;
			};

			// 运行 1：a 的整个输出就是收到的对象；b 的输出里有各种空容器；c 的整个输出是 `{}`；d 失败。
			const runId = await api.triggerOk(id, triggerParams);
			const a = await agent.nextAssign();
			expect(a.inputs).toMatchObject({ opts: OPTS, ...empties });
			await check(runId, "running");
			await agent.succeed(a, a.inputs.opts as Record<string, unknown>);
			const b = await agent.nextAssign();
			await agent.succeed(b, {
				...empties,
				empty: {},
				text: "got test-secret-value and {} and []",
			});
			const c = await agent.nextAssign();
			await agent.succeed(c, {});
			const d = await agent.nextAssign();
			// 整个对象按收到的样子（键按字节序排好）原样写出：整段换成一个掩码。
			await agent.fail(
				d,
				`bad test-leaf-one ${JSON.stringify(a.inputs.opts)} and {}`,
				undefined,
				undefined,
				"load_config 第 3 行 test-leaf-two",
			);
			await eventually(async () => expect((await api.run(runId)).status).toBe("failed"));
			const failed = await check(runId, "failed");
			const [, nodeA, nodeB, nodeC, nodeD] = failed.chains[0]?.nodes ?? [];
			// 整个输出等于 secret 对象：输出仍是对象（契约要求），里面的值逐个打码。
			expect(nodeA?.outputs).toEqual({
				key: MASK,
				nested: { deep: MASK, list: [MASK] },
				port: MASK,
			});
			// 空容器不打码：`{}`、`[]` 照常出现，只有真的 secret 值换成掩码。
			expect(nodeB?.outputs).toEqual({
				...empties,
				empty: {},
				text: `got ${MASK} and {} and []`,
			});
			expect(nodeC?.outputs).toEqual({});
			expect(nodeD?.error?.message).toBe(`bad ${MASK} ${MASK} and {}`);
			expect(nodeD?.error?.location).toBe(`load_config 第 3 行 ${MASK}`);

			// 运行 2：全部成功。
			const second = await api.triggerOk(id, triggerParams);
			for (const _ of ["a", "b", "c", "d"]) await agent.succeed(await agent.nextAssign(), {});
			await eventually(async () => expect((await api.run(second)).status).toBe("success"));
			await check(second, "success");

			// 运行 3：取消。
			const third = await api.triggerOk(id, triggerParams);
			const held = await agent.nextAssign();
			await api.cancelOk(third);
			await agent.nextCancel();
			await agent.cancelled(held);
			await eventually(async () => expect((await api.run(third)).status).toBe("cancelled"));
			await check(third, "cancelled");
		});
	}, 90_000);

	it("规则 4：多行的 secret 值（一段 PEM）：整段、每个不少于 4 个字符的行都打码，短的行不单独打码", async () => {
		await withPlane(async ({ api, agent }) => {
			const pem = "-----BEGIN TEST KEY-----\ntest-pem-line-one\nxy\n-----END TEST KEY-----";
			const id = await api.orchestrationWith(
				chainScenario([{ name: "pem", type: "string", secret: true }], ["a", "b"]),
			);
			const runId = await api.triggerOk(id, { pem });
			const a = await agent.nextAssign();
			expect(a.inputs.pem).toBe(pem);
			const lines = [
				"-----BEGIN TEST KEY-----",
				"test-pem-line-one",
				"xy",
				"-----END TEST KEY-----",
				"loaded key test-pem-line-one ok",
			];
			agent.logs(
				a,
				lines.map((text, i) => [i + 1, text]),
			);
			await agent.succeed(a, { text: pem, first: "test-pem-line-one", n: 2 });
			const b = await agent.nextAssign();
			await agent.fail(b, "bad test-pem-line-one xy");
			expect(await logTexts(api, a.taskId, lines.length)).toEqual([
				MASK,
				MASK,
				"xy",
				MASK,
				`loaded key ${MASK} ok`,
			]);
			await eventually(async () => expect((await api.run(runId)).status).toBe("failed"));
			const run = await parsedRun(api, runId);
			expect(run.params).toEqual({ pem: MASK });
			const [, nodeA, nodeB] = run.chains[0]?.nodes ?? [];
			expect(nodeA?.outputs).toEqual({ text: MASK, first: MASK, n: 2 });
			expect(nodeB?.error?.message).toBe(`bad ${MASK} xy`);
			expect(JSON.stringify(run)).not.toContain("test-pem-line-one");
		});
	}, 60_000);

	it("规则 6：打码不改变类型：字符串叶子不让写法相同的数字、布尔被换成掩码，映射本身也不会被整个换掉", async () => {
		await withPlane(async ({ api, agent }) => {
			const id = await api.orchestrationWith(
				chainScenario([{ name: "tags", type: "json", secret: true }]),
			);
			const runId = await api.triggerOk(id, {
				tags: { id: "1234", flag: "true", name: "test-leaf-one" },
			});
			const a = await agent.nextAssign();
			agent.logs(a, [[1, "id=1234 flag=true"]]);
			await agent.succeed(a, {
				n: 1234,
				b: true,
				f: false,
				s: "id 1234",
				list: [1234, "1234", true],
			});
			// 日志是文字：叶子 "1234"、"true" 写出来是什么就按什么打码。
			expect(await logTexts(api, a.taskId, 1)).toEqual([`id=${MASK} flag=${MASK}`]);
			await eventually(async () => expect((await api.run(runId)).status).toBe("success"));
			const run = await parsedRun(api, runId);
			expect(run.chains[0]?.nodes[1]?.outputs).toEqual({
				n: 1234,
				b: true,
				f: false,
				s: `id ${MASK}`,
				list: [1234, MASK, true],
			});
		});
	}, 60_000);
});
