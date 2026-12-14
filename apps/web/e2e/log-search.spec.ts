import type { Page } from "@playwright/test";
import { type AssignedTask, LogLevel } from "../../server/test/support/fake-agent.js";
import { expect, test } from "./fixtures";
import { logLine, runningScenario } from "./monitor-scenario";

// 运行监控的日志面板按关键字搜索（#459）：匹配在控制面按打码之后的正文做（不区分大小写、纯子串），
// 面板只显示匹配的行；「/」把焦点放进搜索框，回车搜索、再回车下一处（更晚），Shift+回车上一处（更早），
// Esc 清除并回到开始搜索时的位置；匹配处高亮，行数写在搜索框旁边（已加载的几处里当前是第几处，更早的还没读回来时带「+」）。
// 搜索从末尾开始：列表本来就停在最新的行，提交后落在已加载的最新一处。

const panel = (page: Page) => page.getByRole("region", { name: "底部面板" });
const logsOf = (page: Page) => panel(page).getByRole("log", { name: "日志" });
const searchBox = (page: Page) => page.getByRole("textbox", { name: /搜索日志/ });
const count = (page: Page) => page.getByTestId("log-search-count");

const monitorUrl = (runId: string, query: Record<string, string>) =>
	`/runs/${runId}?${new URLSearchParams(query)}`;

/** 开始搜索时视口里的第一行（列表的停靠点）：清除搜索后回到它。 */
const anchorLine = async (logs: ReturnType<typeof logsOf>) => {
	const text = (await logs.locator('[role="button"][tabindex="0"]').textContent()) ?? "";
	const at = text.search(/(probe line|tick) \d+/);
	return text.slice(at);
};

test("斜杠聚焦搜索框，回车搜索：只显示匹配的行并高亮匹配的字，落在最新一处；Shift+回车往前、回车往后，Esc 清除并回到开始搜索时的位置", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	// probe 一共 40 行，只有第 5、12、30 行有关键字（第 30 行是大写，证明不区分大小写）。行多于一屏，列表停在末尾。
	agent.logs(
		tasks.probe as AssignedTask,
		Array.from({ length: 40 }, (_, i) => {
			const seq = i + 1;
			const text =
				seq === 5
					? "probe line 5 · need a needle here"
					: seq === 12
						? "probe line 12 · needle again"
						: seq === 30
							? "probe line 30 · NEEDLE 大写"
							: `probe line ${seq}`;
			return logLine(clock, seq, text, LogLevel.INFO, i * 100);
		}),
	);
	await agent.sync();

	await page.goto(monitorUrl(runId, { node: "probe", tab: "logs" }));
	const logs = logsOf(page);
	// 普通日志读出来了（列表默认跟随末尾：最后一行在视口里）。
	await expect(logs.getByRole("button", { name: /probe line 40/ })).toHaveCount(1);
	// 面板随日志到达从收起的高度展开，之后列表停在末尾（贴底不依赖面板此刻多高）。
	await expect
		.poll(() => logs.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
		.toBeLessThan(8);

	// 「/」把焦点放进搜索框（不需要先用鼠标点），面板同时展开；这时视口顶部那一行就是清除搜索后要回到的位置。
	await page.keyboard.press("/");
	await expect(searchBox(page)).toBeFocused();
	const anchor = await anchorLine(logs);
	await page.keyboard.type("needle");
	await page.keyboard.press("Enter");

	// 只显示匹配的三行；落在已加载的最新一处（第 30 行），匹配的字原样高亮（大写也匹配）。
	await expect(count(page)).toHaveText("3 / 3");
	await expect(logs.getByRole("button")).toHaveCount(3);
	const located = logs.locator("[data-located]");
	await expect(located).toHaveCount(1);
	await expect(located).toContainText("probe line 30");
	await expect(located).toBeInViewport();
	await expect(located.locator("mark[data-log-match]")).toHaveText("NEEDLE");

	// Shift+回车往前一处（第 12 行），再往前是第 5 行。
	await page.keyboard.press("Shift+Enter");
	await expect(count(page)).toHaveText("2 / 3");
	await expect(logs.locator("[data-located]")).toContainText("probe line 12");
	await expect(logs.locator("[data-located] mark[data-log-match]")).toHaveText("needle");
	await page.keyboard.press("Shift+Enter");
	await expect(count(page)).toHaveText("1 / 3");
	await expect(logs.locator("[data-located]")).toContainText("probe line 5");

	// 回车往后一处；到最后一处再回车回绕到第一处。
	await page.keyboard.press("Enter");
	await expect(count(page)).toHaveText("2 / 3");
	await page.keyboard.press("Enter");
	await expect(count(page)).toHaveText("3 / 3");
	await page.keyboard.press("Enter");
	await expect(count(page)).toHaveText("1 / 3");

	// Esc 清除搜索：换回普通日志，回到开始搜索时的位置，高亮消失。
	await page.keyboard.press("Escape");
	await expect(count(page)).toHaveCount(0);
	await expect(logs.locator("mark[data-log-match]")).toHaveCount(0);
	await expect(logs.getByRole("button", { name: new RegExp(anchor) })).toBeInViewport();
	// 恢复回去的那一行只滚到位、不标出来：搜索已清，没有「就在这里」那一行。
	await expect(logs.locator("[data-located]")).toHaveCount(0);

	// 搜索框还在：换个词，没有匹配时写明。
	await page.keyboard.type("zzz");
	await page.keyboard.press("Enter");
	await expect(count(page)).toHaveText("没有匹配");
	await page.keyboard.press("Escape");
	await expect(count(page)).toHaveCount(0);
});

