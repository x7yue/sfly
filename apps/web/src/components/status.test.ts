import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NodeStatus, RunStatus } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RUN_STATUS_LABEL } from "#/lib/copy";
import {
	nodeStatusView,
	runStatusView,
	STATUS,
	STATUS_KINDS,
	STATUS_LABEL,
	STATUS_LABEL_KIND,
	StatusCapsule,
	StatusDot,
	type StatusKind,
	statusKindOf,
} from "./status";

const el = (type: typeof StatusCapsule | typeof StatusDot, props: Record<string, unknown>) =>
	renderToStaticMarkup(createElement(type as never, props as never));

describe("状态显示（各页面共用一张表）", () => {
	it("每个运行状态都有颜色与文字", () => {
		for (const status of RunStatus.options) {
			expect(runStatusView(status).label).toBe(RUN_STATUS_LABEL[status]);
		}
		expect(runStatusView("running")).toEqual({ kind: "running", label: "运行中" });
		expect(runStatusView("success").kind).toBe("ok");
		expect(runStatusView("failed").kind).toBe("danger");
		expect(runStatusView("cancelled").kind).toBe("skipped");
	});

	it("每个节点状态的样式与中文标签（M-03：九种节点状态收进六个状态 token）", () => {
		expect(Object.fromEntries(NodeStatus.options.map((s) => [s, nodeStatusView(s)]))).toEqual({
			pending: { kind: "queued", label: "待执行" },
			queued: { kind: "queued", label: "排队中" },
			dispatched: { kind: "running", label: "准备中" },
			running: { kind: "running", label: "执行中" },
			waiting: { kind: "warn", label: "等待中" },
			success: { kind: "ok", label: "成功" },
			failed: { kind: "danger", label: "失败" },
			skipped: { kind: "skipped", label: "已跳过" },
			cancelled: { kind: "skipped", label: "已取消" },
			stopped: { kind: "skipped", label: "已停止" },
		});
		// 不认识的状态按排队/等待的中性样式显示原文。
		expect(nodeStatusView("mystery")).toEqual({ kind: "queued", label: "mystery" });
	});

	it("已请求取消、还没结束的运行显示为取消中，不是运行中（故事 70）", () => {
		expect(runStatusView("running", { cancelling: true })).toEqual({
			kind: "skipped",
			label: "取消中",
		});
		expect(runStatusView("running", { cancelling: true, forced: true })).toEqual({
			kind: "skipped",
			label: "强制终止中",
		});
		// 已经结束的运行按结束状态显示。
		expect(runStatusView("cancelled", { cancelling: true }).label).toBe("已取消");
	});
});

