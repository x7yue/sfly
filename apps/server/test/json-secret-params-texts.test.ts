// json secret 参数在节点打印出来的文本里的打码（#479，docs/SEMANTICS.md §2.1 规则 1、4）：
// 节点（Python）数字的写法和控制面不一样（小数、超出 64 位的整数）时、节点原样打印任务文件里的文本、
// 很长的值（40 KB 的字符串和对象、6000 个汉字）都整段和叶子一起盖住。
// 读取侧在 json-secret-params.test.ts；动作和预检在 json-secret-params-actions.test.ts（#1026）。
import { describe, expect, it, vi } from "vitest";
import { eventually } from "./support/eventually.js";
import {
	chainScenario,
	logTexts,
	MASK,
	parsedRun,
	withPlane,
} from "./support/json-secret-params-harness.js";
import {
	BEYOND_I64,
	pythonJson,
	pythonNumberText,
	pythonRepr,
	serdeNumberText,
	taskFileJson,
} from "./support/secret-forms.js";

describe("值是对象或数组的 json 类型 secret 参数", () => {
	it("数字的写法：节点（Python）打印的数字和控制面写的不一样时（小数、超出 64 位的整数），整段和叶子都盖住", async () => {
		await withPlane(async ({ api, agent }) => {
			const id = await api.orchestrationWith(
				chainScenario(
					[
						{ name: "cfg", type: "json", secret: true },
						{ name: "big", type: "json", secret: true },
						{ name: "rate", type: "number", secret: true },
					],
					["a", "b"],
				),
			);
			const small = { pin: "12", rate: 0.00001, region: "a" };
			const large = { id: BEYOND_I64, pin: "12" };
			const runId = await api.triggerOk(id, { cfg: small, big: large, rate: 0.00001 });
			const a = await agent.nextAssign();
			const cfg = a.inputs.cfg as typeof small;
			const big = a.inputs.big as typeof large;
			// 节点（Python）打印它收到的对象：json.dumps 默认、紧凑、ensure_ascii=False；数字是 Python 的写法。
			const lines = [
				`cfg=${pythonJson(cfg)}`,
				`cfg=${pythonJson(cfg, false)}`,
				`big=${pythonJson(big)}`,
				`big=${pythonJson(big, false)}`,
				`rate=${pythonNumberText(a.inputs.rate as number)} id=${pythonNumberText(big.id)}`,
				`cfg=${pythonRepr(cfg)} big=${pythonRepr(big)}`,
			];
			expect(lines[0]).toBe('cfg={"pin": "12", "rate": 1e-05, "region": "a"}');
			expect(lines[2]).toBe('big={"id": 9.876543210987654e+19, "pin": "12"}');
			agent.logs(
				a,
				lines.map((text, i) => [i + 1, text]),
			);
			await agent.succeed(a, { cfg, big, rate: a.inputs.rate });
			const b = await agent.nextAssign();
			await agent.fail(b, lines.join("; "));
			const masked = [
				`cfg=${MASK}`,
				`cfg=${MASK}`,
				`big=${MASK}`,
				`big=${MASK}`,
				`rate=${MASK} id=${MASK}`,
				// repr：单引号，整段对不上；不少于 4 个字符的叶子（数字）按值打码，短的叶子留着
				`cfg={'pin': '12', 'rate': ${MASK}, 'region': 'a'} big={'id': ${MASK}, 'pin': '12'}`,
			];
			expect(await logTexts(api, a.taskId, lines.length)).toEqual(masked);
			await eventually(async () => expect((await api.run(runId)).status).toBe("failed"));
			const run = await parsedRun(api, runId);
			expect(run.params).toEqual({ cfg: MASK, big: MASK, rate: MASK });
			// 同上：运行视图里到处是随机 uuid，`{36}` 位的十六进制片段会撞上 "1e-05"，先摘掉标识再查值
			const text = JSON.stringify(run).replace(/[0-9a-f-]{36}/gi, "<id>");
			for (const leak of ["1e-05", "9.876543210987654e+19", "98765432109876540000", "0.00001"])
				expect(text, `运行视图里不能出现 ${leak}`).not.toContain(leak);
			expect(run.chains[0]?.nodes[1]?.outputs).toEqual({ cfg: MASK, big: MASK, rate: MASK });
			// 失败信息里同样的写法：和日志里同一个口径
			expect(run.chains[0]?.nodes[2]?.error?.message).toBe(masked.join("; "));
		});
	}, 60_000);

	it("节点原样打印任务文件（task.json）里的文本：小数在 serde 的写法下、两类数字混在一个对象里，整段和叶子都盖住，顶层数字不论多短都盖住", async () => {
		await withPlane(async ({ api, agent }) => {
			const id = await api.orchestrationWith(
				chainScenario(
					[
						{ name: "tiny", type: "json", secret: true },
						{ name: "mixed", type: "json", secret: true },
						{ name: "list", type: "json", secret: true },
						{ name: "rate", type: "number", secret: true },
					],
					["a", "b"],
				),
			);
			const tiny = { pin: "12", rate: 0.000001, region: "a" };
			const mixed = { id: BEYOND_I64, pin: "12", rate: 0.000025 };
			const list = ["ab", 0.000025, 7, BEYOND_I64, "x"];
			const runId = await api.triggerOk(id, { tiny, mixed, list, rate: 0.000001 });
			const a = await agent.nextAssign();
			// 节点读 SFLY_TASK 指向的 task.json 再打印它的文本：Agent 把输入解析再写出，数字是 serde 的写法。
			const taskFile = taskFileJson({ inputs: a.inputs });
			expect(taskFile).toContain('"rate":1e-6');
			expect(taskFile).toContain('"id":9.876543210987654e+19');
			expect(taskFile).toContain('["ab",0.000025,7,9.876543210987654e+19,"x"]');
			const lines = [
				taskFile,
				`tiny=${taskFileJson(a.inputs.tiny)}`,
				`mixed=${taskFileJson(a.inputs.mixed)}`,
				`list=${taskFileJson(a.inputs.list)}`,
				`rate=${serdeNumberText(a.inputs.rate as number)}`,
			];
			agent.logs(
				a,
				lines.map((text, i) => [i + 1, text]),
			);
			await agent.succeed(a, { file: taskFile, tiny: a.inputs.tiny });
			const b = await agent.nextAssign();
			await agent.fail(b, lines.join("; "));
			const texts = await logTexts(api, a.taskId, lines.length);
			expect(texts[1]).toBe(`tiny=${MASK}`);
			expect(texts[2]).toBe(`mixed=${MASK}`);
			expect(texts[3]).toBe(`list=${MASK}`);
			expect(texts[4]).toBe(`rate=${MASK}`);
			// 整个任务文件：里面每个 secret 值都盖住，没有留下任何一个值或短叶子的明文
			const whole = texts[0] ?? "";
			for (const leak of [
				"1e-6",
				"0.000025",
				"9.876543210987654e+19",
				'"ab"',
				'"x"',
				'"12"',
				'"a"',
			]) {
				expect(whole, `任务文件的文本里不能留下 ${leak}`).not.toContain(leak);
			}
			await eventually(async () => expect((await api.run(runId)).status).toBe("failed"));
			const run = await parsedRun(api, runId);
			// 运行视图里到处是随机 uuid，`{36}` 位的十六进制片段会撞上 "1e-6"（实测 …ac1e-6…），先摘掉标识再查值
			const text = JSON.stringify(run).replace(/[0-9a-f-]{36}/gi, "<id>");
			for (const leak of ["1e-6", "9.876543210987654e+19", "0.000025", "0.000001"])
				expect(text, `运行视图里不能出现 ${leak}`).not.toContain(leak);
			expect(run.params).toEqual({ tiny: MASK, mixed: MASK, list: MASK, rate: MASK });
		});
	}, 60_000);

	it("很长的 secret 值（40 KB 的字符串、40 KB 的对象、6000 个汉字）：触发成功，日志存下且已打码，运行视图读得出，控制面的错误输出里没有值", async () => {
		const cases: Array<{ name: string; type: "string" | "json"; value: unknown; text: string }> = [
			{
				name: "40 KB 的字符串",
				type: "string",
				value: `${"abcdefghij".repeat(4096)}-end`,
				text: "",
			},
			{
				name: "40 KB 的对象",
				type: "json",
				value: { blob: "k".repeat(40_000), note: "short-note-value" },
				text: "",
			},
			{ name: "6000 个汉字", type: "string", value: "口令".repeat(3000), text: "" },
		];
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			for (const { name, type, value } of cases) {
				await withPlane(
					async ({ api, agent }) => {
						const id = await api.orchestrationWith(
							chainScenario([{ name: "big", type, secret: true }], ["a", "b"]),
						);
						const runId = await api.triggerOk(id, { big: value });
						const a = await agent.nextAssign();
						expect(a.inputs.big, name).toEqual(value);
						const printed = typeof value === "string" ? value : JSON.stringify(value);
						agent.logs(a, [
							[1, `got ${printed} done`],
							[2, "an ordinary line"],
						]);
						await agent.succeed(a, { echoed: value, text: `x ${printed} y` });
						const b = await agent.nextAssign();
						await agent.fail(b, `bad ${printed}`, undefined, undefined, "load 第 3 行");

						// 日志存下了两行（不能因为打码出错丢日志），第一行已打码。
						expect(await logTexts(api, a.taskId, 2), name).toEqual([
							`got ${MASK} done`,
							"an ordinary line",
						]);
						await eventually(async () => expect((await api.run(runId)).status).toBe("failed"));
						// 运行视图读得出（200，契约解析通过），里面没有值。
						const run = await parsedRun(api, runId);
						const text = JSON.stringify(run);
						expect(run.params, name).toEqual({ big: MASK });
						const probe = typeof value === "string" ? value.slice(0, 200) : "kkkkkkkkkkkkkkkkkkkk";
						expect(text, name).not.toContain(probe);
						// 输出在写入时就打了码（#505），存着的很小：运行视图直接给出，/tasks/:id/io 读到的是同一份。
						const node = run.chains[0]?.nodes[1];
						expect(node?.outputs, name).toEqual({ echoed: MASK, text: `x ${MASK} y` });
						const io = await api.get(`/tasks/${a.taskId}/io`);
						expect(io.status, name).toBe(200);
						const full = (await io.json()) as { outputs: unknown };
						expect(full.outputs, name).toEqual({ echoed: MASK, text: `x ${MASK} y` });
						expect(JSON.stringify(full), name).not.toContain(probe);
						expect(run.chains[0]?.nodes[2]?.error?.message, name).toBe(`bad ${MASK}`);
						// 其余出口：任务日志、运行日志、下载。
						for (const path of [
							`/tasks/${a.taskId}/logs`,
							`/tasks/${a.taskId}/logs/download`,
							`/runs/${runId}/logs`,
							`/runs/${runId}/logs/download`,
						]) {
							const res = await api.get(path);
							expect(res.status, `${name} ${path}`).toBe(200);
							expect(await res.text(), `${name} ${path}`).not.toContain(probe);
						}
					},
					{ logger: true },
				);
			}
			// 控制面自己的错误输出（agent session error 之类）里没有任何一个值，打码也没有出过错。
			const output = JSON.stringify(errors.mock.calls);
			expect(output).not.toContain("abcdefghij");
			expect(output).not.toContain("kkkkkkkkkk");
			expect(output).not.toContain("口令口令");
			expect(output).not.toContain("Invalid regular expression");
		} finally {
			errors.mockRestore();
		}
	}, 180_000);
});
