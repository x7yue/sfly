// 视觉回归：Agent 列表、凭据和停用。基线在 e2e/__screenshots__/visual-agents.spec.ts（见 playwright.config.ts）。
// 数据都是确定的：手动时钟、固定的浏览器时间与时区、内容相同的节点包归档、固定的控制面对外地址、版本号与最低 Agent 版本。
import type { Page } from "@playwright/test";
import { AgentUpdateState, type AssignedTask } from "../../server/test/support/fake-agent.js";
import {
	clearCredentials,
	setAgentDisabled,
	setAuthKind,
	signInAsAdmin,
} from "./agent-admin-support";
import { type E2eFixtures, expect, test } from "./fixtures";
import { metricPackage } from "./monitor-scenario";
import {
	createScenario,
	elapseWithHeartbeats,
	failApi,
	holdApi,
	publishPackage,
	scenarioUsing,
	triggerRun,
	withSubflow,
} from "./support";

test.use({
	controlPlaneOptions: {
		publicHttpUrl: "http://sfly.example:8080",
		version: "0.1.0",
		minAgentVersion: "0.0.0",
	},
});

test("Agent 列表", async ({ page, connectAgent, controlPlane, clock }) => {
	const linux = await connectAgent({
		name: "agent-linux",
		agentVersion: "0.1.0",
		os: "linux",
		arch: "x86_64",
		slots: 4,
		installedPackages: [{ name: "demo-checks", version: "1.2.0" }],
		capabilities: [{ name: "files", version: 1 }],
		peer: { port: 50052 },
	});
	const mac = await connectAgent({
		name: "agent-mac",
		agentVersion: "0.1.0",
		os: "macos",
		arch: "aarch64",
		slots: 1,
		capabilities: [{ name: "files", version: 1 }],
		peer: { port: 50052, publicAddress: "10.20.30.40" },
	});
	const retired = await connectAgent({
		name: "agent-retired",
		agentVersion: "0.1.0",
		os: "linux",
		arch: "x86_64",
	});
	await retired.disconnect();
	await publishPackage(controlPlane, metricPackage());
	const soakScenario = await createScenario(
		controlPlane,
		"撮合浸泡",
		withSubflow("agent-linux", { probe: "探测主机", subflow: "巡检子流程" }),
	);
	const soak = await triggerRun(controlPlane, soakScenario);
	const assigned = [await linux.nextAssign(), await linux.nextAssign()];
	const probe = assigned.find((t) => t.nodeId === "probe") as AssignedTask;
	const verify = assigned.find((t) => t.nodeId === "verify") as AssignedTask;
	const inspect = await createScenario(controlPlane, "巡检", scenarioUsing("agent-mac"));
	const running = await triggerRun(controlPlane, inspect);
	await mac.nextAssign();
	await elapseWithHeartbeats(clock, [linux, mac], 95_000);
	const waiting = await triggerRun(controlPlane, inspect);
	await elapseWithHeartbeats(clock, [linux, mac], 65_000);

	// 槽位格里的内容：probe 在做动作，verify 只报告了进度（槽位格不写关注项，#819）。
	const now = clock.now().getTime();
	linux.actionSummary(probe, {
		total: 1,
		reported: 1,
		running: [
			{
				id: 1,
				parent: null,
				depth: 0,
				name: "保持 4 小时",
				fields: {},
				...linux.stamp(now - 150_000),
			},
		],
	});
	linux.progress(verify, 3, 10, "已校验 3 / 10 批");
	await linux.sync();

	// 三个机架在默认桌面视口 1920×1080 下两列排成两行，一屏放下。
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/agents");
	await expect(page.getByRole("region", { name: "agent-retired", exact: true })).toContainText(
		"离线",
	);
	await expect(page.getByRole("region", { name: "agent-mac", exact: true })).toContainText(
		"排队 1",
	);
	// 运行编号是随机的。
	await expect(page).toHaveScreenshot("agents.png", {
		mask: [soak, running, waiting].map((id) => page.getByText(id.slice(0, 8))),
	});
});

