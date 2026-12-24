import type { ParamDeclView, PresetView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	containsMask,
	defaultFieldValue,
	fieldSchema,
	fromParamFields,
	hasSecretRef,
	initialValues,
	isPresetParamOverridden,
	maskedRerunParams,
	paramField,
	paramsSchema,
	presetFieldValue,
	refOverrideError,
	sameAsDefault,
	sameParamValue,
	toParamFields,
	toParams,
	toTriggerBody,
} from "./trigger-form";

const decls: ParamDeclView[] = [
	{ name: "biz_date", type: "string", required: true },
	{ name: "steps", type: "number", default: 3 },
	{ name: "validate_ok", type: "boolean", default: true },
	{ name: "options", type: "json" },
	{ name: "api_token", type: "string", required: true, secret: true },
];

/** 校验失败时各字段的错误信息。 */
function errorsOf(values: Record<string, string | boolean>): Record<string, string> {
	const result = paramsSchema(decls).safeParse(values);
	if (result.success) return {};
	return Object.fromEntries(result.error.issues.map((i) => [String(i.path[0]), i.message]));
}

describe("入口参数表单", () => {
	it("初始值取声明的默认值：布尔参数用开关，其余是输入框里的文本，没有默认值时为空", () => {
		expect(initialValues(decls)).toEqual({
			biz_date: "",
			steps: "3",
			validate_ok: true,
			options: "",
			api_token: "",
		});
	});

	it("再次运行时沿用上次的参数，secret 参数不沿用", () => {
		expect(
			initialValues(decls, {
				biz_date: "2026-11-05",
				steps: 3600,
				validate_ok: false,
				options: { mode: "fast" },
				api_token: "••••••",
			}),
		).toEqual({
			biz_date: "2026-11-05",
			steps: "3600",
			validate_ok: false,
			options: '{"mode":"fast"}',
			api_token: "",
		});
	});

	describe("secret 参数的默认值引用了项目密钥（值读不到，只给密钥名）", () => {
		const secrets: ParamDeclView[] = [
			{ name: "token", type: "string", secret: true, secret_ref: "default_secret" },
			{ name: "pin", type: "number", secret: true, secret_ref: "default_secret" },
			{ name: "opts", type: "json", secret: true, secret_ref: "default_secret" },
			{ name: "region", type: "string", default: "cn-east" },
		];

		it("表单里留空，不预填；普通参数的默认值照常预填", () => {
			expect(initialValues(secrets)).toEqual({ token: "", pin: "", opts: "", region: "cn-east" });
			expect(defaultFieldValue(secrets[0] as ParamDeclView)).toBe("");
			expect(defaultFieldValue(secrets[3] as ParamDeclView)).toBe("cn-east");
		});

		it("再次运行：secret 参数同样留空（上次运行的值是打码的，也不沿用）", () => {
			expect(initialValues(secrets, { token: "******", pin: "******", region: "us-west" })).toEqual(
				{
					token: "",
					pin: "",
					opts: "",
					region: "us-west",
				},
			);
		});

		it("留空的 secret 参数不进触发参数，由控制面按默认值填入；引用了密钥的必填参数也能留空", () => {
			const required = secrets.map((p) => ({ ...p, required: true }));
			expect(paramsSchema(required).safeParse(initialValues(required)).success).toBe(true);
			// 没有默认值的必填 secret 参数照常必填。
			const bare: ParamDeclView = { name: "bare", type: "string", secret: true, required: true };
			expect(paramsSchema([bare]).safeParse(initialValues([bare])).success).toBe(false);
			expect(toParams(secrets, initialValues(secrets))).toEqual({ region: "cn-east" });
			expect(toParams(secrets, { ...initialValues(secrets), token: "test-secret-typed" })).toEqual({
				token: "test-secret-typed",
				region: "cn-east",
			});
		});
	});

	describe("secret 的布尔参数：「使用默认值」和「选了关」是两回事", () => {
		const flag: ParamDeclView = {
			name: "flag",
			type: "boolean",
			secret: true,
			secret_ref: "default_secret",
		};
		const noDefault: ParamDeclView = { name: "quiet", type: "boolean", secret: true };

		it("默认值引用了密钥时初始是「没选」（空串），不是关；没有默认值的 secret 布尔参数还是关", () => {
			expect(hasSecretRef(flag)).toBe(true);
			expect(hasSecretRef({ name: "x", type: "boolean", secret: true })).toBe(false);
			expect(hasSecretRef({ ...flag, secret: false })).toBe(false);
			expect(defaultFieldValue(flag)).toBe("");
			expect(initialValues([flag, noDefault])).toEqual({ flag: "", quiet: false });
		});

		it("没动过：不放进触发参数，控制面按默认值填入；选了开或关才传，false 也传", () => {
			const decls = [flag, noDefault];
			expect(toParams(decls, { flag: "", quiet: false })).toEqual({ quiet: false });
			expect(toParams(decls, { flag: true, quiet: false })).toEqual({ flag: true, quiet: false });
			expect(toParams(decls, { flag: false, quiet: false })).toEqual({ flag: false, quiet: false });
		});

		it("没选通过校验（触发时用默认值）；运行预设固定的值要选一个", () => {
			expect(paramsSchema([flag]).safeParse({ flag: "" }).success).toBe(true);
			expect(paramsSchema([flag]).safeParse({ flag: false }).success).toBe(true);
			expect(fieldSchema(flag, true).safeParse("").error?.issues[0]?.message).toBe("必填");
			expect(fieldSchema(flag, true).safeParse(false).success).toBe(true);
		});
	});

	it("没动过的 secret 参数不放进触发参数，不论类型：字符串、数字、json、布尔都由控制面按默认值填入", () => {
		const secrets: ParamDeclView[] = [
			{ name: "token", type: "string", secret: true, secret_ref: "default_secret" },
			{ name: "pin", type: "number", secret: true, secret_ref: "default_secret" },
			{ name: "opts", type: "json", secret: true, secret_ref: "default_secret" },
			{ name: "flag", type: "boolean", secret: true, secret_ref: "default_secret" },
			{ name: "region", type: "string", default: "cn-east" },
		];
		expect(toParams(secrets, initialValues(secrets))).toEqual({ region: "cn-east" });
	});

	it("预设参数预填到表单：普通参数按类型换算，引用项目密钥的参数留空（不暴露原值或掩码）", () => {
		const find = (name: string) => decls.find((p) => p.name === name) as ParamDeclView;
		expect(
			presetFieldValue(find("api_token"), {
				name: "api_token",
				secret: true,
				secret_ref: "prod-token",
			}),
		).toBe("");
		expect(
			presetFieldValue(
				{ name: "on", type: "boolean", secret: true },
				{ name: "on", secret: true, secret_ref: "flag-sec" },
			),
		).toBe("");
		expect(presetFieldValue(find("steps"), { name: "steps", secret: false, value: 50 })).toBe("50");
		expect(
			presetFieldValue(find("validate_ok"), { name: "validate_ok", secret: false, value: false }),
		).toBe(false);
		expect(
			presetFieldValue(find("options"), { name: "options", secret: false, value: { a: 1 } }),
		).toBe('{"a":1}');
	});

	it("判断预设参数是否被临时修改与组装提交体：普通参数改回相同值不算修改，secret 参数填临时值或换密钥均算修改", () => {
		const preset: PresetView = {
			id: "p-1",
			name: "压测 A",
			description: "",
			status: "ok",
			problems: [],
			params: [
				{ name: "biz_date", secret: false, value: "2026-11-05" },
				{ name: "steps", secret: false, value: 50 },
				{ name: "validate_ok", secret: false, value: false },
				{ name: "options", secret: false, value: { a: 1, b: 2 } },
				{ name: "api_token", secret: true, secret_ref: "prod-token" },
			],
			updated_at: "2026-11-05T00:00:00.000Z",
			updated_by: "tester",
		};
		const p = (name: string) => decls.find((d) => d.name === name) as ParamDeclView;
		const q = (name: string) => {
			const found = preset.params.find((x) => x.name === name);
			if (!found) throw new Error(`missing preset param ${name}`);
			return found;
		};

		expect(sameParamValue(p("validate_ok"), false, false)).toBe(true);
		expect(sameParamValue(p("validate_ok"), true, false)).toBe(false);

		// 普通预设参数：值相同（含数字 50.0、JSON 键序不同）不算覆盖，改了才算。
		expect(isPresetParamOverridden(p("biz_date"), q("biz_date"), "2026-11-05")).toBe(false);
		expect(isPresetParamOverridden(p("biz_date"), q("biz_date"), "2026-11-06")).toBe(true);
		expect(isPresetParamOverridden(p("steps"), q("steps"), "50.0")).toBe(false);
		expect(isPresetParamOverridden(p("options"), q("options"), '{"b":2,"a":1}')).toBe(false);
		expect(isPresetParamOverridden(p("options"), q("options"), '{"b":3,"a":1}')).toBe(true);

		// secret 预设参数：留空沿用预设密钥不算覆盖；填任何临时值算覆盖；换不同密钥算覆盖，填相同密钥名不算。
		expect(isPresetParamOverridden(p("api_token"), q("api_token"), "")).toBe(false);
		expect(isPresetParamOverridden(p("api_token"), q("api_token"), "temp-val")).toBe(true);
		expect(isPresetParamOverridden(p("api_token"), q("api_token"), "", "prod-token")).toBe(false);
		expect(isPresetParamOverridden(p("api_token"), q("api_token"), "", "other-token")).toBe(true);

		// 校验：带预设时，引用的必填 secret 参数留空通过校验（沿用预设密钥）；切到改用其他密钥时按 SecretName 校验。
		const baseValues = {
			biz_date: "2026-11-05",
			steps: "50",
			validate_ok: false,
			options: '{"a":1,"b":2}',
			api_token: "",
		};
		expect(paramsSchema(decls, (n) => n, preset).safeParse(baseValues).success).toBe(true);
		expect(refOverrideError("")).toBe("请填项目密钥的名字");
		expect(refOverrideError("other-token")).toBeUndefined();

		// 未改任何预设参数：只传 preset，params 为空对象。
		expect(toTriggerBody(decls, baseValues, preset)).toEqual({ preset: "p-1", params: {} });
		// 修改普通参数与传入 secret 临时值：仅提交改动项。
		expect(
			toTriggerBody(
				decls,
				{ ...baseValues, biz_date: "2026-11-06", api_token: "temp-val" },
				preset,
			),
		).toEqual({
			preset: "p-1",
			params: { biz_date: "2026-11-06", api_token: "temp-val" },
		});
		// 改用其他项目密钥：放进 secret_refs，不放进 params。
		expect(toTriggerBody(decls, baseValues, preset, { api_token: "other-token" })).toEqual({
			preset: "p-1",
			params: {},
			secret_refs: { api_token: "other-token" },
		});
		// 改用与预设相同的密钥名：不算覆盖，不发多余 secret_refs。
		expect(toTriggerBody(decls, baseValues, preset, { api_token: "prod-token" })).toEqual({
			preset: "p-1",
			params: {},
		});
	});

	it("必填且没有默认值的参数留空时报「必填」；数字与 JSON 参数格式不对时指出原因", () => {
		expect(
			errorsOf({ biz_date: "", steps: "三", validate_ok: true, options: "{", api_token: "" }),
		).toEqual({
			biz_date: "必填",
			steps: "需要一个数字",
			options: "不是合法的 JSON",
			api_token: "必填",
		});
		expect(
			errorsOf({ biz_date: "d", steps: "", validate_ok: true, options: "", api_token: "t" }),
		).toEqual({});
	});

	it("转换成触发参数：数字与 JSON 按类型解析，留空的参数不传（由控制面按默认值填充）", () => {
		expect(
			toParams(decls, {
				biz_date: "2026-11-05",
				steps: "",
				validate_ok: false,
				options: '{"mode":"fast"}',
				api_token: "tok",
			}),
		).toEqual({
			biz_date: "2026-11-05",
			validate_ok: false,
			options: { mode: "fast" },
			api_token: "tok",
		});
		expect(toParams([{ name: "n", type: "number" }], { n: " 1.5 " })).toEqual({ n: 1.5 });
	});
});

