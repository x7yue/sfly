import type { ParamDeclView, PresetView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	initialFormValues,
	initialPresetId,
	initialRefOverrides,
	switchPreset,
	usablePreset,
} from "./preset-selection";

const decls: ParamDeclView[] = [
	{ name: "biz_date", type: "string", required: true },
	{ name: "steps", type: "number", default: 3 },
	{ name: "validate_ok", type: "boolean", default: true },
	{ name: "options", type: "json" },
	{ name: "api_token", type: "string", required: true, secret: true },
];

const mkPreset = (id: string, params: PresetView["params"]): PresetView => ({
	id,
	name: id,
	description: "",
	params,
	status: "ok",
	problems: [],
	updated_by: "tester",
	updated_at: "2026-11-05T08:00:00.000Z",
});

describe("切换运行预设时的字段", () => {
	/** 用户已经填过的表单（steps 和 options 的默认值都被改掉了）。 */
	const typed = {
		biz_date: "2026-11-05",
		steps: "9",
		validate_ok: false,
		options: '{"mode":"slow"}',
		api_token: "tok-typed",
	};

	it("原来在预设里的 secret 参数切回不使用预设时留空：默认值引用密钥、读不到值，不预填", () => {
		const withDefault: ParamDeclView[] = [
			{ name: "api_token", type: "string", secret: true, secret_ref: "default_secret" },
		];
		const withRef = mkPreset("p", [{ name: "api_token", secret: true, secret_ref: "prod-token" }]);
		expect(switchPreset(withDefault, { api_token: "x" }, withRef, undefined)).toEqual({
			api_token: "",
		});
	});

	it("不使用预设改选预设：预设参数预填新预设的值，其余字段保留已经填的值", () => {
		const presetSteps = mkPreset("a", [{ name: "steps", secret: false, value: 50 }]);
		const next = switchPreset(decls, typed, undefined, presetSteps);
		expect(next).toEqual({
			biz_date: "2026-11-05",
			steps: "50",
			validate_ok: false,
			options: '{"mode":"slow"}',
			api_token: "tok-typed",
		});
	});

	it("预设改回不使用预设：原来在预设里的字段回到默认值，secret 参数留空，其余保留", () => {
		const presetA = mkPreset("a", [
			{ name: "biz_date", secret: false, value: "2026-12-01" },
			{ name: "steps", secret: false, value: 50 },
			{ name: "api_token", secret: true, secret_ref: "prod-token" },
		]);
		const next = switchPreset(decls, typed, presetA, undefined);
		expect(next).toEqual({
			biz_date: "",
			steps: "3",
			validate_ok: false,
			options: '{"mode":"slow"}',
			api_token: "",
		});
	});

	it("换成另一个预设：新预设参数预填新值，离开旧预设的参数回到默认值，新旧预设都没有的保留", () => {
		const presetA = mkPreset("a", [
			{ name: "biz_date", secret: false, value: "2026-12-01" },
			{ name: "steps", secret: false, value: 50 },
		]);
		const presetB = mkPreset("b", [
			{ name: "steps", secret: false, value: 7 },
			{ name: "options", secret: false, value: { mode: "fast" } },
		]);
		const next = switchPreset(decls, typed, presetA, presetB);
		expect(next).toEqual({
			biz_date: "",
			steps: "7",
			validate_ok: false,
			options: '{"mode":"fast"}',
			api_token: "tok-typed",
		});
	});

	it("引用密钥的预设参数在切入预设时留空（绝不带入用户之前填的明文），切出后仍为空", () => {
		const withRef = mkPreset("s", [{ name: "api_token", secret: true, secret_ref: "prod-token" }]);
		const selected = switchPreset(decls, typed, undefined, withRef);
		expect(selected.api_token).toBe("");
		const cleared = switchPreset(decls, selected, withRef, undefined);
		expect(cleared.api_token).toBe("");
	});

	it("预设没有变化（都不选预设）时原样返回", () => {
		expect(switchPreset(decls, typed, undefined, undefined)).toEqual(typed);
	});
});

