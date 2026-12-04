// 项目密钥的接口（#503，ADR 0029「密钥」）：契约在 packages/schema/src/http/secrets.ts。走范围表（资源类别 `project`）：列表和写都要
// 「管理」，写只认人的凭据；走到这里的请求已经过了检查。值只进不出：这个文件不记日志，错误说明里也不带值。
import { SECRET_VALUE_MAX_BYTES, SecretName, secretsApi } from "@sfly/schema";
import type { FastifyRequest } from "fastify";
import type { Access } from "../auth/access-guard.js";
import { noteAdminDone } from "../auth/access-result.js";
import type { ProjectSecrets } from "../secrets/project-secrets.js";
import { actorOf } from "./actor.js";
import { contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

/** 范围表的接口：`access` 一定有项目（不带凭据的请求在检查里就是 401）。 */
function projectOf(request: FastifyRequest): NonNullable<Access["project"]> {
	const project = request.access?.project;
	if (project == null) throw new Error("项目密钥的接口没有拿到项目（访问检查应该已经拒绝）");
	return project;
}

export function registerSecretRoutes(
	app: Parameters<typeof contractRoute>[0],
	{ secrets }: { secrets: ProjectSecrets },
): void {
	contractRoute(app, secretsApi.list, async (_request, _reply, raw) => ({
		secrets: await secrets.list(projectOf(raw)),
	}));

	contractRoute(app, secretsApi.set, async ({ params, body }, reply, raw) => {
		const name = SecretName.safeParse(params.name);
		if (!name.success) {
			return sendError(
				reply,
				400,
				"invalid_secret_name",
				name.error.issues[0]?.message ?? "密钥名不合格",
			);
		}
		const result = await secrets.set(projectOf(raw), params.name, body.value, actorOf(raw));
		if (!result.ok) {
			return sendError(
				reply,
				400,
				"secret_too_large",
				`密钥的值（JSON 文本）有 ${result.bytes} 字节，超过上限 ${SECRET_VALUE_MAX_BYTES} 字节`,
			);
		}
		await noteAdminDone(raw.access, () => ({
			kind: "secret_set",
			name: params.name,
			created: result.created,
		}));
		return reply.code(result.created ? 201 : 200).send(result.view);
	});

	contractRoute(app, secretsApi.delete, async ({ params }, reply, raw) => {
		const result = await secrets.delete(projectOf(raw), params.name);
		if (result.ok) {
			await noteAdminDone(raw.access, () => ({ kind: "secret_deleted", name: params.name }));
			return reply.code(204).send();
		}
		if (result.reason === "not_found") {
			return sendError(reply, 404, "not_found", "这个项目里没有这个密钥");
		}
		const where = result.usedBy
			.map((use) =>
				use.kind === "preset"
					? `场景「${use.scenario}」的运行预设「${use.preset}」的参数 ${use.param}`
					: `场景「${use.scenario}」最新版本（第 ${use.version} 版）里节点 ${use.node_id} 的参数 ${use.param} 的默认值`,
			)
			.join("；");
		return sendError(
			reply,
			409,
			"secret_in_use",
			`密钥 ${params.name} 还被引用：${where}。先改掉这些引用再删除`,
			result.usedBy,
		);
	});
}
