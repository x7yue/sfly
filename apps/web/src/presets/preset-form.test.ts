import type { ParamDeclView, PresetView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { partsText, untrusted } from "#/lib/untrusted-text";
import {
	declsForPreset,
	draftErrors,
	draftFromFormValues,
	draftFromPreset,
	emptyDraft,
	hasErrors,
	isChecked,
	isRef,
	paramIssues,
	presetParamParts,
	setRefMode,
	toggleParam,
	toPresetBody,
} from "./preset-form";

const decls: ParamDeclView[] = [
	{ name: "host", type: "string", required: true },
	{ name: "steps", type: "number", default: 3 },
	{ name: "dry_run", type: "boolean", default: true },
	{ name: "options", type: "json", default: { mode: "fast" } },
	{ name: "name", type: "string" },
	{ name: "token", type: "string", secret: true },
	{ name: "pin", type: "number", secret: true },
];
const param = (name: string) => decls.find((p) => p.name === name) as ParamDeclView;
const NEED_NAME = "请填项目密钥的名字";

describe("运行预设的编辑表单", () => {
	it("勾选参数时先填上默认值，取消勾选后不再是预设参数", () => {
		let draft = emptyDraft();
		for (const name of ["steps", "dry_run", "options", "host"]) {
			draft = toggleParam(draft, param(name), true);
		}
		expect(draft.values).toEqual({
			steps: "3",
			dry_run: true,
			options: '{"mode":"fast"}',
			host: "",
		});
		expect(toggleParam(draft, param("steps"), false).values).not.toHaveProperty("steps");
	});

	it("勾选 secret 参数：预设里不存 secret 的值，这一行填项目密钥的名字（不把默认值引用填进去）", () => {
		const secret: ParamDeclView = {
			name: "token",
			type: "string",
			secret: true,
			secret_ref: "default_secret",
		};
		const draft = toggleParam(emptyDraft(), secret, true);
		expect(draft.values).toEqual({});
		expect(draft.refs).toEqual({ token: "" });
		expect(isChecked(draft, secret) && isRef(draft, secret)).toBe(true);
		expect(draftErrors(draft, [secret]).values).toEqual({ token: NEED_NAME });
	});

	it("secret 的布尔参数也只能引用密钥：没有 true / false 可选，填了密钥名就能存", () => {
		const flag: ParamDeclView = {
			name: "flag",
			type: "boolean",
			secret: true,
			secret_ref: "default_secret",
		};
		let draft = toggleParam({ ...emptyDraft(), name: "p" }, flag, true);
		expect(draft.refs).toEqual({ flag: "" });
		expect(draftErrors(draft, [flag]).values).toEqual({ flag: NEED_NAME });
		draft = { ...draft, refs: { flag: "flag_secret" } };
		expect(draftErrors(draft, [flag]).values).toEqual({});
		expect(toPresetBody(draft, [flag]).params).toEqual([
			{ name: "flag", secret_ref: "flag_secret" },
		]);
		// 取消勾选后什么都不剩。
		const unchecked = toggleParam(draft, flag, false);
		expect(unchecked.refs).toEqual({});
		expect(unchecked.values).toEqual({});
	});

	it("普通参数可以打开「引用项目密钥」：这一行改填密钥名，值不再提交；关掉回到固定一个值，是参数的默认值", () => {
		let draft = toggleParam({ ...emptyDraft(), name: "p" }, param("steps"), true);
		expect(draft.values).toEqual({ steps: "3" });
		draft = setRefMode(draft, param("steps"), true);
		expect(draft.values).toEqual({});
		expect(draft.refs).toEqual({ steps: "" });
		expect(isRef(draft, param("steps"))).toBe(true);
		expect(draftErrors(draft, decls).values).toEqual({ steps: NEED_NAME });
		draft = { ...draft, refs: { steps: " step_count " } };
		expect(toPresetBody(draft, decls).params).toEqual([
			{ name: "steps", secret_ref: "step_count" },
		]);

		const back = setRefMode(draft, param("steps"), false);
		expect(back.refs).toEqual({});
		expect(back.values).toEqual({ steps: "3" });
		expect(toPresetBody(back, decls).params).toEqual([{ name: "steps", value: 3 }]);
		// 布尔参数关掉引用：开关显示默认值，草稿也是它（保存的就是开关显示的）。
		const flag = setRefMode(
			setRefMode(emptyDraft(), param("dry_run"), true),
			param("dry_run"),
			false,
		);
		expect(flag.values).toEqual({ dry_run: true });
	});

	it("密钥名要符合密钥名的规则；空的、含空格或太长的不能存", () => {
		const base = { ...emptyDraft(), name: "p" };
		const errorOf = (ref: string) =>
			draftErrors({ ...base, refs: { token: ref } }, decls).values.token;
		expect(errorOf("")).toBe(NEED_NAME);
		expect(errorOf("   ")).toBe(NEED_NAME);
		expect(errorOf("a b")).toContain("密钥名是 1 到 64 个字母");
		expect(errorOf("a".repeat(65))).toContain("密钥名是 1 到 64 个字母");
		expect(errorOf("db_password-1.x")).toBeUndefined();
	});

	it("名称必填且不超过 40 个字符，至少勾选一个参数，勾选的参数必须填值、格式正确", () => {
		expect(draftErrors(emptyDraft(), decls)).toEqual({
			name: "名称不能为空",
			params: "至少勾选一个参数",
			values: {},
		});
		const errors = draftErrors(
			{
				name: "名".repeat(41),
				description: "",
				values: { host: " ", steps: "三", options: "{", name: "" },
				refs: {},
			},
			decls,
		);
		expect(errors).toEqual({
			name: "名称不能超过 40 个字符",
			values: { host: "必填", steps: "需要一个数字", options: "不是合法的 JSON", name: "必填" },
		});
		const ok = { name: " 压测 A ", description: "", values: { steps: "50" }, refs: {} };
		expect(hasErrors(draftErrors(ok, decls))).toBe(false);
		const emoji = { ...ok, name: "🚀".repeat(40), description: "🚀".repeat(200) };
		expect(hasErrors(draftErrors(emoji, decls))).toBe(false);
		expect(draftErrors({ ...emoji, description: "🚀".repeat(201) }, decls).description).toBe(
			"说明不能超过 200 个字符",
		);
	});

	it("请求体：预设参数按声明顺序，值按类型换算", () => {
		expect(
			toPresetBody(
				{
					name: " 压测 A ",
					description: " A 集群 ",
					values: { options: '{"rounds":[1]}', host: "10.0.0.8", steps: "50", dry_run: false },
					refs: {},
				},
				decls,
			),
		).toEqual({
			name: "压测 A",
			description: "A 集群",
			params: [
				{ name: "host", value: "10.0.0.8" },
				{ name: "steps", value: 50 },
				{ name: "dry_run", value: false },
				{ name: "options", value: { rounds: [1] } },
			],
		});
	});

	describe("编辑已有的预设", () => {
		const preset: PresetView = {
			id: "p1",
			name: "压测 A",
			description: "A 集群",
			params: [
				{ name: "host", secret: false, value: "10.0.0.8" },
				{ name: "steps", secret: false, value: 50 },
				{ name: "dry_run", secret: false, value: true },
				{ name: "options", secret: false, value: { rounds: [1] } },
			],
			status: "ok",
			problems: [],
			updated_by: "小红",
			updated_at: "2026-01-01T00:00:00.000Z",
		};

		it("表单带着预设现在的名称、说明和预设参数，值换成表单里的写法；没固定的参数不勾选", () => {
			const draft = draftFromPreset(preset, decls);
			expect(draft).toEqual({
				name: "压测 A",
				description: "A 集群",
				values: {
					host: "10.0.0.8",
					steps: "50",
					dry_run: true,
					options: '{"rounds":[1]}',
				},
				refs: {},
			});
			expect(hasErrors(draftErrors(draft, decls))).toBe(false);
			// 原样保存：请求体和预设现在的内容一致。
			expect(toPresetBody(draft, decls)).toEqual({
				name: "压测 A",
				description: "A 集群",
				params: preset.params.map((q) => ({
					name: q.name,
					value: (q as { value: unknown }).value,
				})),
			});
		});

		describe("引用项目密钥", () => {
			const refPreset: PresetView = {
				...preset,
				params: [
					{ name: "host", secret: false, value: "10.0.0.8" },
					{ name: "token", secret: true, secret_ref: "api_token" },
				],
			};

			it("表单里这一行带着引用的密钥名，勾选，不用重新输入就能通过校验", () => {
				const draft = draftFromPreset(refPreset, decls);
				expect(draft.values).toEqual({ host: "10.0.0.8" });
				expect(draft.refs).toEqual({ token: "api_token" });
				expect(hasErrors(draftErrors(draft, decls))).toBe(false);
			});

			it("照原样保存就是沿用：提交 secret_ref，没有 value 也没有 keep；改成别的密钥名就提交新名字", () => {
				const draft = draftFromPreset(refPreset, decls);
				expect(toPresetBody(draft, decls).params).toEqual([
					{ name: "host", value: "10.0.0.8" },
					{ name: "token", secret_ref: "api_token" },
				]);
				const renamed = { ...draft, refs: { token: "other_token" } };
				expect(toPresetBody(renamed, decls).params).toContainEqual({
					name: "token",
					secret_ref: "other_token",
				});
			});

			it("取消勾选再勾选：当作新勾选，密钥名要重新填；非字符串的 secret 参数也是填密钥名", () => {
				const draft = draftFromPreset(refPreset, decls);
				const unchecked = toggleParam(draft, param("token"), false);
				expect(unchecked.refs).toEqual({});
				const rechecked = toggleParam(unchecked, param("token"), true);
				expect(rechecked.refs).toEqual({ token: "" });
				expect(draftErrors(rechecked, decls).values).toEqual({ token: NEED_NAME });

				const pin = { ...toggleParam(emptyDraft(), param("pin"), true) };
				const typed = { ...pin, refs: { pin: "pin_secret" } };
				expect(toPresetBody(typed, decls).params).toEqual([
					{ name: "pin", secret_ref: "pin_secret" },
				]);
			});

			it("普通参数上的引用（声明从 secret 改成了普通，或者保存时就是普通参数引用的）还是引用，带着密钥名", () => {
				const plain = draftFromPreset(
					{ ...preset, params: [{ name: "host", secret: true, secret_ref: "host_secret" }] },
					decls,
				);
				expect(param("host").secret).toBeUndefined();
				expect(plain.refs).toEqual({ host: "host_secret" });
				expect(plain.values).toEqual({});
				expect(isRef(plain, param("host"))).toBe(true);
			});

			it("参数现在是 secret、预设里存的是普通值（secret_value）：值不带进表单，这一行要改填密钥名", () => {
				const stale: PresetView = {
					...preset,
					params: [{ name: "token", secret: true, value: "******" }],
					status: "invalid",
					problems: [
						{
							param: "token",
							reason: "secret_value",
							message: "参数 token 现在是 secret 参数，预设里存的是普通的值：要改成引用项目密钥",
						},
					],
				};
				const draft = draftFromPreset(stale, decls);
				expect(draft.values).toEqual({});
				expect(draft.refs).toEqual({ token: "" });
				expect(draftErrors({ ...draft, name: "p" }, decls).values).toEqual({ token: NEED_NAME });
			});

			it("读到的是打码的 ****** 时不会当成值提交", () => {
				const stale: PresetView = {
					...preset,
					params: [{ name: "token", secret: true, value: "******" }],
				};
				const draft = { ...draftFromPreset(stale, decls), refs: { token: "api_token" } };
				expect(toPresetBody(draft, decls).params).toEqual([
					{ name: "token", secret_ref: "api_token" },
				]);
			});
		});

		describe("控制面拒绝保存时的原因对回那一行", () => {
			const params = [
				{ name: "host", value: "h" },
				{ name: "token", secret_ref: "nope" },
			];
			it("path 里的序号是请求体里预设参数的序号，原因写在对应的参数上", () => {
				expect(
					paramIssues(
						[
							{
								code: "custom",
								path: ["body", "params", 1, "secret_ref"],
								message: "这个项目里没有密钥 nope（参数 token 引用它）",
							},
						],
						params,
					),
				).toEqual({ token: [untrusted("这个项目里没有密钥 nope（参数 token 引用它）")] });
			});
			it("没有指到具体参数的问题不在里面", () => {
				expect(
					paramIssues([{ path: ["body", "params"], message: "至少要有一个预设参数" }], params),
				).toEqual({});
				expect(paramIssues("oops", params)).toEqual({});
			});
		});

		it("预设里已经不在入口参数里的参数不进表单", () => {
			const old: PresetView = {
				...preset,
				params: [
					{ name: "gone", secret: true, value: "******" },
					{ name: "host", secret: false, value: "h" },
					{ name: "also_gone", secret: true, value: "******" },
				],
			};
			expect(Object.keys(draftFromPreset(old, decls).values)).toEqual(["host"]);
		});
	});
});

describe("把运行抽屉里填的值存为预设", () => {
	const filled = {
		host: "10.0.0.8",
		steps: "3",
		dry_run: false,
		options: '{"mode":"fast"}',
		name: "",
		token: "tok-typed",
		pin: "",
	};

	it("填了值的参数默认勾上，包括还是默认值、没动过的；留空的参数不勾", () => {
		const draft = draftFromFormValues(decls, filled);
		expect(Object.keys(draft.values).sort()).toEqual(["dry_run", "host", "options", "steps"]);
		expect(Object.keys(draft.refs)).toEqual(["token"]);
		expect(draft.values.host).toBe("10.0.0.8");
		expect(draft.values.steps).toBe("3");
		expect(draft.values.options).toBe('{"mode":"fast"}');
		expect(draft.name).toBe("");
		expect(draft.description).toBe("");
	});

	it("布尔参数的开关总有一个值（开或关），都勾上", () => {
		expect(draftFromFormValues(decls, { ...filled, dry_run: false }).values.dry_run).toBe(false);
		expect(draftFromFormValues(decls, { ...filled, dry_run: true }).values.dry_run).toBe(true);
	});

	it("改过默认值的参数勾上，值带过来", () => {
		const draft = draftFromFormValues(decls, {
			...filled,
			steps: "50",
			options: '{"mode":"slow"}',
		});
		expect(draft.values.steps).toBe("50");
		expect(draft.values.options).toBe('{"mode":"slow"}');
	});

	it("secret 参数勾上但不带值（预设里不存 secret 的值）：这一行改填密钥名，要填了才能存", () => {
		const draft = draftFromFormValues(decls, filled);
		expect(draft.values).not.toHaveProperty("token");
		expect(draft.refs).toEqual({ token: "" });
		expect(draftErrors(draft, decls).values).toEqual({ token: NEED_NAME });
		const named = { ...draft, name: "压测 A", refs: { token: "api_token" } };
		expect(hasErrors(draftErrors(named, decls))).toBe(false);
	});
	describe("声明从 secret 改成普通参数之后（ADR 0033「标记跟着值」：值是一个引用）", () => {
		const preset: PresetView = {
			id: "p2",
			name: "降级之后",
			description: "",
			params: [
				{ name: "host", secret: false, value: "10.0.0.8" },
				{ name: "dry_run", secret: true, secret_ref: "dry_run_secret" },
			],
			status: "ok",
			problems: [],
			updated_by: "小红",
			updated_at: "2026-01-01T00:00:00.000Z",
		};

		it("引用仍是引用：编辑时带着密钥名，只改名称时照原样提交 secret_ref", () => {
			expect(param("dry_run").secret).toBeUndefined();
			const draft = draftFromPreset(preset, decls);
			expect(draft.values).toEqual({ host: "10.0.0.8" });
			expect(draft.refs).toEqual({ dry_run: "dry_run_secret" });
			expect(toPresetBody({ ...draft, name: "改个名" }, decls).params).toEqual([
				{ name: "host", value: "10.0.0.8" },
				{ name: "dry_run", secret_ref: "dry_run_secret" },
			]);
		});

		it("关掉引用：回到固定一个值，开关显示默认值，保存的就是它", () => {
			const draft = setRefMode(draftFromPreset(preset, decls), param("dry_run"), false);
			expect(draft.values.dry_run).toBe(true);
			expect(toPresetBody({ ...draft, name: "固定值" }, decls).params).toContainEqual({
				name: "dry_run",
				value: true,
			});
		});

		it("只读显示：引用写「密钥 名字」，不是掩码；锁定的参数按 secret 显示", () => {
			expect(partsText(presetParamParts(preset.params[1] as PresetView["params"][number]))).toBe(
				"密钥 dry_run_secret",
			);
			expect(partsText(presetParamParts(preset.params[0] as PresetView["params"][number]))).toBe(
				"10.0.0.8",
			);
			expect(partsText(presetParamParts({ name: "token", secret: true, value: "******" }))).toBe(
				"******",
			);
			const flag = declsForPreset(decls, preset).find((p) => p.name === "dry_run") as ParamDeclView;
			expect(flag.secret).toBe(true);
		});
	});
});
