import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	autoSelectedNode,
	formatQueueWait,
	formatRunElapsed,
	nodeStatusVisual,
	runMonitorPhase,
	runMonitorTopbar,
} from "./run-monitor";

const chain = (...statuses: string[]) => ({
	status: statuses.some((s) => s === "running") ? "running" : "queued",
	nodes: statuses.map((status) => ({ status })),
});

describe("runMonitorPhase", () => {
	it("失败是 02-B", () => {
		expect(runMonitorPhase({ status: "failed", chains: [chain("done", "failed")] })).toBe("failed");
	});
	it("运行中但所有节点都还在排队是 02-C", () => {
		expect(runMonitorPhase({ status: "running", chains: [chain("queued", "pending")] })).toBe(
			"queued",
		);
	});
	it("入口做完、其余节点在排队也是 02-C", () => {
		expect(runMonitorPhase({ status: "running", chains: [chain("done", "queued")] })).toBe(
			"queued",
		);
	});
	it("成功与已取消的运行各给自己的胶囊，不显示成运行中", () => {
		expect(runMonitorPhase({ status: "success", chains: [chain("done")] })).toBe("success");
		expect(runMonitorPhase({ status: "cancelled", chains: [chain("cancelled")] })).toBe(
			"cancelled",
		);
		expect(runMonitorTopbar("success").capsule).toEqual({ label: "成功", kind: "ok" });
		expect(runMonitorTopbar("cancelled").capsule).toEqual({ label: "已取消", kind: "skipped" });
	});
	it("有节点开始执行就是 02-A", () => {
		expect(runMonitorPhase({ status: "running", chains: [chain("running", "queued")] })).toBe(
			"running",
		);
	});
});

describe("runMonitorTopbar", () => {
	it("02-A 运行中：复制运行号 + 打开场景（主按钮）", () => {
		const bar = runMonitorTopbar("running");
		expect(bar.buttons.map((b) => b.label)).toEqual(["复制运行号", "打开场景"]);
		expect(bar.buttons.find((b) => b.id === "open-scene")?.primary).toBe(true);
		expect(bar.capsule).toEqual({ label: "运行中", kind: "running" });
	});
	it("02-B 失败：复制运行号 + 重新运行，没有主按钮", () => {
		const bar = runMonitorTopbar("failed");
		expect(bar.buttons.map((b) => b.label)).toEqual(["复制运行号", "重新运行"]);
		expect(bar.buttons.some((b) => b.primary)).toBe(false);
		expect(bar.capsule).toEqual({ label: "失败", kind: "danger" });
	});
	it("02-C 排队中：取消排队（danger）+ 打开场景（主按钮）", () => {
		const bar = runMonitorTopbar("queued");
		expect(bar.buttons.map((b) => b.label)).toEqual(["取消排队", "打开场景"]);
		expect(bar.buttons.find((b) => b.id === "cancel-queue")?.tone).toBe("danger");
		expect(bar.buttons.find((b) => b.id === "open-scene")?.primary).toBe(true);
		expect(bar.capsule).toEqual({ label: "排队中", kind: "queued" });
	});
});

describe("耗时与等待时长", () => {
	it("运行耗时按「分 秒」「时 分 秒」写", () => {
		expect(formatRunElapsed(0)).toBe("0 秒");
		expect(formatRunElapsed(12_000)).toBe("12 秒");
		expect(formatRunElapsed(134_000)).toBe("2 分 14 秒");
		expect(formatRunElapsed(3_723_000)).toBe("1 小时 2 分 3 秒");
		expect(formatRunElapsed(-5000)).toBe("0 秒");
	});
	it("排队等待写「已等待 N 秒」", () => {
		expect(formatQueueWait(12_000)).toBe("已等待 12 秒");
		expect(formatQueueWait(65_000)).toBe("已等待 1 分 5 秒");
	});
});

describe("nodeStatusVisual", () => {
	it("运行中节点是 running，只有它让连线流动", () => {
		expect(nodeStatusVisual("running")).toMatchObject({
			kind: "running",
			dot: "running",
			flowing: true,
		});
		for (const s of [
			"pending",
			"waiting",
			"done",
			"failed",
			"skipped",
			"cancelled",
			"stopped",
		] as const) {
			expect(nodeStatusVisual(s).flowing).toBe(false);
		}
	});
	it("状态映射：成功 ok、失败 danger、等待 warn、排队/跳过 queued/skipped", () => {
		expect(nodeStatusVisual("done")).toMatchObject({ kind: "ok", dot: "ok" });
		expect(nodeStatusVisual("failed")).toMatchObject({ kind: "danger", dot: "failed" });
		expect(nodeStatusVisual("waiting")).toMatchObject({ kind: "warn", dot: "queued" });
		expect(nodeStatusVisual("pending")).toMatchObject({ kind: "queued", dot: "queued" });
		expect(nodeStatusVisual("skipped")).toMatchObject({ kind: "skipped", dot: "skipped" });
		expect(nodeStatusVisual("cancelled")).toMatchObject({ kind: "skipped", dot: "skipped" });
		expect(nodeStatusVisual("stopped")).toMatchObject({ kind: "skipped", dot: "skipped" });
	});
});

describe("autoSelectedNode", () => {
	it("02-B 失败时自动选中第一个失败节点", () => {
		const run = {
			status: "failed",
			chains: [
				{ nodes: [{ node_id: "entry", status: "done" }] },
				{
					nodes: [
						{ node_id: "verify", status: "failed" },
						{ node_id: "cleanup", status: "done" },
					],
				},
			],
		};
		expect(autoSelectedNode(run)).toBe("verify");
	});
	it("运行中不自动选中；?node= 优先", () => {
		expect(
			autoSelectedNode({
				status: "running",
				chains: [{ nodes: [{ node_id: "a", status: "running" }] }],
			}),
		).toBeNull();
		expect(
			autoSelectedNode(
				{ status: "failed", chains: [{ nodes: [{ node_id: "verify", status: "failed" }] }] },
				"cleanup",
			),
		).toBe("cleanup");
	});
});

describe("运行中连线流动只在 motion-safe 下播放", () => {
	it("FlowEdge 的流动连线用 --sw-flow 宽度和 motion-safe 动画", () => {
		const source = readFileSync(
			new URL("../components/canvas/FlowEdge.tsx", import.meta.url),
			"utf8",
		);
		const lines = source.split("\n");
		const at = lines.findIndex((line) => /^\s*flowing &&/.test(line));
		expect(at).toBeGreaterThan(-1);
		const flowing = lines.slice(at, at + 3).join(" ");
		expect(flowing).toContain("--sw-flow");
		expect(flowing).toContain("motion-safe:[animation:edge-flow_var(--dur-flow)_linear_infinite]");
	});
});
