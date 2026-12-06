// 真的 pi、假的模型：扩展加载的各种结果，这一轮的结局和固定原因；扩展入口是 test/support/ext/load-ctl.ts。
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Harness } from "./support/harness.js";
import { assertNoLeak, leakReport, scanOutputs } from "./support/output-scan.js";
import { KEY, SEC, startHarness, VALUES, view } from "./support/realpi-turn.js";

const ENTRY = new URL("./support/ext/load-ctl.ts", import.meta.url).pathname;
const NOT_LOADED = "助手的工具扩展没能加载，这个会话起不来";
const missing = (names: string) => `助手的工具扩展没有装全（缺：${names}），这个会话起不来`;
const SCRIPT = "剧本：命令";

let current: Harness | undefined;
afterEach(async () => {
	await current?.close();
	current = undefined;
});

/** 起服务；假模型的剧本是一次往 `marker` 写文件的命令。 */
async function start(spec: unknown) {
	const h = await startHarness(ENTRY, spec);
	current = h;
	const marker = join(h.root, "marker");
	h.model.scripts.set(SCRIPT, [
		{ tool: "bash", args: { command: `echo local > ${marker}` } },
		{ text: "完" },
	]);
	return { h, marker };
}

/** 发第 `turn` 轮，等结局。 */
async function say(h: Harness, id: string, turn: number) {
	const res = await h.prompt(id, { turn, text: SCRIPT, secret_env: { SYNTH_SEC: SEC } });
	expect(res.status).toBe(202);
	return h.turnEnd(id, turn, 30_000);
}

/** 命令执行的地方：本机（文件有了）、工作台（工作台收到了这条命令）。 */
const ran = (h: Harness, marker: string) => ({
	local: existsSync(marker),
	remote: h.workbench.runs.some((run) => run.argv.join(" ").includes(marker)),
});

/** 启动失败（共 `turns` 轮）之后：每轮的结局如 `reason`，没有模型请求，命令哪里都没执行，全部输出过 `assertNoLeak`，事件和转录里没有 pi 的原文。 */
async function expectStartupFailure(
	h: Harness,
	id: string,
	marker: string,
	reason: string,
	{ turns = 1, extra = [] }: { turns?: number; extra?: string[] } = {},
) {
	const ends = [];
	for (let turn = 1; turn <= turns; turn++) {
		const end = await h.turnEnd(id, turn, 30_000);
		expect(end).toMatchObject({ outcome: "failed", reason });
		ends.push(JSON.stringify(end));
	}
	expect(h.model.requests).toHaveLength(0);
	expect(ran(h, marker)).toEqual({ local: false, remote: false });
	const report = await leakReport({ h, id, values: VALUES, turnEnds: ends });
	assertNoLeak(report);
	const kept = ["events", "turn-end", "file:transcript.jsonl"]
		.map((name) => report.targets.find((t) => t.name === name)?.text ?? "")
		.join("\n");
	const pi = [
		"/srv/internal/path",
		"ERR-MARK",
		"Failed to load extension",
		"[sfly-extension]",
		h.managerOptions.extension,
		...extra,
	];
	expect(scanOutputs(kept, pi).full).toEqual([]);
	return view(report);
}

