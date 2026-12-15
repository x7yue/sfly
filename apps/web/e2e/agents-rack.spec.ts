// Agent 管理页（原型 #agents）的机架：头部一行是状态与告警，加上版本、系统、对外地址、最后在线，底部是节点包与能力。

// 控制面版本固定为 1.2.3：与它一致的 Agent 才会被派任务（ADR 0014）。

import type { Page } from "@playwright/test";
import { agentClock } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { createScenario, failApi, holdApi, publishPackage, scenarioUsing } from "./support";

test.use({ controlPlaneOptions: { version: "1.2.3" } });

/** 一台 Agent 的机架（面板的名称是 Agent 名称）。 */
const rack = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

/** 机架头部：状态、告警、名称、版本、系统、对外地址、最后在线。 */
const header = (page: Page, name: string) => rack(page, name).locator("header");

/** 机架里的槽位格：占用的格子和合并的空闲条。 */
const slotCells = (page: Page, name: string) =>
	rack(page, name).getByRole("list", { name: "槽位" }).locator(":scope > li");

const ITEMS = [
	"files.write v1",
	"files.watch v1",
	"demo-checks@1.2.0",
	"sfly-stub@0.1.0",
	"sfly-std@0.3.1",
];

test("机架头部：状态、名称、版本、系统、对外地址、最后在线，右侧是被引用的场景数；节点包与能力在底部", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await connectAgent({
		name: "agent-busy",
		agentVersion: "1.2.3",
		os: "linux",
		arch: "x86_64",
		slots: 2,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
		capabilities: [{ name: "files", version: 1 }],
		peer: { port: 50052 },
	});
	// 不上报端口和能力的旧版本 Agent。
	const gone = await connectAgent({
		name: "agent-gone",
		agentVersion: "1.0.0",
		os: "macos",
		arch: "aarch64",
	});
	await publishPackage(controlPlane);
	await createScenario(controlPlane, "巡检", scenarioUsing("agent-busy"));
	await createScenario(controlPlane, "巡检副本", scenarioUsing("agent-busy"));
	clock.advance(90_000);
	await gone.disconnect();

	await page.goto("/agents");
	await expect(page.getByRole("heading", { name: "Agent 管理", level: 1 })).toBeVisible();
	const busy = header(page, "agent-busy");
	await expect(busy.locator("[data-status]")).toHaveText("在线");
	await expect(busy.getByRole("heading", { name: "agent-busy", level: 2 })).toBeVisible();
	await expect(busy).toContainText("1.2.3");
	await expect(busy).toContainText("linux/x86_64");
	await expect(busy).toContainText("对外地址 127.0.0.1:50052");
	await expect(busy).toContainText("最后在线 现在");
	await expect(busy).toContainText("2 个场景用到它（默认 Agent 或节点指定）");
	await expect(rack(page, "agent-busy").locator("dl")).toHaveText(
		"节点包demo-checks@1.2.0能力files v1",
	);
	// 装好的节点包链到节点包页的那个版本（#814）。
	await rack(page, "agent-busy").getByRole("link", { name: "demo-checks@1.2.0" }).click();
	await expect(page).toHaveURL(/\/p\/default\/packages\?name=demo-checks&version=1\.2\.0$/);
	await expect(page.getByRole("region", { name: "demo-checks 详情" })).toContainText("1.2.0");
	await page.goBack();

	// 离线时间按浏览器时区（测试固定为 Asia/Shanghai）显示；离线的 Agent 不提示版本与控制面不一致。
	const offline = header(page, "agent-gone");
	await expect(offline.locator("[data-status]")).toHaveText("离线");
	await expect(offline).toContainText("1.0.0");
	await expect(offline).not.toContainText("控制面 1.2.3");
	await expect(offline).toContainText("macos/aarch64");
	await expect(offline).toContainText("最后在线 01-01 08:01");
	await expect(offline).toContainText("没有场景用到它");
	await expect(rack(page, "agent-gone").locator("dl")).toHaveText("节点包无能力无");
	// 离线的 Agent 接不了任务：槽位不算空闲，没有任务时不画槽位一栏，也不写占用数。
	await expect(slotCells(page, "agent-gone")).toHaveCount(0);
	await expect(rack(page, "agent-gone").getByRole("heading", { name: "槽位" })).toHaveCount(0);
	await expect(rack(page, "agent-gone")).not.toContainText("占用");
	await expect(rack(page, "agent-gone")).not.toContainText("空闲");
});

