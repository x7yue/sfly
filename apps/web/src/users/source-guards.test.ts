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

	it("密码输入框非受控，密码不进组件状态：没有 setPassword / setAgain，PasswordFields 不给输入框 value", () => {
		const dialogs = code(read("password-dialogs.tsx"));
		expect(dialogs).not.toMatch(/\bsetPassword\b|\bsetAgain\b/);
		expect(dialogs).not.toMatch(/const \[(password|again)\b/);
		expect(code(read("PasswordFields.tsx"))).not.toMatch(/\bvalue=/);
	});

	it("提交经 submitSecret：取值清空在请求之前、过期的请求不碰界面（顺序和行为见 submit.test.ts）", () => {
		const text = code(read("password-dialogs.tsx"));
		expect(text.match(/submitSecret\(/g)).toHaveLength(2);
		expect(text.match(/takePasswords\(refs\)/g)).toHaveLength(2);
		expect(text.match(/gate: gate\.current/g)).toHaveLength(2);
		expect(text.match(/onStaleDone:/g)).toHaveLength(2);
		// 关闭的每条路径（close、父组件直接置 open=false 的 effect）都经 cleanup：请求过期、两个密码框当场清空、状态清零。
		expect(text.match(/gate\.current\.reset\(\)/g)).toHaveLength(2);
		expect(text.match(/clearPasswords\(refs\)/g)).toHaveLength(2);
		expect(text.match(/cleanup\.current\(\)/g)).toHaveLength(4);
		// 父组件直接置 open=false 的清理在布局阶段（绘制之前），不是普通 effect。时机本身由 e2e 的「父组件直接把 open 置成 false」验证。
		expect(text).not.toMatch(/\buseEffect\(/);
		expect(text.match(/useLayoutEffect\(/g)).toHaveLength(2);
	});

	it("请求状态里只有「进行中」和给人看的一句话：不保存错误对象（带 details、cause）", () => {
		const text = code(read("password-dialogs.tsx"));
		expect(text).not.toMatch(/error:\s*unknown|failed:\s*boolean|setRequest\(\{[^}]*\berror\b/);
		expect(text).toContain("message: string | undefined");
		// 捕获处换成一句话：describe 是 userActionError。
		expect(text.match(/describe: \(error\) => userActionError\(/g)).toHaveLength(2);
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
