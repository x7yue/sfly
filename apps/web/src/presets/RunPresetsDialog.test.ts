// 预设表单按参数名取值（#714）：参数名可以是 constructor、toString、__proto__，表单的值、错误、草稿都按自有键读写，
// 没有错误时不会读到原型上的函数、有错误时显示的是这个参数自己的错误。三个参数名各渲染一次，有错和没错两种。
import type { ParamDeclView, PresetView } from "@sfly/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { untrustedPartsPlain } from "#/lib/untrusted-text";
import { ParamField } from "#/run-drawer/ParamField";
import { Dialog } from "@/components/ui/dialog";
import { lockedText, presetParamParts } from "./preset-form";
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

describe("预设参数的值：对象和数组里的字符串在自己的边界上处理", () => {
	it("嵌套的键和值开头的零宽连接符写出来；先整段 JSON 化再处理会漏掉", () => {
		const ZWJ = String.fromCodePoint(0x200d);
		const value = { [`${ZWJ}k`]: [`${ZWJ}v`] };
		expect(untrustedPartsPlain(presetParamParts({ name: "cfg", secret: false, value }))).toBe(
			'{"⟨U+200D⟩k":["⟨U+200D⟩v"]}',
		);
	});
});

describe("运行抽屉里锁定的值：已知是 JSON 的值写成 JSON", () => {
	const json: ParamDeclView = { name: "cfg", type: "json", required: false, secret: false };
	const locked = (value: unknown) => lockedText({ name: "cfg", secret: false, value }, json);
	/** 锁定的控件本身（只读的输入框）显示的文字。 */
	const shown = (value: unknown) => {
		const html = renderToStaticMarkup(
			createElement(ParamField, {
				param: json,
				value: "",
				refText: locked(value),
				lockedBy: "预设",
			}),
		);
		return /value="([^"]*)"/.exec(html.replaceAll("&quot;", "'"))?.[1];
	};

	it("字符串「false」和布尔值 false、字符串「[]」和空数组显示得不一样", () => {
		expect(shown("false")).toBe("'false'");
		expect(shown(false)).toBe("false");
		expect(shown("[]")).toBe("'[]'");
		expect(shown([])).toBe("[]");
	});

	it("字符串参数的值是它自己（不加引号）", () => {
		const text: ParamDeclView = { name: "host", type: "string", required: false, secret: false };
		expect(lockedText({ name: "host", secret: false, value: "false" }, text)).toBe("false");
	});
});
