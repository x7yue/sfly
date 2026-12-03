// 用户管理页的两条源码守卫（#1090，高风险）：
// 1. 带明文密码的弹窗不经 `useMutation`：它把调用的参数放进共享的 MutationCache（进行中、成功、失败之后都在），
//    清输入框清不掉那一份；
// 2. 服务端回传的登录名、显示名不直接写进 JSX，都经 `MemberText` / `memberPlain`（和别处显示成员写的文字同一套办法）。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DIR = import.meta.dirname;
const read = (name: string) => readFileSync(join(DIR, name), "utf8");
const sources = readdirSync(DIR).filter((name) => name.endsWith(".tsx"));
const code = (text: string) =>
	text
		.split("\n")
		.filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
		.join("\n");

describe("带密码的弹窗不让密码进共享的缓存", () => {
	it("password-dialogs.tsx 不用 useMutation，也不调 mutate / mutateAsync", () => {
		const text = code(read("password-dialogs.tsx"));
		expect(text).not.toMatch(/useMutation/);
		expect(text).not.toMatch(/\.mutate(Async)?\(/);
		// 它直接调接口，请求体只在提交的闭包里。
		expect(text).toContain("callApi(usersApi.create");
		expect(text).toContain("callApi(usersApi.resetPassword");
	});

	it('提交之前先清掉密码的状态：setPassword("") 在 await callApi 之前', () => {
		const text = code(read("password-dialogs.tsx"));
		for (const call of ["callApi(usersApi.create", "callApi(usersApi.resetPassword"]) {
			const at = text.indexOf(call);
			const before = text.slice(0, at);
			expect(before.lastIndexOf('setPassword("")')).toBeGreaterThan(
				before.lastIndexOf("const body"),
			);
		}
	});
});

describe("服务端回传的登录名和显示名经不可信文字的处理", () => {
	it("users/*.tsx 里没有 {user.login_name}、{user.display_name} 这样直接写进 JSX 的", () => {
		for (const name of sources) {
			// 只查写在标签之间的 `{…}`（`text={…}`、`data-user={…}` 这样的属性值不显示）。
			const text = code(read(name));
			expect(text, name).not.toMatch(/(?<!=)\{\s*user\.(login_name|display_name)\s*\}/);
		}
	});

	it("显示登录名的地方都用 MemberText 或 memberPlain", () => {
		for (const name of sources) {
			const lines = code(read(name)).split("\n");
			lines.forEach((line, i) => {
				if (!line.includes("user.login_name") || line.includes("data-user=")) return;
				const around = lines.slice(Math.max(0, i - 1), i + 2).join("\n");
				expect(around, `${name}:${i + 1}`).toMatch(/MemberText|memberPlain/);
			});
		}
	});
});