test("Agent 列表：主机读数和每个任务的占用（正常、没采到、过期、从未采到，#287）", async ({
	page,
	connectAgent,
	controlPlane,
	clock,
}) => {
	const helloFor = (name: string, slots = 2) => ({
		name,
		agentVersion: "0.1.0",
		os: "linux",
		arch: "x86_64",
		slots,
	});
	const ready = await connectAgent(helloFor("host-ready"));
	const partial = await connectAgent(helloFor("host-partial"));
	const stale = await connectAgent(helloFor("host-stale"));
	// 从未上报过快照：读数的位置只有一句「主机 还没有收到过快照」（#287）。
	await connectAgent(helloFor("host-never"));

	// 一个正在跑的任务：槽位格里要显示这一次尝试的进程占用。
	await publishPackage(controlPlane);
	const run = await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "巡检", scenarioUsing("host-ready")),
	);
	const assigned = await ready.nextAssign();
	const GiB = 1024n ** 3n;
	const host = (hostname: string) => ({
		hostname,
		osPrettyName: "Debian GNU/Linux 13",
		kernelRelease: "6.12.0-1-amd64",
		cpuCount: 16,
		uptimeSeconds: 9n * 86_400n,
	});

	// 过期的那一份先发，再一起走过 45 秒（超过 3 个上报间隔）；之后发正常和没采到的，它们仍是新的。
	stale.send({
		case: "hostSnapshot",
		value: {
			host: host("build-02"),
			cpu: { percent: 43.2, load1: 6.1, load5: 5.4, load15: 4.8 },
			memory: {
				totalBytes: 32n * GiB,
				availableBytes: 9n * GiB,
				usedBytes: 23n * GiB,
				usedPercent: 71.9,
				swapTotalBytes: 4n * GiB,
				swapUsedBytes: 1n * GiB,
			},
			// 数据报全之后掉线：读数完整、只是过期，和「这一项没采到」是两回事。
			disks: [
				{
					mountPoint: "/",
					device: "/dev/vda1",
					fsType: "ext4",
					totalBytes: 100n * GiB,
					availableBytes: 30n * GiB,
					usedBytes: 70n * GiB,
					usedPercent: 70,
					agentHome: false,
				},
				{
					mountPoint: "/home/qa/.local/share/sfly",
					device: "/dev/vdb1",
					fsType: "ext4",
					totalBytes: 50n * GiB,
					availableBytes: 22n * GiB,
					usedBytes: 28n * GiB,
					usedPercent: 56,
					agentHome: true,
				},
			],
			tasks: [],
			problems: [],
		},
	});
	await stale.sync();
	await elapseWithHeartbeats(clock, [ready, partial, stale], 45_000);

	ready.send({
		case: "hostSnapshot",
		value: {
			host: host("build-01"),
			cpu: { percent: 18.5, load1: 1.2, load5: 1, load15: 0.8 },
			memory: {
				totalBytes: 32n * GiB,
				availableBytes: 12n * GiB,
				usedBytes: 20n * GiB,
				usedPercent: 62.5,
				swapTotalBytes: 0n,
				swapUsedBytes: 0n,
			},
			disks: [
				{
					mountPoint: "/",
					device: "/dev/vda1",
					fsType: "ext4",
					totalBytes: 100n * GiB,
					availableBytes: 40n * GiB,
					usedBytes: 60n * GiB,
					usedPercent: 60,
					agentHome: false,
				},
				{
					// SFLY_HOME 所在的分区：可用不到 2 GiB，按绝对量标警告。
					mountPoint: "/home/qa/.local/share/sfly",
					device: "/dev/vdb1",
					fsType: "ext4",
					totalBytes: 20n * GiB,
					availableBytes: GiB / 2n,
					usedBytes: 20n * GiB - GiB / 2n,
					usedPercent: 97.5,
					agentHome: true,
				},
			],
			tasks: [
				{
					taskId: assigned.taskId,
					attempt: assigned.attempt,
					processes: 3,
					cpuPercent: 12.5,
					rssBytes: 96n * 1024n * 1024n,
				},
			],
			problems: [],
		},
	});
	await ready.sync();

	partial.send({
		case: "hostSnapshot",
		value: {
			host: host("build-03"),
			// 这一轮 CPU 没采到，另外一条采集问题。
			memory: {
				totalBytes: 16n * GiB,
				availableBytes: 6n * GiB,
				usedBytes: 10n * GiB,
				usedPercent: 62.5,
				swapTotalBytes: 0n,
				swapUsedBytes: 0n,
			},
			disks: [
				{
					mountPoint: "/",
					device: "/dev/vda1",
					fsType: "ext4",
					totalBytes: 50n * GiB,
					availableBytes: 20n * GiB,
					usedBytes: 30n * GiB,
					usedPercent: 60,
					agentHome: true,
				},
			],
			tasks: [],
			problems: [{ text: "读不到 /proc/stat" }],
		},
	});
	await partial.sync();

	// 默认桌面视口 1920×1080：四台 Agent 两列排成两行。
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/agents");
	// 三种「没有数据」在 DOM 上分得开（docs/DESIGN-SYSTEM.md 6.1）。
	const readings = (name: string) =>
		page.getByRole("region", { name, exact: true }).locator('[data-slot="host-readings"]');
	await expect(readings("host-ready")).toHaveAttribute("data-state", "ready");
	await expect(readings("host-ready")).toContainText("整机 CPU");
	await expect(readings("host-ready")).toContainText("18.5%");
	await expect(readings("host-ready")).toContainText("SFLY_HOME");
	await expect(readings("host-ready")).toContainText("快照");
	await expect(readings("host-partial")).toHaveAttribute("data-state", "partial");
	await expect(readings("host-partial")).toContainText("— 这轮没采到");
	await expect(readings("host-partial")).toContainText("采集问题");
	// 过期是独立的一维：读数完整（ready）也可能过期，不等于没有值。
	await expect(readings("host-stale")).toHaveAttribute("data-state", "ready");
	await expect(readings("host-stale")).toHaveAttribute("data-stale", "true");
	await expect(readings("host-stale")).toContainText("已过期");
	await expect(readings("host-never")).toHaveAttribute("data-state", "never");
	await expect(readings("host-never")).toContainText("还没有收到过快照");
	// 槽位格里这一次尝试的占用。
	await expect(page.getByRole("region", { name: "host-ready", exact: true })).toContainText(
		"整机 CPU 12.5% · 96.0 MB · 3 个进程",
	);
	// 运行编号是随机的。
	await expect(page).toHaveScreenshot("agents-host.png", {
		mask: [page.getByText(run.slice(0, 8))],
	});

	// 最小支持宽度 1280×800。
	await page.setViewportSize({ width: 1280, height: 800 });
	await expect(page).toHaveScreenshot("agents-host-1280.png", {
		mask: [page.getByText(run.slice(0, 8))],
	});
});