describe("再次运行：值里含有掩码的普通参数不预填（#485）", () => {
	const rerun: ParamDeclView[] = [
		{ name: "url", type: "string", default: "https://example.test/" },
		{ name: "region", type: "string" },
		{ name: "options", type: "json", default: { retries: 1 } },
		{ name: "token", type: "string", secret: true, secret_ref: "default_secret" },
	];
	const previous = {
		url: "https://example.test/?token=******",
		region: "eu-west",
		options: { headers: { auth: "Bearer ******" } },
		token: "******",
	};

	it("字符串里、JSON 的值和键里的掩码都认得出；数字、布尔、null 不算", () => {
		expect(containsMask("a******b")).toBe(true);
		expect(containsMask({ a: ["x", { b: "******" }] })).toBe(true);
		expect(containsMask({ "******": 1 })).toBe(true);
		expect(containsMask("*****")).toBe(false);
		expect(containsMask(6)).toBe(false);
		expect(containsMask(true)).toBe(false);
		expect(containsMask(null)).toBe(false);
	});

	it("含有掩码的普通参数用默认值，其余照常沿用；secret 参数本来就不预填，不算在里面", () => {
		expect(maskedRerunParams(rerun, previous)).toEqual(new Set(["url", "options"]));
		expect(initialValues(rerun, previous)).toEqual({
			url: "https://example.test/",
			region: "eu-west",
			options: '{"retries":1}',
			token: "",
		});
	});

	it("没有上一次的参数、上一次没有这个参数时，没有要提示的", () => {
		expect(maskedRerunParams(rerun)).toEqual(new Set());
		expect(maskedRerunParams(rerun, { region: "x" })).toEqual(new Set());
	});
});

