import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SecretMigrationView } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	HeldBy,
	MigrationProgress,
	MigrationStatusPill,
	migrationDone,
	migrationEmpty,
} from "./-system-view";

const base: SecretMigrationView = {
	migrated: 12,
	pending: 0,
	running: 1,
	held: 0,
	held_by: [],
	failed_runs: 0,
	failures: 0,
	last_failure: null,
};
const render = (type: never, props: unknown) =>
	renderToStaticMarkup(createElement(type, props as never));
const systemSource = readFileSync(fileURLToPath(new URL("./system.tsx", import.meta.url)), "utf8");

describe("系统信息页的迁移进度（#1413 13-D）", () => {
	it("全部处理完：状态句为「全部处理完了。」，胶囊是 ok「已完成」", () => {
		const data = { ...base, running: 0 };
		expect(migrationDone(data)).toBe(true);
		expect(render(MigrationProgress as never, { data })).toContain('data-migration-state="done"');
		const pill = render(MigrationStatusPill as never, { data });
		expect(pill).toContain('data-status="ok"');
		expect(pill).toContain("已完成");
	});

	it("还没处理完（有等着处理、在跑或在等 Agent）：状态句「还没处理完。」，胶囊是 running「进行中」", () => {
		expect(migrationDone(base)).toBe(false);
		const html = render(MigrationProgress as never, { data: base });
		expect(html).toContain('data-migration-state="running"');
		expect(html).toContain("还没处理完。");
		expect(html).not.toContain("全部处理完了。");
		const pill = render(MigrationStatusPill as never, { data: base });
		expect(pill).toContain('data-status="running"');
		expect(pill).toContain("进行中");
		expect(
			render(MigrationStatusPill as never, { data: { ...base, running: 0, held: 2 } }),
		).toContain("进行中");
	});

	it("五格统计：五张格子的标签都在，数字与说明来自接口；held/failed 大于 0 时数字用警告/危险色", () => {
		const calm = render(MigrationProgress as never, { data: base });
		for (const label of ["已是写入时打码", "等着处理", "还在跑", "在等 Agent 交还", "处理失败"]) {
			expect(calm).toContain(`>${label}</dt>`);
		}
		expect(calm.match(/<dt /g)).toHaveLength(5);
		expect(calm).toContain('class="m-0 font-mono text-hero tabular-nums text-foreground">12</dd>');
		expect(calm).toContain("升级之后的新运行和已经处理完的");
		// 0 的那几格写空态说明，而不是一串 0 没有下文
		expect(calm).toContain("没有等着处理的历史运行");
		expect(calm).toContain("没有在等 Agent 交还的运行");
		expect(calm).toContain("控制面这次启动以来没有处理失败的运行");
		// 没有等待、没有失败：数字不染色。
		expect(calm).not.toContain("text-warn");
		expect(calm).not.toContain("text-danger");

		const alerting = render(MigrationProgress as never, {
			data: { ...base, held: 3, failed_runs: 2, failures: 5 },
		});
		expect(alerting).toMatch(/font-mono text-hero tabular-nums text-warn">3<\/dd>/);
		expect(alerting).toMatch(/font-mono text-hero tabular-nums text-danger">2<\/dd>/);
		expect(alerting).toContain("合计 5 次");
	});

	it("五格全是 0：写明这个部署还没有需要打码的历史运行（空态说明），五格仍保留；非全 0 时不出现", () => {
		const empty: SecretMigrationView = {
			...base,
			migrated: 0,
			pending: 0,
			running: 0,
			held: 0,
			failed_runs: 0,
		};
		expect(migrationEmpty(empty)).toBe(true);
		const html = render(MigrationProgress as never, { data: empty });
		expect(html).toContain('data-migration-empty=""');
		expect(html).toContain("这个部署还没有需要改成写入时打码的历史运行");
		expect(html.match(/<dt /g)).toHaveLength(5);
		expect(html).toContain("没有升级之前写入的历史运行需要打码");
		expect(migrationEmpty(base)).toBe(false);
		const normal = render(MigrationProgress as never, { data: base });
		expect(normal).not.toContain('data-migration-empty=""');
	});

	it("在等哪些 Agent 交还：在线列用胶囊（在线 ok / 不在线 skipped），保留表格可访问名与各列", () => {
		const html = render(HeldBy as never, {
			agents: [
				{ project: "default", agent: "lab-01", runs: 2, online: false, last_seen_at: null },
				{
					project: "ops",
					agent: "lab-02",
					runs: 1,
					online: true,
					last_seen_at: "2026-11-20T08:00:00.000Z",
				},
			],
		});
		expect(html).toContain('aria-label="在等哪些 Agent 交还"');
		expect(html).toContain('data-status="skipped"');
		expect(html).toContain("不在线");
		expect(html).toContain('data-status="ok"');
		expect(html).toContain("在线");
		expect(html).toContain("没有记录");
		expect(html).toContain("最后连着：Agent 最近一次上报心跳的时间。");
	});

	it("页头没有主按钮；「立即刷新」是次按钮并调用 refetch；没有数据时不显示状态胶囊", () => {
		expect(systemSource).not.toContain('variant="primary"');
		expect(systemSource).toContain("立即刷新");
		expect(systemSource).toContain("progress.refetch()");
		expect(systemSource).toMatch(/actions=\{[\s\S]{0,200}立即刷新/);
		expect(systemSource).toContain("progress.data !== undefined &&");
		expect(systemSource).toContain("MigrationStatusPill");
		// 非平台管理员不挂进度查询。
		expect(systemSource).toMatch(/if \(admin\) return <AdminSystem \/>/);
		expect(systemSource).toMatch(
			/identity\.status === "unknown" \? null : \([\s\S]{0,300}没有权限/,
		);
	});
});
