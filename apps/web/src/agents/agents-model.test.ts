import type { AgentView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { installCommand } from "#/agents/credentials/credential-command";
import { untrustedPartsPlain } from "#/lib/untrusted-text";
import {
	AGENT_ENTRY_IDS,
	AGENT_ENTRY_MAP,
	AGENTS_EMPTY,
	agentKpiCards,
	agentSlotRows,
	agentsHeaderSubtitle,
	CONNECT_PANEL,
	connectSteps,
	emptyBayRows,
	emptyStateDescription,
	formatHeartbeatAgo,
	KPI_PLACEHOLDER,
	LATENCY_EMPTY_NOTE,
	slotSummary,
} from "./agents-model";

const base: AgentView = {
	name: "",
	status: "online",
	info: { agent_version: "0.9.4", os: "linux", arch: "x86_64", slots: 8, installed_packages: [] },
	last_seen_at: "2026-12-23T06:02:06.000Z",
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

function agent(name: string, patch: Partial<AgentView> = {}): AgentView {
	return { ...base, name, ...patch } as AgentView;
}

const NOW = Date.parse("2026-12-23T06:02:12.000Z");
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

const fleet = () => [
	agent("linx-sh-01", {
		last_seen_at: ago(6),
		running_tasks: [
			{
				task_id: "t1",
				node_id: "n1",
				orchestration_id: "o1",
				run_id: "r1",
			} as AgentView["running_tasks"][number],
			{
				task_id: "t2",
				node_id: "n2",
				orchestration_id: "o1",
				run_id: "r1",
			} as AgentView["running_tasks"][number],
			{
				task_id: "t3",
				node_id: "n3",
				orchestration_id: "o1",
				run_id: "r1",
			} as AgentView["running_tasks"][number],
		],
	}),
	agent("linx-sh-02", {
		info: { ...base.info, os: "linux", arch: "aarch64" },
		endpoint: { ...base.endpoint, address: "10.8.2.15" },
		last_seen_at: ago(8),
		running_tasks: [
			{
				task_id: "t4",
				node_id: "n4",
				orchestration_id: "o1",
				run_id: "r1",
			} as AgentView["running_tasks"][number],
		],
	}),
	agent("linx-sh-03", {
		status: "offline",
		info: { ...base.info, os: "windows", agent_version: "0.9.3" },
		endpoint: { ...base.endpoint, address: "10.8.2.21" },
		last_seen_at: new Date(NOW - 12 * 60_000 - 9_000).toISOString(),
	}),
];

describe("页头副标题", () => {
	it("写项目、在线/离线台数和槽位占用（容量只算在线且未停用的 Agent 的槽位之和）", () => {
		expect(untrustedPartsPlain(agentsHeaderSubtitle("交易系统测试", fleet()))).toBe(
			"交易系统测试 · 2 个在线 · 1 个离线 · 槽位 4/16 已用",
		);
	});

	it("停用的 Agent 不算在线、也不占容量", () => {
		const agents = [...fleet(), agent("linx-sh-04", { disabled_at: ago(60) })];
		expect(slotSummary(agents)).toEqual({ used: 4, capacity: 16, idle: 12, maxPerAgent: 8 });
		expect(untrustedPartsPlain(agentsHeaderSubtitle("p", agents))).toBe(
			"p · 2 个在线 · 1 个离线 · 槽位 4/16 已用",
		);
	});

	it("没有 Agent 时写 0 个在线 · 0 个离线 · 槽位 0/0 已用", () => {
		expect(untrustedPartsPlain(agentsHeaderSubtitle("p", []))).toBe(
			"p · 0 个在线 · 0 个离线 · 槽位 0/0 已用",
		);
	});
});

describe("KPI 4 卡", () => {
	it("在线 Agent：`2 / 3 台`，副文列在线名字", () => {
		const [online] = agentKpiCards(fleet(), NOW);
		expect(online).toMatchObject({
			id: "online",
			label: "在线 Agent",
			value: "2 / 3 台",
			pending: false,
		});
		expect(untrustedPartsPlain(online?.note ?? [])).toBe("linx-sh-01 · linx-sh-02 在线");
	});

	it("槽位占用：`4 / 16`，副文「空闲 12 个 · 单机上限 8」", () => {
		const slots = agentKpiCards(fleet(), NOW)[1];
		expect(slots).toMatchObject({
			id: "slots",
			label: "槽位占用",
			value: "4 / 16",
			pending: false,
		});
		expect(untrustedPartsPlain(slots?.note ?? [])).toBe("空闲 12 个 · 单机上限 8");
	});

	it("平均延迟没有接口数据：占位「—」并写克制的空态说明，不编数字，不出现内部口径术语", () => {
		const latency = agentKpiCards(fleet(), NOW)[2];
		expect(latency).toMatchObject({
			id: "latency",
			label: "平均延迟",
			value: KPI_PLACEHOLDER,
			pending: true,
		});
		expect(untrustedPartsPlain(latency?.note ?? [])).toBe(LATENCY_EMPTY_NOTE);
		expect(LATENCY_EMPTY_NOTE).not.toContain("口径待定");
	});

	it("最近心跳：取所有 Agent 里最新的 last_seen_at，写相对时间与时刻·名字", () => {
		const heartbeat = agentKpiCards(fleet(), NOW)[3];
		expect(heartbeat).toMatchObject({
			id: "heartbeat",
			label: "最近心跳",
			value: "6 s 前",
			pending: false,
		});
		expect(untrustedPartsPlain(heartbeat?.note ?? [])).toMatch(/· linx-sh-01$/);
		expect(untrustedPartsPlain(heartbeat?.note ?? [])).toMatch(/^\d{2}:\d{2}:\d{2} · /);
	});

	it("没有 Agent 时最近心跳是占位", () => {
		const cards = agentKpiCards([], NOW);
		expect(cards[0]?.value).toBe("0 / 0 台");
		expect(cards[3]).toMatchObject({ value: KPI_PLACEHOLDER, pending: true });
	});
});

describe("心跳相对时间", () => {
	it("一分钟内写 `N s 前`，一小时内写分钟，按小时、天递减", () => {
		expect(formatHeartbeatAgo(0)).toBe("0 s 前");
		expect(formatHeartbeatAgo(6_000)).toBe("6 s 前");
		expect(formatHeartbeatAgo(59_999)).toBe("59 s 前");
		expect(formatHeartbeatAgo(60_000)).toBe("1 分钟前");
		expect(formatHeartbeatAgo(12 * 60_000 + 9_000)).toBe("12 分钟前");
		expect(formatHeartbeatAgo(3 * 3_600_000)).toBe("3 小时前");
		expect(formatHeartbeatAgo(2 * 86_400_000)).toBe("2 天前");
		// 时钟偏差导致的未来时间按 0 计，不写负数
		expect(formatHeartbeatAgo(-5_000)).toBe("0 s 前");
	});
});

describe("槽位表行模型", () => {
	it("在线 / 离线分别映射状态胶囊、心跳、操作文案", () => {
		const rows = agentSlotRows(fleet(), NOW);
		expect(rows).toHaveLength(3);
		const [online, , offline] = rows;
		expect(online).toMatchObject({
			kind: "agent",
			name: "linx-sh-01",
			hostLine: "linux · x86_64 · 10.8.2.14",
			status: { kind: "ok", label: "在线" },
			heartbeat: { ago: "6 s 前", online: true },
			slots: { used: 3, total: 8 },
			latency: "—",
			version: "agent v0.9.4",
			action: { label: "详情" },
		});
		expect(online?.status.kind).not.toBe("danger");
		expect(offline).toMatchObject({
			name: "linx-sh-03",
			hostLine: "windows · x86_64 · 10.8.2.21",
			status: { kind: "skipped", label: "离线" },
			heartbeat: { ago: "12 分钟前", online: false },
			slots: { used: 0, total: 8 },
			latency: "—",
			version: "agent v0.9.3",
			action: { label: "排查" },
		});
	});

	it("停用的 Agent 状态写「已停用」不是离线，也不给 danger", () => {
		const [row] = agentSlotRows([agent("a", { disabled_at: ago(60) })], NOW);
		expect(row?.status).toEqual({ kind: "queued", label: "已停用" });
		expect(row?.action.label).toBe("排查");
	});

	it("安装中的 Agent 写「安装中」", () => {
		const installing = agent("a", {
			install: {
				state: "installing",
				package: "x",
				version: "1.0.0",
				phase: "downloading",
				task_id: "t9",
			} as unknown as AgentView["install"],
		});
		expect(agentSlotRows([installing], NOW)[0]?.status).toEqual({ kind: "warn", label: "安装中" });
	});

	it("版本不一致的在线 Agent 写「版本不一致」（warn）", () => {
		const mismatch = agent("a", { version_mismatch: true });
		expect(agentSlotRows([mismatch], NOW)[0]?.status).toEqual({
			kind: "warn",
			label: "版本不一致",
		});
	});

	it("每行的操作链接指向该 Agent 的机架锚点", () => {
		const [row] = agentSlotRows([agent("linx-sh-01")], NOW);
		expect(row?.action.href).toBe("#agent-linx-sh-01");
	});
});

describe("空机位行", () => {
	it("有 Agent 时在最后补一个空机位，编号接着 Agent 数量", () => {
		expect(emptyBayRows(3)).toEqual([
			{ kind: "empty", bay: "04", name: "空机位 04", note: "接入后自动出现在这里", total: 8 },
		]);
		expect(emptyBayRows(9)[0]?.name).toBe("空机位 10");
	});

	it("没有 Agent 时不出空机位行（整页是空态卡）", () => {
		expect(emptyBayRows(0)).toEqual([]);
	});
});

describe("接入面板", () => {
	const command = installCommand("http://sfly.internal:8080/install.sh", null);

	it("标题与副文按设计文案", () => {
		expect(CONNECT_PANEL.title).toBe("接入一个新的 Agent");
		expect(CONNECT_PANEL.description).toBe(
			"在目标主机执行一次注册命令；Agent 每 5 秒上报心跳与槽位，30 秒无心跳标记为离线。",
		);
	});

	it("三步：第 1 步带可复制的注册命令，后两步说明等待心跳与派发", () => {
		const steps = connectSteps(command);
		expect(steps.map((s) => [s.no, s.title])).toEqual([
			["1", "运行注册命令"],
			["2", "等待首次心跳"],
			["3", "分配并开始执行"],
		]);
		expect(steps[0]).toMatchObject({
			description: "生成一次性令牌后，在目标主机执行：",
			command,
			copyText: command,
		});
		expect(steps[1]?.description).toBe("通常 5 秒内出现；随后槽位从 0/8 开始计数。");
		expect(steps[2]?.description).toBe("调度器按槽位与延迟自动把节点派发到空闲 Agent。");
	});

	it("生成命令：没有名字时是占位 <名称>，有名字时命令里写好名字并正确转义", () => {
		const withName = installCommand("http://sfly.internal:8080/install.sh", "agent-a");
		expect(connectSteps(withName)[0]?.copyText).toBe(
			"(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL http://sfly.internal:8080/install.sh | sh -s -- --name agent-a)",
		);
		const quoted = installCommand("http://sfly.internal:8080/install.sh", "a b");
		expect(quoted).toContain("--name 'a b'");
	});
});

describe("空态文案", () => {
	it("标题是「还没有 Agent 连接」，下一步指向新的「接入 Agent」入口", () => {
		expect(AGENTS_EMPTY.title).toBe("还没有 Agent 连接");
		const admin = emptyStateDescription(true);
		expect(admin).toContain("点页头的「接入 Agent」");
		expect(admin).toContain("为新 Agent 签发凭据");
		const editor = emptyStateDescription(false);
		expect(editor).toContain("请项目管理员为这台 Agent 签发凭据");
		expect(editor).not.toContain("点页头的");
		expect(admin).not.toBe(editor);
	});
});

describe("旧功能 → 新入口对照表", () => {
	it("每个既有功能入口都有且只有一条对照", () => {
		const ids = AGENT_ENTRY_MAP.map((m) => m.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect([...ids].sort()).toEqual([...AGENT_ENTRY_IDS].sort());
		for (const entry of AGENT_ENTRY_MAP) {
			expect(entry.old.trim().length).toBeGreaterThan(0);
			expect(entry.now.trim().length).toBeGreaterThan(0);
		}
	});
});
