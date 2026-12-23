// 预设表单按参数名取值（#714）：参数名可以是 constructor、toString、__proto__，表单的值、错误、草稿都按自有键读写，
// 没有错误时不会读到原型上的函数、有错误时显示的是这个参数自己的错误。三个参数名各渲染一次，有错和没错两种。
import type { ParamDeclView, PresetView } from "@sfly/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { untrustedPartsPlain } from "#/lib/untrusted-text";
import { ParamField } from "#/run-drawer/ParamField";
import { presetFieldValue } from "#/run-drawer/trigger-form";
import { Dialog } from "@/components/ui/dialog";
import { presetParamParts } from "./preset-form";
import { PresetForm } from "./RunPresetsDialog";

// 表单按页面所在的项目取范围（地址里的项目，#499）：这里没有路由，项目固定成 default、还没读到范围。
vi.mock("#/lib/project", async (original) => ({
	...(await original<typeof import("#/lib/project")>()),
	useProject: () => "default",
	useProjectScopes: () => ({ known: false, why: "loading" }),
}));

const NAMES = ["constructor", "toString", "__proto__"] as const;

const decl = (name: string): ParamDeclView => ({
	name,
	type: "number",
	required: false,
	secret: false,
});

const render = (props: Parameters<typeof PresetForm>[0]) =>
	renderToStaticMarkup(
		createElement(
			QueryClientProvider,
			{ client: new QueryClient() },
			// 表单里的标题、说明是对话框的部件：放进一个打开的对话框根里。
			createElement(Dialog, { open: true }, createElement(PresetForm, props)),
		),
	);

describe("预设表单：和对象原型同名的参数名", () => {
	for (const name of NAMES) {
		it(`${name}：没有错误时照常渲染，不显示错误`, () => {
			const html = render({
				orchestrationId: "o",
				decls: [decl(name)],
				onCancel: () => {},
				onSaved: () => {},
			});
			expect(html).toContain(name);
			expect(html).not.toContain('aria-invalid="true"');
			expect(html).not.toContain("function");
		});

		it(`${name}：保存的值不符合现在的类型时，这一行显示它自己的错误`, () => {
			const preset: PresetView = {
				id: "p",
				name: "旧预设",
				description: "",
				status: "invalid",
				problems: [{ param: name, reason: "type_mismatch", message: `参数 ${name} 的类型变了` }],
				params: [{ name, secret: false, value: "五十" }],
				updated_at: "2026-01-01T00:00:00.000Z",
				updated_by: "tester",
			} as unknown as PresetView;
			const html = render({
				orchestrationId: "o",
				decls: [decl(name)],
				preset,
				onCancel: () => {},
				onSaved: () => {},
			});
			expect(html).toContain('aria-invalid="true"');
			expect(html).toContain("不符合现在的类型");
			expect(html).not.toContain("function");
		});
	}
});

describe("编辑预设时的提示（warnings，#702）：用它触发会被拒绝", () => {
	const message = [
		"运行预设「大的」的 secret 参数的值（其余参数用默认值）太多或太长，用它触发会被拒绝：所有写法合计约 41000 个字符（这个数是所有写法合计的，对象、数组会是它自身大小的好几倍，见文档「secret 参数的大小上限」），超过上限 30000 个字符。",
		"占得最多的是 参数 token（约 41000 个字符）。",
		"怎么办：缩短这些值；不要把整份大的 JSON 或整个文件放进一个 secret 参数。",
	].join("\n");
	const preset = (warnings: PresetView["warnings"]): PresetView => ({
		id: "p",
		name: "大的",
		description: "",
		status: "ok",
		problems: [],
		params: [{ name: "token", secret: true, secret_ref: "big-token" }],
		warnings,
		updated_at: "2026-01-01T00:00:00.000Z",
		updated_by: "tester",
	});
	const token: ParamDeclView = { name: "token", type: "string", required: false, secret: true };

	it("提示是三行正文：换行留在文字里（分行由样式排版），不写成 U+000A；不阻断保存：保存按钮照常可点", () => {
		const html = render({
			orchestrationId: "o",
			decls: [token],
			preset: preset([{ code: "secret_params_too_large", message }]),
			onCancel: () => {},
			onSaved: () => {},
		});
		// 控制面写好的整段三行正文原样出现（换行替换成空格就对不上了）
		expect(html).toContain(message);
		// 正文模式（untrusted(…, "text")）：换行是排版，不是写出来给人看的控制字符
		expect(html).not.toContain('data-slot="hidden-character"');
		expect(html).not.toContain("U+000A");
		expect(html).not.toContain('disabled=""');
	});

	it("没有提示的预设：表单里没有这一段", () => {
		const html = render({
			orchestrationId: "o",
			decls: [token],
			preset: preset([]),
			onCancel: () => {},
			onSaved: () => {},
		});
		expect(html).not.toContain("占得最多的是");
	});
});

describe("预设参数的值：对象和数组里的字符串在自己的边界上处理", () => {
	it("嵌套的键和值开头的零宽连接符写出来；先整段 JSON 化再处理会漏掉", () => {
		const ZWJ = String.fromCodePoint(0x200d);
		const value = { [`${ZWJ}k`]: [`${ZWJ}v`] };
		expect(untrustedPartsPlain(presetParamParts({ name: "cfg", secret: false, value }))).toBe(
			'{"⟨U+200D⟩k":["⟨U+200D⟩v"]}',
		);
	});
});

describe("运行抽屉里预设参数预填与临时修改显示", () => {
	const json: ParamDeclView = { name: "cfg", type: "json", required: false, secret: false };
	const secret: ParamDeclView = { name: "token", type: "string", required: true, secret: true };

	it("JSON 预设参数预填进可编辑文本框：字符串「false」和布尔值 false、字符串「[]」和空数组分得开", () => {
		expect(presetFieldValue(json, { name: "cfg", secret: false, value: "false" })).toBe('"false"');
		expect(presetFieldValue(json, { name: "cfg", secret: false, value: false })).toBe("false");
		expect(presetFieldValue(json, { name: "cfg", secret: false, value: "[]" })).toBe('"[]"');
		expect(presetFieldValue(json, { name: "cfg", secret: false, value: [] })).toBe("[]");
	});

	it("修改过的预设参数显示「已临时修改」与「恢复预设值」按钮，引用密钥参数留空提示沿用预设密钥", () => {
		const html = renderToStaticMarkup(
			createElement(ParamField, {
				param: secret,
				value: "",
				presetRef: "prod-token",
				overridden: true,
				onResetPreset: () => {},
			}),
		);
		expect(html).toContain("留空沿用预设密钥 prod-token");
		expect(html).toContain("已临时修改");
		expect(html).toContain("恢复预设值");
		expect(html).not.toContain("readonly");
	});
});