test("Agent 列表：版本不一致与更新状态", async ({ page, connectAgent }) => {
	await connectAgent({
		name: "agent-current",
		os: "linux",
		arch: "x86_64",
		peer: { port: 50052, listenError: "端口 50052 已被占用" },
	});
	const states = [
		["agent-old", { state: AgentUpdateState.NONE }],
		["agent-waiting", { state: AgentUpdateState.WAITING_FOR_TASKS, remainingTasks: 2 }],
		[
			"agent-manual",
			{
				state: AgentUpdateState.MANUAL_UPGRADE_REQUIRED,
				reason:
					"Agent 二进制 /usr/local/bin/sfly-agent 不在 /home/qa/.sfly/bin 下（只更新安装脚本安装的 Agent）",
			},
		],
		["agent-failed", { state: AgentUpdateState.FAILED, reason: "sha256 不匹配" }],
	] as const;
	for (const [name, update] of states) {
		const agent = await connectAgent({ name, agentVersion: "0.0.9", os: "linux", arch: "x86_64" });
		agent.send({ case: "heartbeat", value: { runningTasks: [], update } });
		await agent.sync();
	}

	// 默认桌面视口 1920×1080：五个机架两列排三行（包括头部放不下时换行的那一台），一屏放下。
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/agents");
	await expect(page.getByRole("region", { name: "agent-failed", exact: true })).toContainText(
		"更新失败",
	);
	await expect(page).toHaveScreenshot("agents-update.png");
});

