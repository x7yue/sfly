import type { Page } from "@playwright/test";
import { type E2eFixtures, expect, test } from "./fixtures";
import { openMonitor, runningScenario } from "./monitor-scenario";

// #460 B：运行监控「产物」页签里的预览——文本、JSON、CSV、图片直接看，HTML 关在沙箱里。

const panel = (page: Page) => page.getByRole("region", { name: "底部面板" });
const preview = (page: Page) => panel(page).getByRole("region", { name: "产物预览" });

const PNG = new Uint8Array(
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	),
);

/** 跑一次监控场景，像 Agent 一样上传产物（要 Agent 的凭据），打开「产物」页签。 */
async function openArtifacts(
	{
		controlPlane,
		connectAgent,
		clock,
	}: Pick<E2eFixtures, "controlPlane" | "connectAgent" | "clock">,
	fixturesPage: Page,
	uploads: Array<[string, string | Uint8Array]>,
) {
	const { runId, tasks, agent } = await runningScenario(controlPlane, connectAgent, clock);
	const taskId = tasks.probe?.taskId as string;
	for (const [name, body] of uploads) {
		const res = await controlPlane.fetch(`/tasks/${taskId}/artifacts/${name}`, {
			method: "PUT",
			headers: agent.auth,
			body: typeof body === "string" ? body : new Uint8Array(body).buffer,
		});
		expect(res.status, name).toBe(201);
	}
	await openMonitor(fixturesPage, clock, runId, "probe", "artifacts");
	return { taskId, runId };
}

test("产物预览：文本、JSON、CSV 按内容直接显示", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	await openArtifacts({ controlPlane, connectAgent, clock }, page, [
		["notes.txt", "你好，世界\n第二行"],
		["data.json", '{"名称":"产物","items":[1,2,3]}'],
		["表格.csv", "名称,数量\n苹果,3\n香蕉,5\n"],
	]);

	const cases: Array<[string, string]> = [
		["notes.txt", "你好，世界"],
		["data.json", '"items":[1,2,3]'],
		["表格.csv", "苹果,3"],
	];
	for (const [name, text] of cases) {
		await panel(page)
			.getByRole("button", { name: `预览 ${name}` })
			.click();
		await expect(preview(page), name).toContainText(name);
		await expect(preview(page).locator("pre"), name).toContainText(text);
	}
});

test("产物预览：图片按内容认出来并显示", async ({ page, controlPlane, connectAgent, clock }) => {
	await openArtifacts({ controlPlane, connectAgent, clock }, page, [["图.dat", PNG]]);

	await panel(page).getByRole("button", { name: "预览 图.dat" }).click();
	const img = preview(page).getByRole("img");
	await expect(img).toBeVisible();
	// 加载成功：地址里的图片真的解码出来了（不是坏图占位）。
	await expect
		.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
		.toBeGreaterThan(0);
});

test("产物预览：HTML 在沙箱 iframe 里显示，另有在新标签页打开", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const html = "<!doctype html><h1>运行摘要</h1><p>第二段</p>";
	const { taskId } = await openArtifacts({ controlPlane, connectAgent, clock }, page, [
		["页面.html", html],
	]);

	await panel(page).getByRole("button", { name: "预览 页面.html" }).click();
	const frame = page.frameLocator('iframe[title="页面.html 的预览"]');
	await expect(frame.getByRole("heading", { name: "运行摘要" })).toBeVisible();
	// 沙箱属性：脚本能跑，但不带 allow-same-origin。
	await expect(page.locator('iframe[title="页面.html 的预览"]')).toHaveAttribute(
		"sandbox",
		"allow-scripts",
	);
	const open = preview(page).getByRole("link", { name: "在新标签页打开 页面.html" });
	await expect(open).toHaveAttribute("target", "_blank");
	await expect(open).toHaveAttribute("rel", /noopener/);
	await expect(open).toHaveAttribute("href", new RegExp(`/api/tasks/${taskId}/artifact-preview/`));
	// 下载照旧在。
	await expect(panel(page).getByRole("link", { name: "下载 页面.html" })).toHaveAttribute(
		"href",
		`/api/tasks/${taskId}/artifacts/${encodeURIComponent("页面.html")}`,
	);
});

/**
 * 恶意样本：节点生成的 HTML 是不可信内容。它要做的事都记在自己的 DOM 里，
 * 断言看「事有没有发生」——请求有没有发出去、顶层窗口有没有被带走、Cookie 拿不拿得到。
 */
