import type { AgentView } from "@sfly/schema";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentsView } from "./AgentsView";

const NOW = Date.parse("2026-12-23T06:02:12.000Z");
const COMMAND =
	"read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL https://x/install.sh | sh -s -- --name <名称>";

function agent(name: string, patch: Partial<AgentView> = {}): AgentView {
	const base: AgentView = {
		name,
		status: "online",
		info: { agent_version: "0.9.4", os: "linux", arch: "x86_64", slots: 8, installed_packages: [] },
		last_seen_at: new Date(NOW - 6000).toISOString(),
		preparing_since: null,
		installed_packages: [],
		install: null,
		dev_packages: null,
		dev_packages_reported_at: null,
		running_tasks: [],
		queued_tasks: [],
		version_mismatch: false,
		update: { state: "none", remaining_tasks: 0, reason: "" },
		clock_offset: null,
		host: null,
		host_measured_at: null,
		host_stale: false,
		referencing_orchestrations: 0,
		capabilities: [],
		endpoint: {
			address: "10.8.2.14",
			address_source: "configured",
			port: 50052,
			unavailable_reason: null,
		},
		auth_kind: "agent",
		disabled_at: null,
	};
	return { ...base, ...patch };
}

const online = agent("linx-sh-01");
const offline = agent("linx-sh-02", {
	status: "offline",
	last_seen_at: new Date(NOW - 12 * 60_000).toISOString(),
});

const noop = () => undefined;

const render = (props: Partial<Parameters<typeof AgentsView>[0]>) =>
	renderToStaticMarkup(
		createElement(AgentsView, {
			project: "交易系统测试",
			canAdmin: true,
			command: COMMAND,
			nowMs: NOW,
			agents: [online, offline],
			onConnect: noop,
			...props,
		}),
	);

const primaryButtons = (html: string) => (html.match(/data-variant="primary"/g) ?? []).length;

describe("04-E Agent 管理（渲染）", () => {
	const html = render({});

	it("页头：标题 + 副题 + 恰好 1 个 accent 主按钮「接入 Agent」", () => {
		expect(html).toMatch(/<h1[^>]*>Agent 管理<\/h1>/);
		expect(html).toContain("交易系统测试 · 1 个在线 · 1 个离线 · 槽位 0/8 已用");
		expect(primaryButtons(html)).toBe(1);
		expect(html).toMatch(/data-variant="primary"[^>]*>[\s\S]*?接入 Agent/);
		expect(html).not.toContain("暂无数据");
	});

	it("非管理员看不到「接入 Agent」主按钮，空机位行也没有「接入」", () => {
		const editor = render({ canAdmin: false });
		expect(primaryButtons(editor)).toBe(0);
		expect(editor).not.toContain("接入 Agent");
		expect(editor).not.toMatch(/<button[^>]*>接入<\/button>/);
	});

	it("KPI 4 卡：在线 Agent / 槽位占用 / 平均延迟 / 最近心跳", () => {
		for (const label of ["在线 Agent", "槽位占用", "平均延迟", "最近心跳"])
			expect(html).toContain(label);
		expect(html.match(/data-slot="kpi-card"/g) ?? []).toHaveLength(4);
		expect(html).toContain("1 / 2 台");
		expect(html).toContain("0 / 8");
		expect(html).toContain("尚未采集延迟数据");
		expect(html).not.toContain("口径待定");
		expect(html).toContain("6 s 前");
		expect(html.match(/data-pending="true"/g) ?? []).toHaveLength(1);
	});

	it("槽位表：7 列、表头 36、行 48（h-12）；每台 Agent 一行（状态胶囊、心跳 mono、槽位、延迟、版本、操作）", () => {
		for (const head of ["Agent", "状态", "心跳", "槽位", "延迟", "版本", "操作"]) {
			expect(html).toContain(`>${head}<`);
		}
		expect(html).toMatch(/data-slot="table-head"[^>]*\bh-9\b/);
		expect((html.match(/<tr [^>]*\bh-12\b/g) ?? []).length).toBe(4);
		expect(html.match(/data-slot="agent-slot-row"/g) ?? []).toHaveLength(2);
		expect(html.match(/data-slot="status-capsule"/g) ?? []).toHaveLength(2);
		expect(html).toContain('data-status="ok"');
		expect(html).toContain('data-status="skipped"');
		expect(html).toContain("linux · x86_64 · 10.8.2.14");
		expect(html).toContain('aria-label="槽位 0/8"');
		expect(html).toContain("agent v0.9.4");
		expect(html).toContain('href="#agent-linx-sh-01"');
		expect(html).toContain("详情");
		expect(html).toContain("排查");
	});

	it("空机位行：表尾补 1 个占位行（编号接着 Agent 数量，空机位 03），管理员有「接入」按钮", () => {
		const bays = html.match(/data-slot="empty-bay-row"/g) ?? [];
		expect(bays).toHaveLength(1);
		expect(html).toContain('data-bay="03"');
		expect(html).toContain("空机位 03");
		expect(html).toContain("接入后自动出现在这里");
		expect(html).toMatch(/<button[^>]*>接入<\/button>/);
	});

	it("有 Agent 时页内不再常驻接入面板：三步说明只在页头「接入 Agent」弹窗里", () => {
		expect(html).not.toContain('data-slot="connect-panel"');
		expect(html).not.toContain("接入一个新的 Agent");
		expect(html).not.toContain("运行注册命令");
	});

	it("Agent 详情卡区域是 2 列网格（1920 宽下并排），窄屏单列", () => {
		const html = render({ details: "rack" });
		expect(html).toContain("2xl:grid-cols-2");
		expect(html).toContain("grid grid-cols-1 items-start gap-4");
		expect(html).toContain(">rack<");
	});
});