describe("参数名叫 constructor、toString（#917）", () => {
	const proto: ParamDeclView[] = [
		{ name: "constructor", type: "string", required: true },
		{ name: "toString", type: "string", default: "t" },
	];

	it("表单里的字段名加前缀，进出表单时换回参数名；不是参数字段的去掉", () => {
		const values = initialValues(proto);
		const fields = toParamFields(values);
		expect(Object.keys(fields)).toEqual(["param:constructor", "param:toString"]);
		expect(paramField("constructor")).toBe("param:constructor");
		expect(fromParamFields({ ...fields, other: "x" })).toEqual(values);
	});

	it("按字段名校验：错误挂在加了前缀的字段上", () => {
		const result = paramsSchema(proto, paramField).safeParse(
			toParamFields({ constructor: "", toString: "t" }),
		);
		expect(result.success).toBe(false);
		expect(result.error?.issues.map((i) => [i.path[0], i.message])).toEqual([
			["param:constructor", "必填"],
		]);
	});

	it("触发参数只取表单里自己有的值：没有 toString 这一项时不传，不会把原型上的函数当成值", () => {
		expect(toParams(proto, { constructor: "c" })).toEqual({ constructor: "c" });
	});

	it("升级前的版本里叫 __proto__ 的参数：触发参数里是它自己的键，原型不变", () => {
		const legacy: ParamDeclView[] = [{ name: "__proto__", type: "json" }];
		const params = toParams(legacy, JSON.parse('{"__proto__": "{\\"a\\": 1}"}'));
		expect(Object.getOwnPropertyDescriptor(params, "__proto__")?.value).toEqual({ a: 1 });
		expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
		expect(JSON.stringify(params)).toBe('{"__proto__":{"a":1}}');
	});
});

