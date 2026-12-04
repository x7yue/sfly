import { type AdminActionDone, presetsApi } from "@sfly/schema";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { noteAdminDone } from "../auth/access-result.js";
import type { OrchestrationStore } from "../orchestrations/orchestration-store.js";
import type { PresetIssue } from "../presets/preset-input.js";
import {
	PRESET_NOT_FOUND,
	type PresetRejection,
	type PresetStore,
} from "../presets/preset-store.js";
import { isUuid } from "../util/uuid.js";
import { actorOf } from "./actor.js";
import { contractRoute } from "./contract-route.js";
import { sendError } from "./errors.js";

const notFound = (reply: FastifyReply) =>
	sendError(reply, 404, "not_found", "orchestration not found");

const presetNotFound = (reply: FastifyReply) =>
	sendError(reply, PRESET_NOT_FOUND.status, PRESET_NOT_FOUND.code, PRESET_NOT_FOUND.message);

const invalidPreset = (reply: FastifyReply, issues: PresetIssue[]) =>
	sendError(
		reply,
		400,
		"invalid_preset",
		`运行预设不符合要求：${issues.map((i) => i.message).join("；")}`,
		issues,
	);

const nameTaken = (reply: FastifyReply, name: string) =>
	sendError(
		reply,
		409,
		"preset_name_taken",
		`这个场景已经有名为「${name}」的运行预设，名称不能重复`,
	);

/**
 * 写预设被拒绝时的响应，新建、修改、复制共用：`missing` 是「不存在」怎么回复（新建时是场景不存在，其余是预设不存在），
 * `name` 是占用了名称的那个。
 */
function rejected(
	reply: FastifyReply,
	rejection: PresetRejection,
	missing: (reply: FastifyReply) => FastifyReply,
	name: string,
): FastifyReply {
	switch (rejection.kind) {
		case "not_found":
			return missing(reply);
		case "invalid":
			return invalidPreset(reply, rejection.issues);
		case "name_taken":
			return nameTaken(reply, name);
	}
}

/**
 * 运行预设（契约见 @sfly/schema 的 presetsApi，ADR 0024）：列出、新建、修改、复制、删除。
 * 写操作的身份记为最后修改人；场景归档期间也能写。预设是场景的设置，不产生新的场景版本。
 */
export function registerPresetRoutes(
	app: FastifyInstance,
	{ presets, orchestrations }: { presets: PresetStore; orchestrations: OrchestrationStore },
): void {
	/** 平台管理员写了运行预设：记下是哪个场景的哪个预设（场景名只为他的写多读一次）。 */
	const notePreset = (
		raw: FastifyRequest,
		scenarioId: string,
		done: (scenario: { scenario_id: string; scenario_name: string }) => AdminActionDone,
	) =>
		noteAdminDone(raw.access, async () => {
			const scenario = await orchestrations.get(scenarioId);
			return done({ scenario_id: scenarioId, scenario_name: scenario?.name ?? scenarioId });
		});

	contractRoute(app, presetsApi.list, async ({ params }, reply) => {
		const list = isUuid(params.id) ? await presets.list(params.id) : undefined;
		return list ? { presets: list } : notFound(reply);
	});

	contractRoute(app, presetsApi.create, async ({ params, body }, reply, raw) => {
		const actor = actorOf(raw);
		if (!isUuid(params.id)) return notFound(reply);
		const result = await presets.create(params.id, body, actor);
		if (result.kind !== "created") return rejected(reply, result, notFound, body.name);
		const { preset } = result;
		await notePreset(raw, params.id, (of) => ({
			kind: "preset_created",
			...of,
			name: preset.name,
		}));
		return reply.code(201).send(preset);
	});

	contractRoute(app, presetsApi.update, async ({ params, body }, reply, raw) => {
		const actor = actorOf(raw);
		if (!isUuid(params.id) || !isUuid(params.presetId)) return presetNotFound(reply);
		const result = await presets.update(params.id, params.presetId, body, actor);
		if (result.kind !== "updated") return rejected(reply, result, presetNotFound, body.name ?? "");
		const { preset, previousName, changed } = result;
		// 写的和原来一样（什么都没变）不算做了什么。
		if (changed) {
			await notePreset(raw, params.id, (of) => ({
				kind: "preset_updated",
				...of,
				name: preset.name,
				from_name: previousName === preset.name ? null : previousName,
			}));
		}
		return preset;
	});

	contractRoute(app, presetsApi.copy, async ({ params, body }, reply, raw) => {
		const actor = actorOf(raw);
		if (!isUuid(params.id) || !isUuid(params.presetId)) return presetNotFound(reply);
		const result = await presets.copy(params.id, params.presetId, body.name, actor);
		if (result.kind !== "copied") return rejected(reply, result, presetNotFound, body.name);
		const { preset, sourceName } = result;
		await notePreset(raw, params.id, (of) => ({
			kind: "preset_copied",
			...of,
			source_name: sourceName,
			name: preset.name,
		}));
		return reply.code(201).send(preset);
	});

	contractRoute(app, presetsApi.remove, async ({ params }, reply, raw) => {
		const removed =
			isUuid(params.id) && isUuid(params.presetId)
				? await presets.remove(params.id, params.presetId)
				: undefined;
		if (removed === undefined) return presetNotFound(reply);
		await notePreset(raw, params.id, (of) => ({ kind: "preset_deleted", ...of, name: removed }));
		return reply.code(204).send();
	});
}
