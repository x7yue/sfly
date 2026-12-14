import type { ParamDeclView, PresetView } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { partsText, type TextPart } from "#/lib/untrusted-text";
import {
	keepGone,
	problemsText,
	type Repair,
	repairErrors as realRepairErrors,
	repairOf as realRepairOf,
	refilled,
	repairDraft,
	unusablePresetNotice,
	warningsParts,
} from "./invalid-preset";

/** 修复的提示是分段的（#714）：这里的用例核对措辞，拼成原文比较。 */
const textValues = (record: Record<string, TextPart[]>) =>
	Object.fromEntries(Object.entries(record).map(([k, v]) => [k, partsText(v)]));
const repairOf = (...args: Parameters<typeof realRepairOf>) => {
	const repair = realRepairOf(...args);
	return {
		...repair,
		plainGone: repair.gone.map((g) => ({ name: g.name, text: partsText(g.text) })),
		plainRefill: textValues(repair.refill),
	};
};
const repairErrors = (...args: Parameters<typeof realRepairErrors>) => {
	const errors = realRepairErrors(...args);
	return {
		gone: errors.gone && partsText(errors.gone),
		values: textValues(errors.values),
	};
};

const partsOrNull = (parts: TextPart[] | null) => parts && partsText(parts);

const decls: ParamDeclView[] = [
	{ name: "host", type: "string", required: true },
	{ name: "steps", type: "number", default: 3 },
	{ name: "dry_run", type: "boolean" },
];

const invalid: PresetView = {
	id: "p1",
	name: "压测 A",
	description: "",
	params: [
		{ name: "host", secret: false, value: "10.0.0.8" },
		{ name: "steps", secret: false, value: "五十" },
		{ name: "dry_run", secret: false, value: "yes" },
		// 已不在入口参数里的参数，控制面把值打码。
		{ name: "region", secret: true, value: "******" },
		{ name: "zone", secret: true, value: "******" },
	],
	status: "invalid",
	problems: [
		{
			param: "dry_run",
			reason: "type_mismatch",
			message: "参数 dry_run 保存的值不符合现在的类型（boolean）",
		},
		{ param: "region", reason: "missing", message: "参数 region 已不存在" },
		{
			param: "steps",
			reason: "type_mismatch",
			message: "参数 steps 保存的值不符合现在的类型（number）",
		},
		{ param: "zone", reason: "missing", message: "参数 zone 已不存在" },
	],
	updated_by: "小红",
	updated_at: "2026-01-01T00:00:00.000Z",
};

describe("失效的运行预设的原因", () => {
	it("显示控制面给每个问题写好的一句话，用「；」连起来，不自己拼", () => {
		expect(problemsText(invalid.problems)).toBe(
			[
				"参数 dry_run 保存的值不符合现在的类型（boolean）",
				"参数 region 已不存在",
				"参数 steps 保存的值不符合现在的类型（number）",
				"参数 zone 已不存在",
			].join("；"),
		);
	});
});

describe("再次运行时原来的预设用不了的提示", () => {
	const ran = { id: "p1", name: "压测 A（触发时）" };
	const usable: PresetView = { ...invalid, status: "ok", problems: [] };

	it("预设已被删除：写预设已删除，名称是运行记下的", () => {
		expect(partsOrNull(unusablePresetNotice([], ran))).toBe("预设 压测 A（触发时） 已删除");
		expect(partsOrNull(unusablePresetNotice([{ ...usable, id: "p2", name: ran.name }], ran))).toBe(
			"预设 压测 A（触发时） 已删除",
		);
	});

	it("预设已失效：写明失效的原因，名称是预设现在的名称", () => {
		const preset: PresetView = {
			...invalid,
			problems: [{ param: "region", reason: "missing", message: "参数 region 已不存在" }],
		};
		expect(partsOrNull(unusablePresetNotice([preset], ran))).toBe(
			"预设 压测 A 已失效：参数 region 已不存在",
		);
	});

	it("预设可用，或者原来没用预设：没有提示", () => {
		expect(partsOrNull(unusablePresetNotice([usable], ran))).toBeNull();
		expect(partsOrNull(unusablePresetNotice([usable], null))).toBeNull();
	});
});