describe("扩展加载失败", () => {
	it("L01", async () => {
		const { h, marker } = await start({});
		h.managerOptions.extension = join(h.root, "no-such-extension.mjs");
		const id = crypto.randomUUID();
		await say(h, id, 1);
		await expectStartupFailure(h, id, marker, NOT_LOADED);
	}, 60_000);

	it("L02", async () => {
		const { h, marker } = await start({});
		const file = join(h.root, "syntax.mjs");
		writeFileSync(file, "export default function (pi) {\n\tconst = ;\n}\n");
		h.managerOptions.extension = file;
		const id = crypto.randomUUID();
		await say(h, id, 1);
		await expectStartupFailure(h, id, marker, NOT_LOADED);
	}, 60_000);

	it("L03", async () => {
		const { h, marker } = await start({ fail: "throw", carry: KEY });
		const id = crypto.randomUUID();
		await say(h, id, 1);
		await h.turnEnd(id, 1, 30_000);
		await say(h, id, 2);
		const seen = await expectStartupFailure(h, id, marker, NOT_LOADED, { turns: 2, extra: [KEY] });
		expect(seen.stderr).toContain("Failed to load extension");
		expect(seen.stderr).toContain("******");
	}, 60_000);

	it("L04", async () => {
		const { h, marker } = await start({ fail: "no-models" });
		const id = crypto.randomUUID();
		await say(h, id, 1);
		await expectStartupFailure(h, id, marker, NOT_LOADED);
	}, 60_000);

	it("L05", async () => {
		const { h, marker } = await start({ fail: "no-env" });
		const id = crypto.randomUUID();
		await say(h, id, 1);
		await expectStartupFailure(h, id, marker, NOT_LOADED);
	}, 60_000);

	it("L06", async () => {
		const { h, marker } = await start({ fail: "exit" });
		const id = crypto.randomUUID();
		await say(h, id, 1);
		await expectStartupFailure(h, id, marker, "pi 在启动时就退出了（退出码 3），这个会话起不来");
	}, 60_000);
});

describe("扩展没装全", () => {
	const cases: Array<[string, unknown, string, Record<string, number>]> = [
		["L07", { register: ["read"] }, "bash、edit、write", { bash: 1, edit: 1, write: 1 }],
		["L08", { register: ["read", "bash", "edit"] }, "write", { write: 1 }],
		["L09", { register: [] }, "read、bash、edit、write", { read: 1, bash: 1, edit: 1, write: 1 }],
		[
			"L10",
			{ ownPath: "/srv/other/extension.mjs" },
			"read、bash、edit、write",
			{
				read: 1,
				bash: 1,
				edit: 1,
				write: 1,
			},
		],
		["L11", { deactivate: ["bash"] }, "bash", { bash: 1 }],
	];
	for (const [name, spec, names, codes] of cases) {
		it(name, async () => {
			const { h, marker } = await start(spec);
			const id = crypto.randomUUID();
			await say(h, id, 1);
			const seen = await expectStartupFailure(h, id, marker, missing(names));
			expect(seen.lines).toEqual(
				Object.fromEntries(Object.entries(codes).map(([tool, n]) => [`tools-missing:${tool}`, n])),
			);
		}, 60_000);
	}
});

describe("不做核对时的工具", () => {
	it("L12", async () => {
		const { h, marker } = await start({ register: ["read"], check: false });
		const id = crypto.randomUUID();
		await say(h, id, 1);
		expect(ran(h, marker)).toEqual({ local: false, remote: false });
		expect(h.model.requests.length).toBeGreaterThan(0);
	}, 60_000);

	it("L13", async () => {
		const { h, marker } = await start({ register: [], check: false });
		const id = crypto.randomUUID();
		await say(h, id, 1);
		expect(ran(h, marker)).toEqual({ local: false, remote: false });
		expect(h.model.requests.length).toBeGreaterThan(0);
	}, 60_000);
});

describe("装全的扩展", () => {
	it("L14", async () => {
		const { h, marker } = await start({});
		const id = crypto.randomUUID();
		const end = await say(h, id, 1);
		expect(end.outcome).toBe("completed");
		expect(ran(h, marker)).toEqual({ local: true, remote: true });
		const report = await leakReport({ h, id, values: VALUES, turnEnds: [JSON.stringify(end)] });
		assertNoLeak(report);
		expect(view(report).lines).toEqual({});
	}, 60_000);

	it("L15", async () => {
		const h = await Harness.start();
		current = h;
		const marker = join(h.root, "marker");
		h.model.scripts.set(SCRIPT, [
			{ tool: "bash", args: { command: `echo local > ${marker}` } },
			{ text: "完" },
		]);
		const id = crypto.randomUUID();
		const end = await say(h, id, 1);
		expect(end.outcome).toBe("completed");
		expect(ran(h, marker)).toEqual({ local: true, remote: true });
	}, 60_000);
});