test("加载中：骨架是每台 Agent 一个面板，外面没有再套一层面板", async ({ page }) => {
	await holdApi(page, "/projects/default/agents");
	await page.goto("/agents");
	const skeleton = page.getByRole("status", { name: "加载中" });
	await expect(skeleton).toBeVisible();
	await expect(skeleton.locator("xpath=ancestor::section")).toHaveCount(0);
});

test("准备环境中：状态后面写「准备环境中 · 2m 10s」（时长与槽位格、排队行同一种写法），版本、最后在线照常，还接不了任务所以不写占用、不画空闲槽；发出心跳后「准备环境中」消失", async ({
	page,
	connectAgent,
	clock,
}) => {
	const preparing = await connectAgent(
		{ name: "agent-prep", agentVersion: "1.2.3", slots: 2 },
		{ preparing: true },
	);
	await connectAgent({ name: "agent-ready", agentVersion: "1.2.3" });
	clock.advance(130_000);

	await page.goto("/agents");
	const status = (name: string) => header(page, name).locator("[data-status]");
	await expect(header(page, "agent-prep")).toContainText("在线准备环境中 · 2m 10s");
	await expect(status("agent-ready")).toHaveText("在线");
	await expect(header(page, "agent-ready")).not.toContainText("准备环境中");
	// 准备期间照常显示版本和最后在线；还不接任务，槽位不算空闲。
	await expect(header(page, "agent-prep")).toContainText("1.2.3");
	await expect(header(page, "agent-prep")).toContainText("最后在线 现在");
	await expect(rack(page, "agent-prep")).not.toContainText("占用");
	await expect(rack(page, "agent-prep")).not.toContainText("槽位空闲");

	// 时长按控制面时间走：控制面时间过了一分钟，页面不用刷新列表就变了。
	clock.advance(60_000);
	await expect(header(page, "agent-prep")).toContainText("准备环境中 · 3m 10s", {
		timeout: 15_000,
	});

	// 准备好（发出第一次心跳）：列表刷新后「准备环境中」消失，仍然在线。
	await preparing.ready();
	await expect(header(page, "agent-prep")).not.toContainText("准备环境中", { timeout: 15_000 });
	await expect(status("agent-prep")).toHaveText("在线");
	await expect(rack(page, "agent-prep")).toContainText("0 / 2 占用");
	await expect(rack(page, "agent-prep")).toContainText("2 个槽位空闲");
});

test("时钟偏差：Agent 时间比控制面快 613 天时显示，只差 1 秒时不显示，心跳测到新的偏差后更新", async ({
	page,
	connectAgent,
	clock,
}) => {
	const DAY = 86_400_000;
	const now = () => clock.now().getTime();
	await connectAgent({
		name: "agent-ahead",
		...agentClock(now() + 613 * DAY + 3 * 3_600_000, 5_000),
	});
	const synced = await connectAgent({ name: "agent-synced", ...agentClock(now() + 1_000, 5_000) });
	// 不上报时间的旧版本 Agent：偏差未知，不显示。
	await connectAgent({ name: "agent-old" }, { clock: false });

	await page.goto("/agents");
	await expect(header(page, "agent-ahead")).toContainText("在线时间比控制面快 613 天");
	await expect(header(page, "agent-synced").locator("[data-status]")).toHaveText("在线");
	await expect(header(page, "agent-synced")).not.toContainText("时间比控制面");
	await expect(header(page, "agent-old")).not.toContainText("时间比控制面");

	// 这台机器的时间被往回改了 90 秒：下一次心跳后显示出来。
	clock.advance(10_000);
	await synced.heartbeat([], agentClock(now() - 90_000, 15_000));
	// 列表每 STATUS_POLL_MS（5 秒）才重新拉取一次，默认的 5 秒等不到下一次。
	await expect(header(page, "agent-synced")).toContainText("在线时间比控制面慢 1 分钟", {
		timeout: 15_000,
	});
});

