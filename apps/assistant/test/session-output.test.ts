import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Code } from "../src/extension/log.js";
import {
	assertNoLeak,
	assertWindowsDistinct,
	describeReport,
	leakReport,
	scanOutputs,
	WINDOW,
	windowsOf,
} from "./support/output-scan.js";

const V = "hv-synth-Jd5Lc81bF0gH3sQ7uE9";
const W = "sk-synth-Zq7Xk93mW2vN8pR4tY6";
const VALUES = [V, W];

/** 固定文案：占位文字、固定码、用户看到的固定原因、pi 自己的固定行。 */
const FIXED_TEXTS = [
	"内容未保存",
	"内容未保存：打码失败",
	...(
		[
			"turn-config-unreadable",
			"message-omitted",
			"no-model",
			"virtual-model",
			"config-unreadable",
			"failed",
			"mask-failed",
			"rebuild-failed",
			"tools-missing:read",
			"tools-missing:bash",
			"tools-missing:edit",
			"tools-missing:write",
		] satisfies readonly Code[]
	).map((code) => `[sfly-extension] ${code}`),
	"助手的工具扩展没有装全（缺：read、bash、edit、write），这个会话起不来",
	"助手的工具扩展没能加载，这个会话起不来",
	"pi 在启动时就退出了（退出码 1），这个会话起不来",
	"Warning: No project session found with id '52359a27-70dc-4f6d-9afc-70515b8351cc'; creating a new session with that id.",
	'Error: Failed to load extension "/srv/ext/e.mjs": Failed to load extension: x',
	'Hint: Start without extensions using "pi -ne".',
];

/** 每个起点的 `size` 字符片段里，`windows` 找不到的个数。 */
const missed = (windows: string[], size: number) => {
	let count = 0;
	for (let i = 0; i + size <= V.length; i++) {
		if (scanOutputs(`前缀 ${V.slice(i, i + size)} 后缀`, [V], windows).hits.length === 0) count++;
	}
	return count;
};

it("自检 W0", () => {
	expect(WINDOW).toBe(6);
	expect(missed(windowsOf([V]), 6)).toBe(0);
	expect(missed(windowsOf([V]), 5)).toBe(V.length - 4);
	expect(scanOutputs("没有任何东西", [V])).toEqual({ hits: [], full: [] });
	expect(scanOutputs(`...${V.slice(-8)}",,]}`, [V]).hits).toHaveLength(3);
	expect(scanOutputs(`x ${V} y`, [V]).full).toEqual([V]);
});

it("自检 W1", () => {
	expect(missed(windowsOf([V], 7), 6)).toBeGreaterThan(0);
});

it("自检 W2", () => {
	const sparse = windowsOf([V]).filter((_, i) => i % 2 === 0);
	expect(missed(sparse, 6)).toBeGreaterThan(0);
});

it("自检 D0", () => {
	assertWindowsDistinct(windowsOf(VALUES), FIXED_TEXTS);
});

it("自检 D1", () => {
	expect(() => assertWindowsDistinct(windowsOf([V]), [`前缀 ${V.slice(3, 12)} 后缀`])).toThrow(
		"D1",
	);
});

let root: string | undefined;
afterEach(() => {
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

/** 一个只有 `leakReport` 用到的几样的假工作台；`onShutdown` 在 `shutdown` 里执行。 */
function fakeHarness(onShutdown: (sessionDir: string) => void) {
	root = mkdtempSync(join(tmpdir(), "sfly-output-scan-"));
	const sessionDir = join(root, "sessions", "s1");
	mkdirSync(join(sessionDir, "sub"), { recursive: true });
	const logs: string[] = [];
	const h = {
		dataDir: root,
		logs,
		events: { of: () => [] as unknown[] },
		sessions: { shutdown: async () => onShutdown(sessionDir) },
	};
	return { h, sessionDir, logs };
}

it("自检 L0", async () => {
	const { h, sessionDir } = fakeHarness((dir) => {
		writeFileSync(join(dir, "sub", "late.txt"), `行 ${V.slice(-8)} 尾`);
		h.logs.push(`log ${W}`);
	});
	writeFileSync(join(sessionDir, "a.txt"), "没有任何东西");
	const report = await leakReport({ h, id: "s1", values: VALUES, rawErrors: ["boom"] });
	expect(report.clean).toBe(false);
	expect(report.targets.find((t) => t.name === "file:sub/late.txt")?.scan.hits).toHaveLength(3);
	expect(report.targets.find((t) => t.name === "log")?.scan.full).toEqual([W]);
	expect(report.targets.find((t) => t.name === "file:a.txt")?.scan.hits).toEqual([]);
	expect(() => assertNoLeak(report)).toThrow("O1");
	expect(describeReport(report)).toContain("file:sub/late.txt");
});

it("自检 L1", async () => {
	const { h, sessionDir } = fakeHarness(() => {});
	writeFileSync(join(sessionDir, "a.txt"), "没有任何东西");
	const report = await leakReport({
		h,
		id: "s1",
		values: VALUES,
		turnEnds: ['{"type":"turn_end"}'],
		bodies: ["{}"],
	});
	expect(report.clean).toBe(true);
	assertNoLeak(report);
});
