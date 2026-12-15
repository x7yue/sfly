// 切入点 A：产物预览（#460）——按内容认类型、服务端截断、只认登录用户。
// HTML 在这一刀里一律 415「不可预览，请下载」：能吐同源 HTML 的端点必须和它的隔离头一次进 dev（B）。
import {
	ARTIFACT_PREVIEW_CONTENT_TYPES,
	ARTIFACT_SIZE_HEADER,
	ARTIFACT_TRUNCATED_HEADER,
	artifactsApi,
} from "@sfly/schema";
import { afterEach, describe, expect, it } from "vitest";
import {
	decidePreview,
	PREVIEW_IMAGE_LIMIT_BYTES,
	PREVIEW_TEXT_LIMIT_BYTES,
	previewText,
} from "../src/artifacts/artifact-preview.js";
import { ApiClient } from "./support/api-client.js";
import { type AssignedTask, FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const DOC = {
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry" },
		{ id: "a", kind: "package", package: "stub", node: "echo" },
	],
	edges: [{ from: "entry", to: "a", kind: "chain" }],
	packages: { stub: "1.0.0" },
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
const WEBP = Buffer.concat([
	Buffer.from("RIFF", "latin1"),
	Buffer.from([0x1a, 0, 0, 0]),
	Buffer.from("WEBP", "latin1"),
]);

const encoded = (name: string) => name.split("/").map(encodeURIComponent).join("/");
const previewPath = (taskId: string, name: string) =>
	`/tasks/${taskId}/artifact-preview/${encoded(name)}`;
const downloadPath = (taskId: string, name: string) =>
	`/tasks/${taskId}/artifacts/${encoded(name)}`;

describe("产物预览", () => {
	let cp: TestControlPlane;
	let agent: FakeAgent;
	let task: AssignedTask;
	let agentAuth: Record<string, string>;

	afterEach(async () => {
		await agent?.disconnect();
		await cp?.close();
	});

	const setup = async (options: { artifactLimitBytes?: number } = {}) => {
		cp = await startTestControlPlane(options);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["text"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
		agentAuth = agent.auth;
		const api = new ApiClient(cp);
		await api.triggerOk(await api.orchestrationWith(DOC));
		task = await agent.nextAssign();
	};

	const upload = async (name: string, body: string | Buffer) => {
		const res = await fetch(`${task.artifactUploadUrl}${encoded(name)}`, {
			method: "PUT",
			headers: { ...agentAuth, "content-type": "application/octet-stream" },
			body,
		});
		expect(res.status, `上传 ${name}`).toBe(201);
	};

	/** 像浏览器一样（带登录 Cookie 之外的凭据由 cp.fetch 补）请求预览。 */
	const preview = (name: string, init: RequestInit = {}) =>
		cp.fetch(previewPath(task.taskId, name), init);

	const errorCode = async (res: Response) =>
		((await res.json()) as { error: { code: string; message: string } }).error;

	it("文本、JSON、CSV 按内容认类型，inline 返回，带上总大小和是否截断", async () => {
		await setup();
		await upload("notes.txt", "你好，世界\n第二行");
		await upload("data.json", '{"名称":"产物","items":[1,2,3]}');
		await upload("table.csv", "a,b\n1,2\n3,4\n");

		const cases: Array<[string, string, string]> = [
			["notes.txt", "你好，世界\n第二行", "text/plain; charset=utf-8"],
			["data.json", '{"名称":"产物","items":[1,2,3]}', "application/json; charset=utf-8"],
			["table.csv", "a,b\n1,2\n3,4\n", "text/csv; charset=utf-8"],
		];
		for (const [name, body, type] of cases) {
			const res = await preview(name);
			expect(res.status, name).toBe(200);
			expect(res.headers.get("content-type"), name).toBe(type);
			expect(await res.text(), name).toBe(body);
			expect(res.headers.get("content-disposition"), name).toMatch(/^inline;/);
			expect(res.headers.get("x-content-type-options"), name).toBe("nosniff");
			expect(res.headers.get(ARTIFACT_SIZE_HEADER), name).toBe(String(Buffer.byteLength(body)));
			expect(res.headers.get(ARTIFACT_TRUNCATED_HEADER), name).toBe("false");
			expect(ARTIFACT_PREVIEW_CONTENT_TYPES, name).toContain(type);
		}

		// 下载路径不变：还是 attachment、原始字节（inline 只在这个预览端点上）。
		const download = await cp.fetch(downloadPath(task.taskId, "notes.txt"));
		expect(download.headers.get("content-disposition")).toMatch(/^attachment;/);
		expect(await download.text()).toBe("你好，世界\n第二行");
	});

	it("四种图片按内容认出来，原样返回整份文件", async () => {
		await setup();
		const images: Array<[string, Buffer, string]> = [
			["a.dat", PNG, "image/png"],
			["b.dat", JPEG, "image/jpeg"],
			["c.dat", GIF, "image/gif"],
			["d.dat", WEBP, "image/webp"],
		];
		for (const [name, body] of images) await upload(name, body);

		for (const [name, body, type] of images) {
			const res = await preview(name);
			expect(res.status, name).toBe(200);
			expect(res.headers.get("content-type"), name).toBe(type);
			expect(res.headers.get(ARTIFACT_SIZE_HEADER), name).toBe(String(body.length));
			expect(res.headers.get(ARTIFACT_TRUNCATED_HEADER), name).toBe("false");
			expect(Buffer.from(await res.arrayBuffer()), name).toEqual(body);
		}
	});

	// 柒月的要求：扩展名只当提示，四条都要有单测。
	it("扩展名只是提示：.txt 装 PNG、.png 装文本、.json 装 CSV 都按内容认", async () => {
		await setup();
		await upload("假装是文本.txt", PNG);
		await upload("假装是图片.png", "这是纯文本，不是图");
		await upload("假装是 JSON.json", "名称,数量\n苹果,3\n香蕉,5\n");

		const asImage = await preview("假装是文本.txt");
		expect(asImage.headers.get("content-type")).toBe("image/png");
		expect(Buffer.from(await asImage.arrayBuffer())).toEqual(PNG);

		const asText = await preview("假装是图片.png");
		expect(asText.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(await asText.text()).toBe("这是纯文本，不是图");

		const asCsv = await preview("假装是 JSON.json");
		expect(asCsv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
	});

	it("不合法的 UTF-8、含 NUL 的二进制都是 415 不可预览", async () => {
		await setup();
		await upload("损坏的文本.txt", Buffer.from([0xff, 0xfe, 0x41, 0xff]));
		await upload("二进制.dat", Buffer.from([0x41, 0x00, 0x42, 0x43]));

		for (const name of ["损坏的文本.txt", "二进制.dat"]) {
			const res = await preview(name);
			expect(res.status, name).toBe(415);
			expect(await errorCode(res), name).toMatchObject({ code: "not_previewable" });
		}
	});

	// #460 B：HTML 以内联页面的方式给出，靠响应头把它隔离在不透明来源里；下载照旧按附件。
	it("HTML 按页面预览：inline、nosniff、沙箱 CSP，且没有 allow-same-origin", async () => {
		await setup();
		const html = "<!doctype html><html><body><script>alert(1)</script></body></html>";
		await upload("页面.html", html);
		await upload("改了名的页面.txt", html);
		await upload("没有 doctype.txt", "<html><head></head><body>hi</body></html>");

		for (const [name, body] of [
			["页面.html", html],
			["改了名的页面.txt", html],
			["没有 doctype.txt", "<html><head></head><body>hi</body></html>"],
		] as const) {
			const res = await preview(name);
			expect(res.status, name).toBe(200);
			expect(res.headers.get("content-type"), name).toBe("text/html; charset=utf-8");
			expect(res.headers.get("content-disposition"), name).toMatch(/^inline;/);
			expect(res.headers.get("x-content-type-options"), name).toBe("nosniff");
			expect(await res.text(), name).toBe(body);
		}
	});

	it("预览响应的 CSP 把页面关在不透明来源里，表单和 base 都不许用", async () => {
		await setup();
		await upload("页面.html", "<!doctype html><p>报告</p>");

		const res = await preview("页面.html");
		const csp = res.headers.get("content-security-policy") ?? "";
		expect(csp).toContain("sandbox allow-scripts");
		expect(csp).not.toContain("allow-same-origin");
		expect(csp).toContain("default-src 'none'");
		expect(csp).toContain("script-src 'unsafe-inline'");
		expect(csp).toContain("style-src 'unsafe-inline'");
		expect(csp).toContain("img-src data:");
		expect(csp).toContain("font-src data:");
		expect(csp).toContain("form-action 'none'");
		expect(csp).toContain("base-uri 'none'");
	});

	it("超过文本上限的 HTML 不截断，415 提示下载", async () => {
		await setup();
		const big = `<!doctype html><p>${"x".repeat(PREVIEW_TEXT_LIMIT_BYTES)}</p>`;
		await upload("大页面.html", big);

		const res = await preview("大页面.html");
		expect(res.status).toBe(415);
		const error = await errorCode(res);
		expect(error).toMatchObject({ code: "not_previewable" });
		expect(error.message).toContain("下载");
	});

	it("看起来像但不是 HTML 的文本照常按文本预览", async () => {
		await setup();
		await upload("爱心.txt", "<3 这不是标签");
		const res = await preview("爱心.txt");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
	});

	it("CSV 试探保守：有一行字段数不同就退回纯文本", async () => {
		await setup();
		await upload("不齐.csv", "a,b\n1\n3,4\n");
		await upload("两行.csv", "a,b\n1,2\n");
		await upload("引号.csv", '名称,备注\n"苹果,红富士","很甜"\n"香蕉","普通"\n');

		expect((await preview("不齐.csv")).headers.get("content-type")).toBe(
			"text/plain; charset=utf-8",
		);
		// 两行的判断太容易把散文当成表格：按文本显示。
		expect((await preview("两行.csv")).headers.get("content-type")).toBe(
			"text/plain; charset=utf-8",
		);
		expect((await preview("引号.csv")).headers.get("content-type")).toBe("text/csv; charset=utf-8");
	});

	it("超过上限的文本在服务端截断，尾部停在完整的字符上", async () => {
		await setup();
		// 上限减一后接一个三字节的汉字：按字节截断会把它切成一半，预览要退回到完整字符。
		const body = `${"a".repeat(PREVIEW_TEXT_LIMIT_BYTES - 1)}中尾巴`;
		await upload("long.txt", body);

		const res = await preview("long.txt");
		expect(res.status).toBe(200);
		expect(res.headers.get(ARTIFACT_SIZE_HEADER)).toBe(String(Buffer.byteLength(body)));
		expect(res.headers.get(ARTIFACT_TRUNCATED_HEADER)).toBe("true");
		const shown = await res.text();
		expect(shown).toBe("a".repeat(PREVIEW_TEXT_LIMIT_BYTES - 1));
		expect(shown.endsWith("a")).toBe(true);
	});

	it("正好卡在上限的文件不算截断", async () => {
		await setup();
		const body = "a".repeat(PREVIEW_TEXT_LIMIT_BYTES);
		await upload("exact.txt", body);
		const res = await preview("exact.txt");
		expect(res.status).toBe(200);
		expect(res.headers.get(ARTIFACT_TRUNCATED_HEADER)).toBe("false");
		expect((await res.text()).length).toBe(PREVIEW_TEXT_LIMIT_BYTES);
	});

	it("空文件按空文本预览", async () => {
		await setup();
		await upload("empty.txt", "");
		const res = await preview("empty.txt");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(res.headers.get(ARTIFACT_SIZE_HEADER)).toBe("0");
		expect(res.headers.get(ARTIFACT_TRUNCATED_HEADER)).toBe("false");
		expect(await res.text()).toBe("");
	});

	it("超过图片上限的图片不预览，提示下载", async () => {
		await setup({ artifactLimitBytes: PREVIEW_IMAGE_LIMIT_BYTES + 1024 * 1024 });
		const huge = Buffer.concat([PNG, Buffer.alloc(PREVIEW_IMAGE_LIMIT_BYTES + 1)]);
		await upload("huge.png", huge);
		const res = await preview("huge.png");
		expect(res.status).toBe(415);
		expect((await errorCode(res)).message).toContain("下载");
	});

	it("预览只认登录用户：没凭据 401，产物不存在 404", async () => {
		await setup();
		await upload("a.txt", "x");

		const anonymous = await fetch(`${cp.httpUrl}${previewPath(task.taskId, "a.txt")}`);
		expect(anonymous.status).toBe(401);

		const missing = await preview("没有这个.txt");
		expect(missing.status).toBe(404);
		expect((await errorCode(missing)).code).toBe("not_found");
	});

	it("契约里的 content-type 白名单和预览实际会返回的一致", async () => {
		expect([...artifactsApi.preview.contentTypes].sort()).toEqual(
			[...ARTIFACT_PREVIEW_CONTENT_TYPES].sort(),
		);
		expect(artifactsApi.preview.contentType).toBe(artifactsApi.preview.contentTypes[0]);
	});
});

describe("预览的判定（不起控制面）", () => {
	const head = (bytes: Buffer, size = bytes.length) => ({ head: bytes, size });

	it("文件比读到的头大时，尾部不完整的字符不算截断出的字符", () => {
		const limit = 8;
		const bytes = Buffer.from(`${"a".repeat(limit - 1)}中`, "utf8");
		expect(bytes.length).toBe(limit + 2);
		const result = previewText(bytes.subarray(0, limit), bytes.length);
		expect(result).toEqual({
			contentType: "text/plain; charset=utf-8",
			text: "a".repeat(limit - 1),
			truncated: true,
		});
	});

	it("四字节的字符被切开时同样退回到完整的字符", () => {
		const bytes = Buffer.from(`ab😀`, "utf8");
		const result = previewText(bytes.subarray(0, 4), bytes.length);
		expect(result?.text).toBe("ab");
		expect(result?.truncated).toBe(true);
	});

	it("非法 UTF-8 返回 undefined（调用方回 415）", () => {
		expect(previewText(Buffer.from([0xff, 0xfe]), 2)).toBeUndefined();
	});

	it("HTML 在判定里单列成页面", () => {
		const bytes = Buffer.from("  <!DOCTYPE html><p>x</p>");
		expect(decidePreview(head(bytes))).toEqual({
			previewable: true,
			contentType: "text/html; charset=utf-8",
			body: { kind: "html" },
		});
	});
});
