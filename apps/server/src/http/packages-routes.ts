import { createReadStream } from "node:fs";
import type { Readable } from "node:stream";
import { packagesApi } from "@sfly/schema";
import { errorCodes, type FastifyInstance, type FastifyReply } from "fastify";
import { noteAdminDone } from "../auth/access-result.js";
import type { OrchestrationStore } from "../orchestrations/orchestration-store.js";
import { packageLocks } from "../orchestrations/usage.js";
import {
	PackageError,
	type PackageRepository,
	type PackageSummary,
} from "../packages/package-repository.js";
import { SpooledArchive } from "../pending-operations/archives.js";
import { type ProjectId, pathProject } from "../projects/project-id.js";
import { contractDownload, contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

/** 节点包归档上传上限。 */
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;

/** 请求头里声明的长度；没有、写得不对时为 undefined（读完再按实际长度判断）。 */
function declaredLength(header: string | undefined): number | undefined {
	if (header === undefined || !/^\d+$/.test(header)) return undefined;
	return Number(header);
}

/**
 * 把请求体读进内存，和框架自带的 `parseAs: "buffer"` 一样：声明的长度超过上限先拒绝（413，不读），读的时候超过上限 413，
 * 读完和声明的长度对不上 400。
 */
export async function readLimited(
	stream: Readable,
	limit: number,
	declared?: number,
): Promise<Buffer> {
	if (declared !== undefined && declared > limit) throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of stream) {
		size += (chunk as Buffer).byteLength;
		if (size > limit) {
			stream.resume();
			throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
		}
		chunks.push(chunk as Buffer);
	}
	if (declared !== undefined && declared !== size) {
		throw new errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH();
	}
	return Buffer.concat(chunks, size);
}

const notFound = (reply: FastifyReply, message: string) =>
	sendError(reply, 404, "not_found", message);

/**
 * 节点包 API（契约见 @sfly/schema 的 packagesApi），都在 `/projects/:project` 下，项目从路径里取（#488）：
 *   POST /packages                                         发布（请求体为 .sflypkg 原始字节）
 *   GET  /packages                                         包列表（含各版本、节点类型摘要与锁定数）
 *   GET  /packages/:name                                   单个包的版本列表（同上）
 *   GET  /packages/:name/versions/:version                 版本详情（含完整元信息）
 *   GET  /packages/:name/versions/:version/nodes/:node     节点类型元信息
 *   GET  /packages/:name/versions/:version/archive         下载归档（x-sfly-sha256 头）
 * 读的是这个项目和公共项目里的包；发布到公共项目只有平台管理员能做（访问检查里校验）。
 */
export function registerPackageRoutes(
	app: FastifyInstance,
	{ packages, orchestrations }: { packages: PackageRepository; orchestrations: OrchestrationStore },
): void {
	app.register(async (scope) => {
		// 请求体按字节流交给下面：待批准的上传（会话令牌、发起人有「发布」，#496）边读边写进数据目录（不进内存），
		// 别的照旧读进内存再发布。两条路的大小上限和超过时的错误（413）一样。访问检查在 onRequest，先于这里。
		scope.addContentTypeParser("application/octet-stream", (req, payload, done) => {
			const declared = declaredLength(req.headers["content-length"]);
			const archives =
				req.pendingApproval !== null ? req.server.pendingOperations?.archives : undefined;
			const read =
				archives === undefined
					? readLimited(payload, MAX_ARCHIVE_BYTES, declared)
					: archives.spool(payload, MAX_ARCHIVE_BYTES, declared);
			read.then(
				(body) => done(null, body),
				(error: Error) => done(error),
			);
		});
		// 写进数据目录的临时文件：提交登记上了就改了名（`keep`），这里删的是没移交出去的——请求在交给处理器之前就结束了
		// （查询参数、路径参数校验不过，访问检查之后的别的拒绝），或者处理器没走到提交。请求结束时（响应发完）放掉；
		// 已经改名的删不到（`discard` 删的是 `.part`，没有也不报错）。
		scope.addHook("onResponse", async (req) => {
			if (req.body instanceof SpooledArchive)
				await req.server.pendingOperations?.archives.discard(req.body);
		});

		contractRoute(scope, packagesApi.publish, async ({ params }, reply, req) => {
			// 带了凭据的发布记下发布人；不带凭据的（#494 之前照旧放行）没有。批准执行（#496）的「经」是会话，记下是哪个会话。
			const { access } = req;
			const publisher = access && {
				name: access.name,
				userId: access.userId,
				token: access.tokenName,
				sessionId: access.credential === "approval" ? access.sessionId : null,
			};
			if (!(req.body instanceof Buffer)) {
				return sendError(
					reply,
					415,
					"unsupported_media_type",
					"请求体必须是 application/octet-stream 的节点包归档",
				);
			}
			try {
				const published = await packages.publish(
					pathProject(params),
					new Uint8Array(req.body),
					publisher ?? null,
				);
				await noteAdminDone(access, () => ({
					kind: "package_published",
					name: published.name,
					version: published.version,
				}));
				reply.code(201);
				return published;
			} catch (error) {
				if (error instanceof PackageError) {
					return sendError(
						reply,
						error.kind === "conflict" || error.kind === "package_name_taken" ? 409 : 400,
						error.kind,
						error.message,
					);
				}
				throw error;
			}
		});
	});

	// 锁定数随各场景的最新版本变化，查询时现算。
	const withLocks = async (project: ProjectId, summaries: PackageSummary[]) => {
		const locks = packageLocks(await orchestrations.rawHeadDocuments(project));
		return summaries.map((pkg) => ({
			...pkg,
			versions: pkg.versions.map((v) => ({
				...v,
				locked_orchestrations: locks.get(`${pkg.name}@${v.version}`) ?? 0,
			})),
		}));
	};

	contractRoute(app, packagesApi.list, async ({ params }) => {
		const project = pathProject(params);
		return { packages: await withLocks(project, await packages.list(project)) };
	});

	contractRoute(app, packagesApi.get, async ({ params }, reply) => {
		const project = pathProject(params);
		const pkg = await packages.get(project, params.name);
		if (!pkg) return notFound(reply, `节点包 ${params.name} 不存在`);
		const [view] = await withLocks(project, [pkg]);
		return view ?? notFound(reply, `节点包 ${params.name} 不存在`);
	});

	contractRoute(app, packagesApi.version, async ({ params }, reply) => {
		const { name, version } = params;
		const found = await packages.getVersion(pathProject(params), name, version);
		return found ?? notFound(reply, `节点包 ${name}@${version} 不存在`);
	});

	contractRoute(app, packagesApi.nodeType, async ({ params }, reply) => {
		const { name, version, node } = params;
		const found = await packages.getVersion(pathProject(params), name, version);
		const nodeType = found?.metadata.nodes.find((n) => n.name === node);
		return nodeType ?? notFound(reply, `节点类型 ${name}/${node}（${version}）不存在`);
	});

	contractDownload(app, packagesApi.archive, async ({ params }, reply) => {
		const { name, version } = params;
		const stored = await packages.archive(pathProject(params), name, version);
		if (!stored) return notFound(reply, `节点包 ${name}@${version} 不存在`);
		return reply
			.type(packagesApi.archive.contentType)
			.header("x-sfly-sha256", stored.sha256)
			.header("content-disposition", `attachment; filename="${name}-${version}.sflypkg"`)
			.send(createReadStream(stored.path));
	});
}