test("Agent 列表：凭据种类和停用（Agent 自己的凭据、共享令牌、没有凭据、已停用）", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const helloFor = (name: string) => ({ name, os: "linux", arch: "x86_64", slots: 2 });
	const shared = await connectAgent(helloFor("agent-shared"));
	const none = await connectAgent(helloFor("agent-none"));
	await connectAgent(helloFor("agent-own"));
	await connectAgent(helloFor("agent-stopped"));
	// 共享令牌和没有凭据在 #848 起连不上，只能造升级前留下的离线记录；截图里它们因此是离线状态。
	await setAuthKind(controlPlane, shared, helloFor("agent-shared"), "shared");
	await setAuthKind(controlPlane, none, helloFor("agent-none"), "none");
	clock.advance(90_000);
	await setAgentDisabled(controlPlane, "agent-stopped", true);

	// 四个机架在默认桌面视口 1920×1080 下两列排成两行：只有深色主题，没有浅色。
	await page.setViewportSize({ width: 1920, height: 1080 });
	await page.goto("/agents");
	await expect(page.getByRole("region", { name: "agent-stopped", exact: true })).toContainText(
		"已停用",
	);
	await expect(page.getByRole("region", { name: "agent-none", exact: true })).toContainText(
		"没有凭据",
	);
	// 两列两行：同一行两台顶边对齐、第二行在第一行下方且同列左缘对齐（8 台以内两列网格，不换列）。
	const boxOf = (name: string) => page.getByRole("region", { name, exact: true }).boundingBox();
	const [noneBox, ownBox, sharedBox, stoppedBox] = await Promise.all([
		boxOf("agent-none"),
		boxOf("agent-own"),
		boxOf("agent-shared"),
		boxOf("agent-stopped"),
	]);
	expect(Math.round(ownBox?.y ?? -1)).toBe(Math.round(noneBox?.y ?? -2));
	expect(ownBox?.x ?? 0).toBeGreaterThan(noneBox?.x ?? 0);
	expect(Math.round(stoppedBox?.y ?? -1)).toBe(Math.round(sharedBox?.y ?? -2));
	expect(sharedBox?.y ?? 0).toBeGreaterThan(noneBox?.y ?? 0);
	expect(Math.round(sharedBox?.x ?? -1)).toBe(Math.round(noneBox?.x ?? -2));
	expect(Math.round(stoppedBox?.x ?? -1)).toBe(Math.round(ownBox?.x ?? -2));
	await expect(page).toHaveScreenshot("agents-credentials.png");
});

// Agent 的凭据弹窗、停用和恢复的确认（#492 D）：登录的项目管理员才看得到按钮。应用只有深色主题，没有浅色基线；
// 「窄屏」是最小支持宽度 1280。凭据的前缀和原值是随机的，遮住。