describe("修复失效的运行预设", () => {
	it("已不存在的参数单独列出（名称和保存的内容），值不符合类型的参数要求重新填写", () => {
		const repair = repairOf(invalid, decls);
		expect(repair.plainGone).toEqual([
			{ name: "region", text: "******" },
			{ name: "zone", text: "******" },
		]);
		expect(repair.kept).toEqual(["region", "zone"]);
		expect(Object.keys(repair.refill)).toEqual(["steps", "dry_run"]);
		expect(repair.plainRefill.steps).toContain("五十");
		expect(repair.plainRefill.steps).toContain("（number）");
	});

	it("可用的预设没有要修的地方", () => {
		const ok: PresetView = { ...invalid, status: "ok", problems: [] };
		expect(realRepairOf(ok, decls)).toEqual({ gone: [], kept: [], refill: {} });
	});

	it("表单里：已不存在的参数不进表单，值不符合类型的参数留空要求重新填写，其余照常带着保存的值", () => {
		const draft = repairDraft(invalid, decls);
		expect(draft.values).toEqual({ host: "10.0.0.8", steps: "", dry_run: false });
	});

	it("保存前要取消勾选已不存在的参数；取消勾选以后可以再勾回来", () => {
		let repair: Repair = realRepairOf(invalid, decls);
		const draft = repairDraft(invalid, decls);
		expect(repairErrors(repair, draft).gone).toContain("region");
		repair = keepGone(repair, "region", false);
		expect(repairErrors(repair, draft).gone).toContain("zone");
		expect(repairErrors(repair, draft).gone).not.toContain("region");
		repair = keepGone(repair, "zone", false);
		expect(repairErrors(repair, draft).gone).toBeUndefined();
		expect(keepGone(repair, "zone", true).kept).toEqual(["zone"]);
	});

	it("重新填写以后不再提示；取消勾选的参数不再提示", () => {
		let repair: Repair = realRepairOf(invalid, decls);
		const draft = repairDraft(invalid, decls);
		expect(Object.keys(repairErrors(repair, draft).values)).toEqual(["steps", "dry_run"]);

		repair = refilled(repair, "steps");
		expect(Object.keys(repairErrors(repair, draft).values)).toEqual(["dry_run"]);

		const { dry_run: _, ...unchecked } = draft.values;
		expect(repairErrors(repair, { ...draft, values: unchecked }).values).toEqual({});
	});
});

describe("参数现在是 secret、预设里存的是普通值（secret_value）", () => {
	const secretDecls: ParamDeclView[] = [
		{ name: "host", type: "string", required: true },
		{ name: "token", type: "string", secret: true },
	];
	const message = "参数 token 现在是 secret 参数，预设里存的是普通的值：要改成引用项目密钥";
	const stale: PresetView = {
		...invalid,
		params: [
			{ name: "host", secret: false, value: "10.0.0.8" },
			{ name: "token", secret: true, value: "******" },
		],
		problems: [{ param: "token", reason: "secret_value", message }],
	};

	it("这一行要求改填密钥名，提示用控制面写好的原因；填了密钥名以后不再提示", () => {
		let repair: Repair = realRepairOf(stale, secretDecls);
		expect(textValues(repair.refill)).toEqual({ token: message });
		expect(repair.gone).toEqual([]);
		const draft = repairDraft(stale, secretDecls);
		// 值不带进表单（打码的 ****** 不是值）：勾选着，密钥名是空的。
		expect(draft.values).toEqual({ host: "10.0.0.8" });
		expect(draft.refs).toEqual({ token: "" });
		expect(repairErrors(repair, draft).values).toEqual({ token: message });
		repair = refilled(repair, "token");
		expect(repairErrors(repair, draft).values).toEqual({});
	});

	it("原因照样显示在失效说明里", () => {
		expect(problemsText(stale.problems)).toBe(message);
	});
});

describe("引用项目密钥的预设参数", () => {
	const refDecls: ParamDeclView[] = [
		{ name: "host", type: "string", required: true },
		{ name: "token", type: "string", secret: true },
	];
	const preset: PresetView = {
		...invalid,
		params: [
			{ name: "host", secret: false, value: "10.0.0.8" },
			{ name: "token", secret: true, secret_ref: "api_token" },
			{ name: "old_key", secret: true, secret_ref: "legacy" },
		],
		problems: [{ param: "old_key", reason: "missing", message: "参数 old_key 已不存在" }],
	};

	it("已不存在的引用也能列出：内容写「密钥 名字」，没有值", () => {
		expect(repairOf(preset, refDecls).plainGone).toEqual([
			{ name: "old_key", text: "密钥 legacy" },
		]);
	});

	it("表单里带着引用的密钥名，不当成要重新填写的值", () => {
		const draft = repairDraft(preset, refDecls);
		expect(draft.refs).toEqual({ token: "api_token" });
		expect(repairOf(preset, refDecls).refill).toEqual({});
	});
});

describe("不阻止保存和使用的提示（warnings，#702）", () => {
	it("每条提示的说明是控制面写好的整段文字（分行保留），多条之间用固定的「；」连起来，不自己拼", () => {
		expect(
			partsText(
				warningsParts([
					{ code: "secret_params_too_large", message: "第一行\n第二行" },
					{ code: "secret_params_too_large", message: "另一条" },
				]),
			),
		).toBe("第一行\n第二行；另一条");
		expect(warningsParts([])).toEqual([]);
	});
});