test("匹配多于一页：计数带「+」，读回更早的匹配后这一处不跟着变，继续往前翻", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const { runId, agent, tasks } = await runningScenario(controlPlane, connectAgent, clock);
	// 400 行都有关键字：一页 300 行，更早的 100 处要往前读才回来。
	agent.logs(
		tasks.probe as AssignedTask,
		Array.from({ length: 400 }, (_, i) =>
			logLine(clock, i + 1, `tick ${i + 1}`, LogLevel.INFO, i * 10),
		),
	);
	await agent.sync();

	await page.goto(monitorUrl(runId, { node: "probe", tab: "logs" }));
	const logs = logsOf(page);
	await expect(logs.getByRole("button", { name: /tick 400/ })).toHaveCount(1);

	await page.keyboard.press("/");
	await expect(searchBox(page)).toBeFocused();
	const anchor = await anchorLine(logs);
	await page.keyboard.type("tick");
	await page.keyboard.press("Enter");

	// 落在最新的一处（第 400 行）；「+」表示前面还有更早的匹配没读回来。
	await expect(count(page)).toHaveText("300 / 300+");
	await expect(logs.locator("[data-located]")).toContainText("tick 400");

	// 往前翻一格是第 399 行，回车上回到第 400 行。
	await page.keyboard.press("Shift+Enter");
	await expect(count(page)).toHaveText("299 / 300+");
	await expect(logs.locator("[data-located]")).toContainText("tick 399");
	await page.keyboard.press("Enter");
	await expect(count(page)).toHaveText("300 / 300+");

	// 列表顶部照常提供读取更早的入口（搜索时也不隐藏）。这里不点它：列表停在底部时它在视口外，
	// 点之前的 scrollIntoView 会先触发滚动、自动加载更早的匹配，入口随即卸载，那次点击永远等不到。
	// 改为检查入口在，然后把列表滚到顶部，等更早的 100 处真的读回来（计数从 300+ 变成 400 处里的第 400 处；
	// 当前这一处还是第 400 行，只是列表停在顶部，它这时不在渲染范围里）。
	const older = logs.getByRole("button", { name: /加载更早的日志/ });
	await expect(older).toBeVisible();
	await expect(async () => {
		await logs.evaluate((el) => {
			el.scrollTop = 0;
		});
		await expect(count(page)).toHaveText("400 / 400", { timeout: 1_000 });
	}).toPass();

	// 回到键盘上继续往前翻：从第 400 行往前是第 399 行。先把焦点移出搜索框（滚列表不会动焦点，
	// 而「/」在输入框里只会打出一个字符），再用「/」回到搜索框。
	await searchBox(page).blur();
	await page.keyboard.press("/");
	await expect(searchBox(page)).toBeFocused();
	await page.keyboard.press("Shift+Enter");
	await expect(count(page)).toHaveText("399 / 400");
	await expect(logs.locator("[data-located]")).toContainText("tick 399");

	// 清除搜索回到末尾。
	await page.keyboard.press("Escape");
	await expect(count(page)).toHaveCount(0);
	await expect(logs.getByRole("button", { name: new RegExp(anchor) })).toBeInViewport();
});