test.describe("Agent 凭据和停用", () => {
	test.use({
		controlPlaneOptions: {
			version: "1.2.3",
			minAgentVersion: "0.0.0",
			publicHttpUrl: "http://sfly.internal:8080",
		},
	});
	const dialog = (page: Page) => page.getByRole("dialog");
	/** 弹窗整个在视口里，弹窗和它的主体都没有横向滚动（我看不到基线图，版面靠这个量）。 */
	async function fits(page: Page) {
		const viewport = page.viewportSize();
		const box = await dialog(page).boundingBox();
		expect(box).not.toBeNull();
		expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
		expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(viewport?.width ?? 0);
		expect(box?.y ?? -1).toBeGreaterThanOrEqual(0);
		expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(viewport?.height ?? 0);
		// 弹窗、主体、表格、命令块里的 `pre`（整条安装命令折行显示，不横向滚动）都没有撑出横向滚动。
		const overflow = await dialog(page).evaluate((el) =>
			[
				el,
				...el.querySelectorAll('[data-slot="dialog-body"], table, [data-slot="code-block"] pre'),
			].some((node) => node.scrollWidth > node.clientWidth + 1),
		);
		expect(overflow, "弹窗里有东西撑出了横向滚动").toBe(false);
	}
	const secretMasks = (page: Page) => [
		page.locator('[data-slot="credential-prefix"]'),
		page.locator("[data-issued-credential]"),
	];
	/** 管理员登录、一台 agent-a 连着，打开 Agent 页。 */
	async function openAdmin(
		page: Page,
		context: Parameters<typeof signInAsAdmin>[0],
		controlPlane: E2eFixtures["controlPlane"],
		connectAgent: E2eFixtures["connectAgent"],
	) {
		await signInAsAdmin(context, controlPlane);
		const agent = await connectAgent({ name: "agent-a", agentVersion: "1.2.3", slots: 2 });
		await page.setViewportSize({ width: 1920, height: 1080 });
		await page.goto("/agents");
		await expect(page.getByRole("region", { name: "agent-a", exact: true })).toBeVisible();
		return agent;
	}

	test("Agent 页：管理员看到页头的「接入 Agent」（弹窗里有「为新 Agent 签发凭据」）和机架上的「凭据」「停用」", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		await openAdmin(page, context, controlPlane, connectAgent);
		// 04-E：页头唯一主按钮是「接入 Agent」，机架上有「凭据」「停用」。
		await expect(page.getByRole("button", { name: "接入 Agent" })).toBeVisible();
		await expect(page.getByRole("button", { name: "agent-a 的凭据" })).toBeVisible();
		await expect(page.getByRole("button", { name: "停用 agent-a" })).toBeVisible();
		await page.mouse.move(8, 8);
		await expect(page).toHaveScreenshot("agents-admin.png");
		// 「为新 Agent 签发凭据」在「接入 Agent」弹窗里。
		await page.getByRole("button", { name: "接入 Agent" }).click();
		await expect(dialog(page)).toContainText("接入一个新的 Agent");
		await expect(dialog(page).getByRole("button", { name: "为新 Agent 签发凭据" })).toBeVisible();
	});

	test("凭据弹窗：列表（一个用过的有效凭据、一个新的、一个已吊销的）和轮换的三步", async ({
		page,
		context,
		controlPlane,
		connectAgent,
		clock,
	}) => {
		await openAdmin(page, context, controlPlane, connectAgent);
		await page.getByRole("button", { name: "agent-a 的凭据" }).click();
		clock.advance(3_600_000);
		await dialog(page).getByRole("button", { name: "签发新凭据" }).click();
		await dialog(page).getByRole("button", { name: "我已保存，完成" }).click();
		clock.advance(3_600_000);
		await dialog(page).getByRole("button", { name: "签发新凭据" }).click();
		await dialog(page).getByRole("button", { name: "我已保存，完成" }).click();
		// 最老的那个吊销掉。
		const rows = dialog(page).locator("[data-credential-state]");
		await expect(rows).toHaveCount(3);
		await rows.nth(2).getByRole("button", { name: /^吊销/ }).click();
		await dialog(page).getByRole("button", { name: "吊销", exact: true }).click();
		await expect(rows.nth(2)).toHaveAttribute("data-credential-state", "revoked");
		await expect(dialog(page).locator('[data-slot="rotate-guide"]')).toBeVisible();
		// 吊销成功的通知（2.6 秒后消失）不进基线。
		await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 10_000 });
		await fits(page);
		await page.mouse.move(8, 8);
		await expect(page).toHaveScreenshot("agent-credentials-list.png", { mask: secretMasks(page) });
	});

	test("凭据弹窗：这个名字还没有签发过凭据（空状态）", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		await openAdmin(page, context, controlPlane, connectAgent);
		await clearCredentials(controlPlane, "agent-a");
		await page.getByRole("button", { name: "agent-a 的凭据" }).click();
		await expect(dialog(page)).toContainText("这个名字还没有签发过凭据");
		await fits(page);
		await page.mouse.move(8, 8);
		await expect(page).toHaveScreenshot("agent-credentials-empty.png");
	});

	test("凭据弹窗：刚签发，显示一次的原值、写好名字的安装命令、换掉已装好的 Agent 的凭据的几步", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		await openAdmin(page, context, controlPlane, connectAgent);
		await page.getByRole("button", { name: "agent-a 的凭据" }).click();
		await dialog(page).getByRole("button", { name: "签发新凭据" }).click();
		await expect(dialog(page)).toContainText("的凭据已签发");
		await fits(page);
		await page.mouse.move(8, 8);
		await expect(page).toHaveScreenshot("agent-credentials-issued.png", {
			mask: secretMasks(page),
		});
	});

	test("凭据弹窗：刚签发（最小支持宽度 1280）：原值、命令、步骤都在弹窗里，没有横向滚动", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		await openAdmin(page, context, controlPlane, connectAgent);
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.getByRole("button", { name: "agent-a 的凭据" }).click();
		await dialog(page).getByRole("button", { name: "签发新凭据" }).click();
		await expect(dialog(page)).toContainText("的凭据已签发");
		// 弹窗在视口里，内容不撑出横向滚动，原值输入框够宽（能看见前面一大段）。
		const box = await dialog(page).boundingBox();
		expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= 1280).toBe(true);
		expect(await dialog(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		const input = await dialog(page).locator("[data-issued-credential]").boundingBox();
		expect(input?.width ?? 0).toBeGreaterThan(400);
		await fits(page);
		await page.mouse.move(8, 8);
		await expect(page).toHaveScreenshot("agent-credentials-issued-1280.png", {
			mask: secretMasks(page),
		});
	});

	test("凭据弹窗：吊销确认（只有一个有效凭据，多写一句后果）", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		await openAdmin(page, context, controlPlane, connectAgent);
		await page.getByRole("button", { name: "agent-a 的凭据" }).click();
		await dialog(page).getByRole("button", { name: /^吊销/ }).click();
		await expect(dialog(page).locator('[data-slot="revoke-only-active"]')).toBeVisible();
		await fits(page);
		await page.mouse.move(8, 8);
		await expect(page).toHaveScreenshot("agent-credentials-revoke.png", {
			mask: secretMasks(page),
		});
	});

	test("为新 Agent 签发凭据：名称表单和校验的提示", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		await openAdmin(page, context, controlPlane, connectAgent);
		await page.getByRole("button", { name: "接入 Agent" }).click();
		await dialog(page).getByRole("button", { name: "为新 Agent 签发凭据" }).click();
		await dialog(page).getByLabel("Agent 名称").fill("x".repeat(65));
		await dialog(page).getByRole("button", { name: "签发凭据" }).click();
		await expect(dialog(page)).toContainText("不能超过 64 个字符");
		// 校验失败后焦点会落在名称输入框，焦点环是否出现取决于浏览器对上次输入方式的判断；
		// 这张基线只录表单与校验提示，截图前先移走焦点，焦点环由 iris-a11y.spec.ts 覆盖。
		await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
		await fits(page);
		await page.mouse.move(8, 8);
		await expect(page).toHaveScreenshot("agent-credentials-new.png");
	});

	test("停用确认：断开连接、手上的任务按失联处理、停不下那台机器上正在跑的任务", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		const agent = await openAdmin(page, context, controlPlane, connectAgent);
		await publishPackage(controlPlane);
		const runId = await triggerRun(
			controlPlane,
			await createScenario(controlPlane, "巡检", scenarioUsing("agent-a")),
		);
		await agent.nextAssign();
		// 页面每 5 秒重新读一次 Agent 列表：读到这个任务占着槽位之后再打开确认框。
		await expect(page.getByRole("region", { name: "agent-a", exact: true })).toContainText(
			"1 / 2 占用",
			{ timeout: 15_000 },
		);
		await page.getByRole("button", { name: "停用 agent-a" }).click();
		await expect(dialog(page).locator('[data-slot="disable-running"]')).toContainText("1 个任务");
		await fits(page);
		await page.mouse.move(8, 8);
		// 弹窗后面机架里占着槽位的任务写着运行编号（随机的），遮住。
		await expect(page).toHaveScreenshot("agent-disable-confirm.png", {
			mask: [page.getByText(runId.slice(0, 8))],
		});
	});

	test("恢复确认", async ({ page, context, controlPlane, connectAgent }) => {
		await openAdmin(page, context, controlPlane, connectAgent);
		await setAgentDisabled(controlPlane, "agent-a", true);
		await page.getByRole("button", { name: "恢复 agent-a" }).click({ timeout: 15_000 });
		await expect(dialog(page)).toContainText("恢复之后这台 Agent 可以重新连接");
		await fits(page);
		await page.mouse.move(8, 8);
		await expect(page).toHaveScreenshot("agent-enable-confirm.png");
	});

	test("注销确认：不可恢复、名字释放、历史保留、手上的任务按失联处理", async ({
		page,
		context,
		controlPlane,
		connectAgent,
	}) => {
		const agent = await openAdmin(page, context, controlPlane, connectAgent);
		await publishPackage(controlPlane);
		const runId = await triggerRun(
			controlPlane,
			await createScenario(controlPlane, "巡检", scenarioUsing("agent-a")),
		);
		await agent.nextAssign();
		// 页面每 5 秒重新读一次 Agent 列表：读到这个任务占着槽位之后再打开确认框。
		await expect(page.getByRole("region", { name: "agent-a", exact: true })).toContainText(
			"1 / 2 占用",
			{ timeout: 15_000 },
		);
		await page.getByRole("button", { name: "注销 agent-a" }).click();
		await expect(dialog(page).locator('[data-slot="deregister-task"]')).toContainText("1 个任务");
		await fits(page);
		await page.mouse.move(8, 8);
		// 弹窗后面机架里占着槽位的任务写着运行编号（随机的），遮住。
		await expect(page).toHaveScreenshot("agent-deregister-confirm.png", {
			mask: [page.getByText(runId.slice(0, 8))],
		});
	});
});