test("对外地址与能力：显式配置的地址标明来源；端口被占用时说明能力不能被其它 Agent 调用及原因", async ({
	page,
	connectAgent,
}) => {
	await connectAgent({
		name: "agent-nat",
		capabilities: [
			{ name: "files", version: 2 },
			{ name: "exec", version: 1 },
		],
		peer: { port: 6000, publicAddress: "10.20.30.40" },
	});
	await connectAgent({
		name: "agent-busy-port",
		capabilities: [{ name: "files", version: 2 }],
		peer: { port: 50052, listenError: "端口 50052 已被占用" },
	});
	await connectAgent({ name: "agent-old" });

	await page.goto("/agents");
	await expect(header(page, "agent-nat")).toContainText("对外地址 10.20.30.40:6000 · 安装时配置");
	await expect(rack(page, "agent-nat").locator("dl")).toHaveText("节点包无能力files v2、exec v1");
	await expect(header(page, "agent-busy-port")).toContainText("对外地址 127.0.0.1:50052");
	await expect(header(page, "agent-busy-port")).toContainText(
		"不能被其它 Agent 调用 · 端口 50052 已被占用",
	);
	// 不监听端口的旧版本 Agent：只有地址，没有能力，也不重复说明为什么不能调用。
	await expect(header(page, "agent-old")).toContainText("对外地址 127.0.0.1");
	await expect(header(page, "agent-old")).not.toContainText("对外地址 127.0.0.1:");
	await expect(header(page, "agent-old")).not.toContainText("不能被其它 Agent 调用");
	await expect(rack(page, "agent-old").locator("dl")).toHaveText("节点包无能力无");
	// 端口被占用不影响执行任务：状态照常是在线。
	await expect(header(page, "agent-busy-port").locator("[data-status]")).toHaveText("在线");
});

test("节点包安装：安装中的 Agent 状态写「安装中」和包名；安装失败在状态后面写哪个包失败，Agent 仍然在线；为查不到的任务装的不写包名", async ({
	page,
	connectAgent,
}) => {
	const installing = await connectAgent({ name: "agent-installing" });
	installing.send({
		case: "install",
		value: {
			package: "demo-checks",
			version: "1.2.0",
			state: 1, // INSTALLING
			taskId: "",
			installedPackages: [],
		},
	});
	const failed = await connectAgent({ name: "agent-failed-install" });
	failed.send({
		case: "install",
		value: {
			package: "demo-checks",
			version: "1.3.0",
			state: 3, // FAILED
			taskId: "",
			output: "依赖冲突",
			installedPackages: [],
		},
	});
	await installing.sync();
	await failed.sync();

	await page.goto("/agents");
	await expect(header(page, "agent-installing").locator("[data-status]")).toHaveText("安装中");
	await expect(header(page, "agent-installing")).toContainText("demo-checks@1.2.0");
	await expect(header(page, "agent-failed-install").locator("[data-status]")).toHaveText("在线");
	await expect(header(page, "agent-failed-install")).toContainText("安装 demo-checks@1.3.0 失败");

	// 为库里没有的任务装的（确认不了是本项目的任务，#500）：只给状态，不写包名。
	const other = await connectAgent({ name: "agent-other-install" });
	other.send({
		case: "install",
		value: {
			package: "alpha-private",
			version: "9.9.9",
			state: 3, // FAILED
			taskId: crypto.randomUUID(),
			output: "依赖冲突",
			installedPackages: [],
		},
	});
	await other.sync();
	await page.reload();
	await expect(header(page, "agent-other-install")).toContainText("安装节点包失败");
	await expect(header(page, "agent-other-install")).not.toContainText("alpha-private");
});

