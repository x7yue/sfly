import type { ReadStream } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { posix } from "node:path";
import type { Readable } from "node:stream";
import {
	AGENT_MODIFIED_MS_HEADER,
	ARTIFACT_SIZE_HEADER,
	ARTIFACT_TRUNCATED_HEADER,
	artifactsApi,
} from "@sfly/schema";
import type { FastifyInstance } from "fastify";
import { recordableAgentTimeMs } from "../agents/agent-clock.js";
import {
	decidePreview,
	PREVIEW_IMAGE_LIMIT_BYTES,
	PREVIEW_TEXT_LIMIT_BYTES,
} from "../artifacts/artifact-preview.js";
import { type ArtifactRow, type ArtifactStore, artifactUrl } from "../artifacts/artifact-store.js";
import { isUuid } from "../util/uuid.js";
import { attachment, inline } from "./content-disposition.js";
import { contractDownload, contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

/**
 * 产物（#18；契约见 @sfly/schema 的 artifactsApi）：
 *
 * | 方法 | 路径 | 说明 |
 * |---|---|---|
 * | PUT | `/tasks/:id/artifacts/<name>` | Agent 上传（请求体是文件内容）；配置了注册令牌时需要 `Authorization: Bearer <token>`；`x-sfly-agent-modified-ms` 头是文件在 Agent 上的修改时间，可以不带。201 → 产物 |
 * | GET | `/tasks/:id/artifacts` | `{ task_id, artifacts: [{name, size, sha256, created_at, agent_modified_at, url}], expired }`（契约：artifactsApi.list） |
 * | GET | `/tasks/:id/artifacts/<name>` | 下载（attachment）；运行已过保留期被清理时 410 `expired` |
 * | GET | `/tasks/:id/artifact-preview/<name>` | 预览（inline）：文本、JSON、CSV、图片，按内容认类型；不可预览的 415 `not_previewable`；运行已过保留期被清理时 410 `expired` |
 *
 * `<name>` 是产物目录内的相对路径，每个路径段单独百分号编码。`url` 是对 Agent 可见的完整下载地址，
 * 与 SDK `ctx.artifacts.save()` 返回、节点写进输出里的引用相同。
 */
/**
 * 上传请求头里的 Agent 修改时间（Unix 毫秒）。它是被测机器上的事实，不拿控制面时间检查范围（ADR 0018），
 * 超出能记录的范围时记成边界值（{@link recordableAgentTimeMs}）；没带（旧版本 Agent）或不是整数时为 null。
 * 上传都照常成功。
 */
function agentModifiedAt(header: string | string[] | undefined): Date | null {
	if (typeof header !== "string" || !/^-?\d+$/.test(header)) return null;
	return new Date(recordableAgentTimeMs(Number(header)));
}

/** 请求声明的请求体长度（Content-Length）；没带或不是整数时为 undefined（分块传输等）。 */
function declaredLength(header: string | string[] | undefined): number | undefined {
	if (typeof header !== "string" || !/^\d+$/.test(header)) return undefined;
	const length = Number(header);
	return Number.isSafeInteger(length) ? length : undefined;
}

export function registerArtifactRoutes(
	app: FastifyInstance,
	deps: { artifacts: ArtifactStore; publicHttpUrl: () => string },
): void {
	const view = (a: ArtifactRow) => ({
		name: a.name,
		size: a.size,
		sha256: a.sha256,
		created_at: a.createdAt.toISOString(),
		agent_modified_at: a.agentModifiedAt?.toISOString() ?? null,
		url: artifactUrl(deps.publicHttpUrl(), a.taskId, a.name),
	});

	// 上传在独立的作用域里：请求体不解析，按原始的字节流写到磁盘（不受全局 bodyLimit 限制，大小由 ArtifactStore 控制）。
	// **不管 `Content-Type` 写的是什么**都按字节流收（#665）：框架自带的 `text/plain` 和 JSON 解析器会在到达存储之前把请求体读成字符串
	// 或对象（按字符数记大小、按重新编码后的字节存，非法的 UTF-8 变成替换字符；JSON 是对象或数时回 500，`null` 存成空文件），
	// 所以把它们和别的解析器都去掉，只留这一个「原样交出字节流」的（`removeAllContentTypeParsers`）；钩子再把请求里**带了的**
	// `Content-Type`（不管写的是什么）在解析之前一律改成字节流：写得不成样子的（框架在解析之前就回 415）也一样放行。
	// 两道各有各的用：单独去掉解析器这一道行为不变（钩子已经让所有请求落到 `*`），留着它是把意图写在代码里、钩子以后被改窄时还能兜住；
	// 去掉钩子则写得不成样子的 `Content-Type` 回到 415。`Content-Type` 对上传没有意义，内容是什么就存什么。
	app.register(async (scope) => {
		scope.removeAllContentTypeParsers();
		scope.addContentTypeParser("*", (_request, payload, done) => done(null, payload));
		scope.addHook("onRequest", async (request) => {
			if (request.raw.headers["content-type"] !== undefined) {
				request.raw.headers["content-type"] = "application/octet-stream";
			}
		});
		contractRoute(scope, artifactsApi.upload, async ({ params }, reply, request) => {
			// 谁能上传由访问检查定：Agent 凭据（派给这台 Agent 的任务），或者过渡窗口里以旧方式连接的 Agent 的任务（#494）。
			const taskId = params.id;
			if (!isUuid(taskId)) {
				request.raw.resume();
				return sendError(reply, 404, "not_found", "task not found");
			}
			const body = (request.body as Readable | undefined) ?? request.raw;
			const outcome = await deps.artifacts.save(
				taskId,
				params["*"],
				body,
				agentModifiedAt(request.headers[AGENT_MODIFIED_MS_HEADER]),
				declaredLength(request.headers["content-length"]),
			);
			if (!outcome.ok) {
				// 按声明的长度在读请求体之前就拒绝的：不把几百 MB 的请求体读完，回了响应就关掉连接。
				if (outcome.unread) reply.header("connection", "close");
				else body.resume();
				return sendError(reply, outcome.status, outcome.code, outcome.message);
			}
			reply.code(201);
			return view(outcome.artifact);
		});
	});

	contractRoute(app, artifactsApi.list, async ({ params }, reply) => {
		const found = isUuid(params.id) ? await deps.artifacts.list(params.id) : undefined;
		if (!found) return sendError(reply, 404, "not_found", "task not found");
		return { task_id: params.id, artifacts: found.artifacts.map(view), expired: found.expired };
	});

	contractDownload(app, artifactsApi.download, async ({ params }, reply) => {
		const taskId = params.id;
		const found = isUuid(taskId) ? await deps.artifacts.get(taskId, params["*"]) : undefined;
		if (found === "expired") {
			return sendError(reply, 410, "expired", "artifacts of this run were removed after retention");
		}
		if (!found) return sendError(reply, 404, "not_found", "artifact not found");
		const opened = await openArtifact(deps.artifacts, found);
		if (opened === "expired") {
			return sendError(reply, 410, "expired", "artifacts of this run were removed after retention");
		}
		if (!opened) return sendError(reply, 404, "not_found", "artifact not found");
		// 响应接过流之前出错：关掉流和文件；接过之后由框架管。
		let stream: ReadStream | undefined;
		try {
			reply
				.header("content-type", artifactsApi.download.contentType)
				.header("content-length", opened.record.size)
				.header("content-disposition", attachment(posix.basename(opened.record.name)));
			stream = opened.file.createReadStream();
			return reply.send(stream);
		} catch (error) {
			stream?.destroy();
			await opened.file.close().catch(() => undefined);
			throw error;
		}
	});

	// 预览（#460 A）：按内容认类型（artifact-preview.ts），文本超过上限时在服务端截断到完整的字符，
	// 图片整个返回；HTML 和其他二进制 415 `not_previewable`（HTML 连同隔离头另起一刀，#460 B）。
	// 越界校验、项目归属和登录用户与下载同一条路（`ArtifactStore.get` + 访问检查）。
	contractDownload(app, artifactsApi.preview, async ({ params }, reply) => {
		const taskId = params.id;
		const found = isUuid(taskId) ? await deps.artifacts.get(taskId, params["*"]) : undefined;
		if (found === "expired") {
			return sendError(reply, 410, "expired", "artifacts of this run were removed after retention");
		}
		if (!found) return sendError(reply, 404, "not_found", "artifact not found");
		const opened = await openArtifact(deps.artifacts, found);
		if (opened === "expired") {
			return sendError(reply, 410, "expired", "artifacts of this run were removed after retention");
		}
		if (!opened) return sendError(reply, 404, "not_found", "artifact not found");
		const { record, file } = opened;
		let stream: ReadStream | undefined;
		try {
			// 最多读文本上限这么多：再多的部分对预览没有意义（截断在完整的字符上）。
			const headLength = Math.min(record.size, PREVIEW_TEXT_LIMIT_BYTES);
			const head = Buffer.alloc(headLength);
			let read = 0;
			while (read < headLength) {
				const { bytesRead } = await file.read(head, read, headLength - read, read);
				if (bytesRead === 0) break;
				read += bytesRead;
			}
			const decision = decidePreview({ head: head.subarray(0, read), size: record.size });
			reply
				.header("x-content-type-options", "nosniff")
				.header("content-security-policy", PREVIEW_CSP)
				.header("cache-control", "no-store")
				.header(ARTIFACT_SIZE_HEADER, String(record.size));
			if (!decision.previewable) {
				await file.close();
				const message = notPreviewableMessage(decision.reason, record.size);
				return sendError(reply, 415, "not_previewable", message);
			}
			reply
				.header("content-type", decision.contentType)
				.header("content-disposition", inline(posix.basename(record.name)))
				.header(
					ARTIFACT_TRUNCATED_HEADER,
					decision.body.kind === "text" && decision.body.truncated ? "true" : "false",
				);
			if (decision.body.kind === "text") {
				const text = decision.body.text;
				await file.close();
				reply.header("content-length", Buffer.byteLength(text));
				return reply.send(text);
			}
			reply.header("content-length", record.size);
			stream = file.createReadStream({ start: 0 });
			return reply.send(stream);
		} catch (error) {
			stream?.destroy();
			await file.close().catch(() => undefined);
			throw error;
		}
	});
}

/**
 * 预览响应的沙箱：产物（尤其 HTML）是不可信内容，不能借打开它的人的登录态调平台接口。
 *
 * `sandbox allow-scripts` 让页面在**不透明来源**里运行：脚本能跑（节点生成的报告要它），
 * 但没有 `allow-same-origin` 就拿不到平台的 Cookie、storage 和同源接口。其余几条把外部资源、
 * 表单提交和 `<base>` 改写也一并关掉；需要的数据要么内联、要么 `data:`。图片和文本的响应也带着它，
 * 这个端点的任何响应都不会比这更宽。
 */
const PREVIEW_CSP = [
	"sandbox allow-scripts",
	"default-src 'none'",
	"script-src 'unsafe-inline'",
	"style-src 'unsafe-inline'",
	"img-src data:",
	"font-src data:",
	"form-action 'none'",
	"base-uri 'none'",
].join("; ");

/** 不可预览时的说明：都提示用下载看原文。 */
function notPreviewableMessage(
	reason: "binary" | "image_too_large" | "html_too_large",
	size: number,
): string {
	switch (reason) {
		case "html_too_large":
			return `HTML 太大（${size} 字节，预览上限 ${PREVIEW_TEXT_LIMIT_BYTES} 字节），不能截断预览，请下载后查看`;
		case "image_too_large":
			return `图片太大（${size} 字节，预览上限 ${PREVIEW_IMAGE_LIMIT_BYTES} 字节），不能在内置预览里打开，请下载后查看`;
		default:
			return "这个产物不是文本或图片，不能预览，请下载后查看";
	}
}

/** 打开产物的文件；产物刚被新上传覆盖时，交付现在这一版。 */
async function openArtifact(
	artifacts: ArtifactStore,
	found: ArtifactRow,
): Promise<{ record: ArtifactRow; file: FileHandle } | "expired" | undefined> {
	try {
		return { record: found, file: await open(found.file, "r") };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const current = await artifacts.get(found.taskId, found.name);
	if (current === "expired" || current === undefined) return current;
	return { record: current, file: await open(current.file, "r") };
}