test("Agent 列表：立即更新确认框", async ({ page, controlPlane, connectAgent }) => {
	await publishPackage(controlPlane);
	const current = await connectAgent({ name: "agent-linux", os: "linux", arch: "x86_64" });
	await triggerRun(
		controlPlane,
		await createScenario(controlPlane, "巡检", scenarioUsing("agent-linux")),
	);
	const held = await current.nextAssign();
	await current.disconnect();
	const old = await connectAgent({
		name: "agent-linux",
		agentVersion: "0.0.9",
		os: "linux",
		arch: "x86_64",
		runningTasks: [{ taskId: held.taskId, attempt: held.attempt, started: true }],
	});
	old.send({
		case: "heartbeat",
		value: {
			runningTasks: [],
			update: { state: AgentUpdateState.WAITING_FOR_TASKS, remainingTasks: 1 },
		},
	});
	await old.sync();

	await page.goto("/agents");
	await page.getByRole("button", { name: "立即更新" }).click();
	const dialog = page.getByRole("dialog", { name: "立即更新 agent-linux？" });
	await expect(dialog.getByRole("listitem")).toHaveCount(1);
	// 运行 ID 是随机的：确认框里和后面机架的槽位格里各有一处。
	await expect(page).toHaveScreenshot("agents-update-now.png", {
		mask: [page.getByText(held.runId.slice(0, 8))],
	});
});

test("Agent 列表为空", async ({ page }) => {
	await page.goto("/agents");
	const empty = page.getByRole("region", { name: "还没有 Agent 连接" });
	await expect(empty).toContainText("点页头的「接入 Agent」");
	// 0-Agent 空态里内联三步接入说明：第 1 步是带真实地址的注册命令，整页只有这一份命令。
	const panel = page.getByRole("region", { name: "接入一个新的 Agent" });
	await expect(panel).toContainText("http://sfly.example:8080/install.sh");
	await expect(panel.locator('[data-slot="connect-step"]')).toHaveCount(3);
	await expect(page.locator('[data-slot="code-block"]')).toHaveCount(1);
	await expect(page).toHaveScreenshot("agents-empty.png");
});

test("加载骨架", async ({ page }) => {
	await holdApi(page, "/projects/default/agents");
	await page.goto("/agents");
	await expect(page.getByRole("status", { name: "加载中" })).toBeVisible();
	await expect(page).toHaveScreenshot("agents-loading.png");
});

test("加载失败", async ({ page }) => {
	await failApi(page, "/projects/default/agents");
	await page.goto("/agents");
	await expect(page.getByRole("alert")).toBeVisible();
	await expect(page).toHaveScreenshot("agents-error.png");
});