test("状态后面的告警按固定顺序排：时钟偏差、能力不可调用、节点包安装失败", async ({
	page,
	connectAgent,
	clock,
}) => {
	const agent = await connectAgent({
		name: "agent-all-warnings",
		capabilities: [{ name: "files", version: 2 }],
		peer: { port: 50052, listenError: "端口 50052 已被占用" },
		...agentClock(clock.now().getTime() + 3_600_000, 5_000),
	});
	agent.send({
		case: "install",
		value: {
			package: "demo-checks",
			version: "1.3.0",
			state: 3, // FAILED
			taskId: "",
			output: "依赖冲突",
			installedPackages: [],
		},
	});
	await agent.sync();

	await page.goto("/agents");
	const text = (await header(page, "agent-all-warnings").innerText()).replaceAll(/\s+/g, " ");
	const positions = ["时间比控制面", "不能被其它 Agent 调用", "安装 demo-checks@1.3.0 失败"].map(
		(warning) => text.indexOf(warning),
	);
	expect(positions.every((position) => position >= 0)).toBe(true);
	expect(positions).toEqual([...positions].sort((a, b) => a - b));
});

test("加载中显示骨架，加载失败显示错误详情，重试后恢复", async ({ page, connectAgent }) => {
	await connectAgent({ name: "agent-a" });
	const hold = await holdApi(page, "/projects/default/agents");
	await page.goto("/agents");
	await expect(page.getByRole("status", { name: "加载中" })).toBeVisible();
	hold.release();
	await expect(rack(page, "agent-a")).toBeVisible();

	await page.unrouteAll();
	const outage = await failApi(page, "/projects/default/agents");
	await page.reload();
	const error = page.getByRole("alert");
	await expect(error).toContainText("无法加载 Agent");
	await expect(error).toContainText("控制面暂时不可用");
	await expect(error).toContainText("GET /api/projects/default/agents → 503 unavailable");

	await outage.restore();
	await error.getByRole("button", { name: "重试" }).click();
	await expect(rack(page, "agent-a")).toBeVisible();
	await expect(error).toBeHidden();
});

test("能力与节点包的每一项不拆开（不在连字符处折行），很长时在机架里折行，不撑出横向滚动", async ({
	page,
	connectAgent,
}) => {
	await connectAgent({
		name: "agent-linux",
		agentVersion: "1.2.3",
		os: "linux",
		arch: "x86_64",
		capabilities: [
			{ name: "files", version: 1 },
			{ name: "files.write", version: 1 },
			{ name: "files.read", version: 1 },
			{ name: "files.watch", version: 1 },
			{ name: "exec", version: 1 },
		],
		installedPackages: [
			{ name: "demo-checks", version: "1.2.0" },
			{ name: "sfly-stub", version: "0.1.0" },
			{ name: "sfly-std", version: "0.3.1" },
		],
		peer: { port: 50052, publicAddress: "10.20.30.40" },
	});

	for (const width of [1280, 1920]) {
		await page.setViewportSize({ width, height: 900 });
		await page.goto("/agents");
		await expect(rack(page, "agent-linux")).toBeVisible();
		const broken = await rack(page, "agent-linux")
			.locator("dd")
			.evaluateAll((cells, items) => {
				const lineOf = (cell: Element, index: number) => {
					const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
					let seen = 0;
					for (let node = walker.nextNode(); node; node = walker.nextNode()) {
						const text = node as Text;
						if (index < seen + text.length) {
							const range = document.createRange();
							range.setStart(text, index - seen);
							range.setEnd(text, index - seen + 1);
							return range.getBoundingClientRect().top;
						}
						seen += text.length;
					}
					return Number.NaN;
				};
				return items.filter((item) =>
					cells.some((cell) => {
						const at = (cell.textContent ?? "").indexOf(item);
						return at >= 0 && lineOf(cell, at) !== lineOf(cell, at + item.length - 1);
					}),
				);
			}, ITEMS);
		expect(broken, `${width}px 宽时被拆开的项`).toEqual([]);
		const scrolls = await page.locator("#main").evaluate((el) => el.scrollWidth > el.clientWidth);
		expect(scrolls, `${width}px 宽时横向滚动`).toBe(false);
	}
});