describe("04-E Agent 管理 · 空态 / 错误 / 加载", () => {
	it("空态：管理员文案指向页头「接入 Agent」和「为新 Agent 签发凭据」，带命令样例", () => {
		const html = render({ agents: [] });
		expect(html).toContain("还没有 Agent 连接");
		expect(html).toContain("点页头的「接入 Agent」");
		expect(html).toContain("为新 Agent 签发凭据");
		expect(html).toContain('data-slot="code-block"');
		expect(html).not.toContain("暂无数据");
		// 空态没有 KPI 和槽位表
		expect(html).not.toContain('data-slot="kpi-card"');
		expect(html).not.toContain('data-slot="agent-slot-row"');
	});

	it("空态内联接入说明：标题、说明、3 步，第 1 步有可复制的命令（code-block 带复制按钮）", () => {
		const html = render({ agents: [] });
		expect(html).toContain('data-slot="connect-panel"');
		expect(html).toContain("接入一个新的 Agent");
		// 空态整页只有一份注册命令（在接入说明第 1 步里），不再在空态卡里重复画一遍。
		expect(html.match(/data-slot="code-block"/g) ?? []).toHaveLength(1);
		expect(html.match(/data-slot="connect-step"/g) ?? []).toHaveLength(3);
		expect(html).toContain("运行注册命令");
		expect(html).toContain("等待首次心跳");
		expect(html).toContain("分配并开始执行");
		expect(html).toContain('data-slot="code-block"');
		expect(html).toContain('aria-label="复制"');
		expect(html).toContain("--name &lt;名称&gt;");
	});

	it("空态：编辑者看到「请项目管理员为这台 Agent 签发凭据」", () => {
		const html = render({ agents: [], canAdmin: false });
		expect(html).toContain("请项目管理员为这台 Agent 签发凭据");
		expect(html).not.toContain("点页头的");
	});

	it("错误态：role=alert + 「无法加载 Agent」", () => {
		const html = render({ agents: undefined, error: new Error("boom") });
		expect(html).toContain('role="alert"');
		expect(html).toContain("无法加载 Agent");
	});

	it("加载中：骨架是 <output aria-label=加载中>，且不在 section 里", () => {
		const html = render({ agents: undefined });
		expect(html).toContain('aria-label="加载中"');
		expect(html).not.toContain("<section");
	});

	it("Agent 名字和主机行按不可信文本处理：尖括号被转义", () => {
		const html = render({ agents: [agent("<img src=x onerror=alert(1)>")] });
		expect(html).not.toContain("<img src=x");
		expect(html).toContain("&lt;img src=x");
	});
});