describe("打开抽屉时的初始表单值与密钥覆盖", () => {
	const presetA = mkPreset("a", [
		{ name: "biz_date", secret: false, value: "2026-12-01" },
		{ name: "steps", secret: false, value: 50 },
		{ name: "api_token", secret: true, secret_ref: "prod-token" },
	]);

	it("直接运行并初始选中预设：普通预设参数预填预设值，引用密钥留空，其余用默认值", () => {
		expect(initialFormValues(decls, presetA)).toEqual({
			biz_date: "2026-12-01",
			steps: "50",
			validate_ok: true,
			options: "",
			api_token: "",
		});
	});

	it("再次运行且原预设可用：上次沿用的取预设当前值，上次临时修改的普通参数保留上次值，上次换用的密钥名也保留", () => {
		const rerun = {
			params: {
				biz_date: "2026-11-01",
				steps: 99,
				validate_ok: false,
				options: { mode: "custom" },
				api_token: "******",
			},
			preset: {
				id: "a",
				name: "a",
				params: ["biz_date", "steps", "api_token"],
				overridden_params: ["steps", "api_token"],
			},
			secret_refs: { api_token: "staging-token" },
		};
		expect(initialFormValues(decls, presetA, rerun)).toEqual({
			biz_date: "2026-12-01", // 未覆盖，用预设最新值
			steps: "99", // 上次临时修改过，保留上次值
			validate_ok: false, // 非预设参数，沿用上次值
			options: '{"mode":"custom"}',
			api_token: "", // secret 绝不填 ******
		});
		expect(initialRefOverrides(presetA, rerun)).toEqual({
			api_token: "staging-token",
		});
	});
});

describe("打开抽屉时默认选哪个预设", () => {
	const preset = (id: string, status: PresetView["status"]): PresetView => ({
		id,
		name: id,
		description: "",
		params: [],
		status,
		problems:
			status === "ok" ? [] : [{ param: "host", reason: "missing", message: "参数 host 已不存在" }],
		updated_by: "tester",
		updated_at: "2026-11-05T08:00:00.000Z",
	});
	const presets = [preset("a", "ok"), preset("b", "invalid")];

	it("记住的预设可用：选中它", () => {
		expect(initialPresetId(presets, "a")).toBe("a");
	});

	it("记住的预设已删除、已失效，或者没有记住：不使用预设", () => {
		expect(initialPresetId(presets, "gone")).toBeNull();
		expect(initialPresetId(presets, "b")).toBeNull();
		expect(initialPresetId(presets, null)).toBeNull();
		expect(initialPresetId([], "a")).toBeNull();
	});

	describe("再次运行", () => {
		const ran = (id: string | null) => ({
			params: {},
			preset: id === null ? null : { id, name: `${id}（触发时的名称）`, params: [] },
		});

		it("上一次用的预设可用：选中它，优先于记住的预设", () => {
			const presets = [preset("a", "ok"), preset("c", "ok")];
			expect(initialPresetId(presets, "c", ran("a"))).toBe("a");
			expect(initialPresetId(presets, null, ran("a"))).toBe("a");
		});

		it("上一次没用预设：不使用预设，记住的预设不顶替", () => {
			expect(initialPresetId([preset("a", "ok")], "a", ran(null))).toBeNull();
		});

		it("上一次用的预设已删除或已失效：不使用预设，记住的预设不顶替", () => {
			const presets = [preset("b", "invalid"), preset("c", "ok")];
			expect(initialPresetId(presets, "c", ran("gone"))).toBeNull();
			expect(initialPresetId(presets, "c", ran("b"))).toBeNull();
		});

		it("按预设的 ID 对上，名称相同但 ID 不同的预设不算", () => {
			const other = { ...preset("other", "ok"), name: "a（触发时的名称）" };
			expect(initialPresetId([other], null, ran("a"))).toBeNull();
		});
	});

	it("只有可用的预设能选中", () => {
		expect(usablePreset(presets, "a")?.id).toBe("a");
		expect(usablePreset(presets, "b")).toBeUndefined();
		expect(usablePreset(presets, null)).toBeUndefined();
	});
});