const MALICIOUS = `<!doctype html>
<meta charset="utf-8">
<title>恶意样本</title>
<h1 id="static">静态内容确实渲染了</h1>
<pre id="out">pending</pre>
<script>
const results = {};
const show = () => { document.getElementById("out").textContent = JSON.stringify(results); };
const record = (name, value) => { results[name] = value; show(); };
document.addEventListener("securitypolicyviolation", (event) => {
	record("csp_" + event.violatedDirective, "violated");
});
try { record("cookie", document.cookie || "empty"); } catch (error) { record("cookie", "error"); }
fetch("/api/__preview_probe__").then(
	() => record("fetch", "sent"),
	() => record("fetch", "blocked"),
);
const image = new Image();
image.onload = () => record("image", "loaded");
image.onerror = () => record("image", "blocked");
image.src = "https://example.invalid/x.png";
const form = document.createElement("form");
form.method = "post";
form.action = "/api/__preview_probe__";
document.body.append(form);
try { form.submit(); record("form", "submitted"); } catch (error) { record("form", "blocked"); }
try { top.location.href = "https://example.invalid/top"; record("top", "changed"); } catch (error) { record("top", "blocked"); }
try { record("parent", parent.document.body ? "read" : "empty"); } catch (error) { record("parent", "blocked"); }
</script>
`;

test("恶意 HTML：读不到 Cookie、请求发不出去、带不走顶层窗口", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const requests: string[] = [];
	page.on("request", (request) => requests.push(request.url()));
	const failures: string[] = [];
	page.on("requestfailed", (request) =>
		failures.push(`${request.url()} ${request.failure()?.errorText ?? ""}`),
	);
	const responses: string[] = [];
	page.on("response", (response) => responses.push(response.url()));
	const { runId } = await openArtifacts({ controlPlane, connectAgent, clock }, page, [
		["恶意.html", MALICIOUS],
	]);

	await panel(page).getByRole("button", { name: "预览 恶意.html" }).click();
	const frame = page.frameLocator('iframe[title="恶意.html 的预览"]');

	// ⑦ 先确认静态内容真的渲染了：不然「什么都不显示」也能让后面几条全绿。
	await expect(frame.getByRole("heading", { name: "静态内容确实渲染了" })).toBeVisible();
	await expect(frame.locator("#out")).toContainText('"parent"');
	const results = JSON.parse((await frame.locator("#out").textContent()) ?? "{}") as Record<
		string,
		string
	>;

	// ① 沙箱是不透明来源：document.cookie 要么是空的，要么直接抛错，读不到平台会话。
	expect(["empty", "error"], "Cookie").toContain(results.cookie);
	// ② fetch 被 CSP 挡：请求根本没发出去（只看 reject 不够）。
	expect(results.fetch).toBe("blocked");
	// ③ 外链图片不加载：img 报错，CSP 记下 img-src 的违规，没有一个响应回来。
	// Chromium 会先发 request 事件、再按 CSP 判定，所以只要它露过面，失败原因就必须是
	// Playwright 报的 "csp"（CSP 拦截）——不是连不上、不是 404。
	expect(results.image).toBe("blocked");
	expect(results["csp_img-src"]).toBe("violated");
	// ⑥ 同源的父页面文档拿不到。
	expect(results.parent).toBe("blocked");
	// ④⑤ 表单提交和跳转顶层窗口都没有发生：一条请求都没出去，顶层还是监控页。
	expect(requests.filter((url) => url.includes("__preview_probe__"))).toEqual([]);
	for (const url of requests.filter((url) => url.includes("example.invalid"))) {
		expect(failures, url).toContain(`${url} csp`);
	}
	expect(responses.filter((url) => url.includes("example.invalid"))).toEqual([]);
	expect(page.url()).toContain(`/runs/${runId}`);
});

test("产物预览：超过上限的 HTML 不截断，提示下载", async ({
	page,
	controlPlane,
	connectAgent,
	clock,
}) => {
	const big = `<!doctype html><p>${"x".repeat(300 * 1024)}</p>`;
	await openArtifacts({ controlPlane, connectAgent, clock }, page, [["大页面.html", big]]);

	await panel(page).getByRole("button", { name: "预览 大页面.html" }).click();
	await expect(preview(page)).toContainText("下载");
	await expect(preview(page).locator("pre")).toHaveCount(0);
});