describe("状态胶囊（SPEC 4.5 / 5.5，M-03）：6 token × 7 标签词表", () => {
	it("恰好 6 个状态 token：ok / warn / danger / running / queued / skipped", () => {
		expect([...STATUS_KINDS]).toEqual(["ok", "warn", "danger", "running", "queued", "skipped"]);
		expect(Object.keys(STATUS).sort()).toEqual([...STATUS_KINDS].sort());
	});

	it("7 个标签逐个映射到 6 个 token", () => {
		// 逐项单测：成功 / 失败 / 运行中 / 排队中 / 已跳过 / 已取消 / 重试
		expect(statusKindOf("成功")).toBe("ok");
		expect(statusKindOf("失败")).toBe("danger");
		expect(statusKindOf("运行中")).toBe("running");
		expect(statusKindOf("排队中")).toBe("queued");
		expect(statusKindOf("已跳过")).toBe("skipped");
		expect(statusKindOf("已取消")).toBe("skipped");
		expect(statusKindOf("重试")).toBe("warn");
		// 词表恰好 7 项，没有别的标签
		expect(Object.keys(STATUS_LABEL_KIND)).toEqual([
			"成功",
			"失败",
			"运行中",
			"排队中",
			"已跳过",
			"已取消",
			"重试",
		]);
		// 每个 token 都至少有一个标签
		for (const kind of STATUS_KINDS) {
			expect(Object.values(STATUS_LABEL_KIND), kind).toContain(kind);
		}
		// 不认识的文字不是标签
		expect(statusKindOf("暂无")).toBeUndefined();
		expect(statusKindOf("constructor")).toBeUndefined();
	});

	it("「已取消」显示 skipped 胶囊，「重试」显示 warn 胶囊", () => {
		const cancelled = el(StatusCapsule, { label: "已取消" });
		expect(cancelled).toContain('data-status="skipped"');
		expect(cancelled).toContain('data-slot="status-capsule"');
		expect(cancelled).toContain('aria-label="已取消"');
		expect(cancelled).toContain("bg-skipped-bg");

		const retry = el(StatusCapsule, { label: "重试" });
		expect(retry).toContain('data-status="warn"');
		expect(retry).toContain('aria-label="重试"');
		expect(retry).toContain("bg-warn-bg");
	});

	it("6 个 token 的胶囊底色与文字色都走状态 token，accent 不作为状态色", () => {
		for (const kind of STATUS_KINDS) {
			const html = el(StatusCapsule, { kind });
			expect(html, kind).toContain(`data-status="${kind}"`);
			expect(html, kind).toContain(`bg-${kind}-bg`);
			expect(html, kind).toContain(`text-${kind}`);
			expect(html, kind).toContain("rounded-full");
			expect(html, kind).toContain("h-6");
			// 文字是规范标签（aria-label 与可见文字一致）
			expect(html, kind).toContain(STATUS_LABEL[kind]);
			// accent 不是状态色：胶囊上不出现 accent 工具类
			expect(html, kind).not.toContain("accent");
		}
		// 状态表里的颜色也只有六个状态 token 或辅助文字色，不出现 accent
		for (const kind of STATUS_KINDS) {
			expect(STATUS[kind].tone, kind).toBe(`text-${kind}`);
			expect(["text-muted-foreground", `text-${kind}`], kind).toContain(STATUS[kind].text);
		}
	});

	it("只有 running 有动画（2s 呼吸 + 外环），其余静止", () => {
		expect(STATUS_KINDS.filter((k) => STATUS[k].pulse)).toEqual(["running"]);
		const running = el(StatusCapsule, { kind: "running" });
		expect(running).toContain('data-status-dot="running"');
		expect(running).toContain("pulse-ring");
		expect(running).toContain("shadow-run");
		for (const kind of STATUS_KINDS.filter((k) => k !== "running")) {
			const html = el(StatusCapsule, { kind });
			expect(html, kind).not.toContain("pulse-ring");
			expect(html, kind).not.toContain("data-status-dot");
		}
	});

	it("状态点 8px（默认）/ 6px（sm），带 aria-label 时可读", () => {
		const dot = el(StatusDot, { kind: "danger", label: "失败" });
		expect(dot).toContain('role="img"');
		expect(dot).toContain('aria-label="失败"');
		expect(dot).toContain('data-status-dot="danger"');
		expect(dot).toContain("size-2");
		const small = el(StatusDot, { kind: "running", size: "sm", pulse: true });
		expect(small).toContain("size-1.5");
		expect(small).toContain("pulse-ring");
		expect(small).toContain('aria-hidden="true"');
	});

	it("不合法的 kind 进不了令牌集合（类型约束）", () => {
		const kinds: StatusKind[] = [...STATUS_KINDS];
		expect(new Set(kinds).size).toBe(6);
	});

	// #1400：状态点终态静止，只有 running 有呼吸 + 外环扩散；reduced-motion 下全部静止。
	it("reduced-motion 下呼吸外环与流动虚线都静止", () => {
		const css = readFileSync(
			fileURLToPath(new URL("../styles/degrade.css", import.meta.url)),
			"utf8",
		);
		const block = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
		expect(block).toContain("animation-duration: 0.01ms !important");
		expect(block).toContain("animation-iteration-count: 1 !important");
		expect(block).toMatch(/\.pulse-ring::after\s*\{[^}]*animation:\s*none !important/);
		expect(block).toMatch(/\.edge-anim\s*\{[^}]*animation:\s*none !important/);
	});

	it("节点卡的状态区域对每种运行状态都写状态文字（aria-label 含状态文字）", () => {
		const src = readFileSync(
			fileURLToPath(new URL("./canvas/NodeCard.tsx", import.meta.url)),
			"utf8",
		);
		expect(src).toMatch(
			/\{decoration\?\.status &&\s*\(?\s*<span className="sr-only">\{decoration\.status\.label\}<\/span>/,
		);
		expect(src).not.toMatch(/running && decoration\?\.status && \(\s*<span className="sr-only">/);
	});
});