describe("sameAsDefault：值等于默认值时不写「默认 X」（#1086）", () => {
	const p = (type: ParamDeclView["type"], value: unknown): ParamDeclView =>
		({ name: "x", type, required: false, secret: false, default: value }) as ParamDeclView;
	it("字符串原样比：默认值本身是空字符串时，留空就是一样", () => {
		expect(sameAsDefault(p("string", ""), "")).toBe(true);
		expect(sameAsDefault(p("string", "staging"), "staging")).toBe(true);
		expect(sameAsDefault(p("string", "staging"), "")).toBe(false);
	});
	it("数字按数值比，留空不算", () => {
		expect(sameAsDefault(p("number", 30), "30")).toBe(true);
		expect(sameAsDefault(p("number", 30), "30.0")).toBe(true);
		expect(sameAsDefault(p("number", 0), "")).toBe(false);
	});
	it("JSON 按内容比：对象不看键的顺序，数组看顺序", () => {
		expect(sameAsDefault(p("json", { a: 1, b: 2 }), '{"b":2,"a":1}')).toBe(true);
		expect(sameAsDefault(p("json", { a: [1, 2] }), '{"a":[2,1]}')).toBe(false);
		expect(sameAsDefault(p("json", { a: 1 }), "{不是 JSON")).toBe(false);
	});
});
