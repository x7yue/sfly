import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCOPES, VIA_NAME_PATTERN, VIA_UNKNOWN } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { SCOPE_SEPARATOR, scopeLabels, scopesText, TERM, viaLabel } from "./copy";

describe("viaLabel", () => {
	it("已知的 AI 编程助手显示名称，其他名称原样显示", () => {
		expect(viaLabel("claude-code")).toBe("经 Claude Code");
		expect(viaLabel("codex")).toBe("经 Codex");
		expect(viaLabel("my-assistant")).toBe("经 my-assistant");
	});

	it("请求头里有 agent/ 但名称不合格时控制面存的固定值 ?（不可能是合格的名称），和库里旧的不合格值一样显示「未知」（新旧一致）；unknown 本身是合格的名称，原样显示", () => {
		expect(viaLabel(VIA_UNKNOWN)).toBe("经 未知");
		expect(viaLabel("?")).toBe("经 未知");
		expect(viaLabel("unknown")).toBe("经 unknown");
		expect(viaLabel("co\u202edex")).toBe("经 未知");
	});

	it("名称恰好是对象自带的属性名时也原样显示", () => {
		expect(viaLabel("constructor")).toBe("经 constructor");
		expect(viaLabel("toString")).toBe("经 toString");
	});

	// 库里升级之前存下的旧值（#670 之前什么都能存）：显示时按同一个规则判断，不合格的写「未知」，不原样显示。
	// 字符都用码位造出来。
	it("旧值里有控制字符、双向控制字符、零宽空格、超长或符号的：不原样显示", () => {
		const c = (...points: number[]) => String.fromCodePoint(...points);
		for (const bad of [
			`codex${c(0x9b)}2J`,
			`codex${c(0x202e)}`,
			`co${c(0x200b)}dex`,
			`codex${c(0xe0067)}`,
			"a".repeat(65),
			"<b>codex</b>",
			"",
		]) {
			expect(viaLabel(bad), JSON.stringify(bad)).toBe("经 未知");
		}
		expect(viaLabel("a".repeat(64))).toBe(`经 ${"a".repeat(64)}`);
	});
});

describe("VIA_UNKNOWN", () => {
	it("不可能是合格的名称：和请求头里合格的名称分得开（#691 复审）", () => {
		expect(VIA_NAME_PATTERN.test(VIA_UNKNOWN)).toBe(false);
	});
});

describe("范围的写法（令牌列表）", () => {
	it("scopeLabels 是每个范围的中文名，scopesText 是用顿号连起来的同一串（列表里按范围分段排，换行只在顿号处）", () => {
		const scopes = SCOPES;
		const labels = scopeLabels(scopes);
		expect(labels).toHaveLength(scopes.length);
		expect(scopesText(scopes)).toBe(labels.join(SCOPE_SEPARATOR));
		expect(SCOPE_SEPARATOR).toBe("、");
		expect(scopesText(scopes.slice(0, 1))).toBe(scopeLabels(scopes.slice(0, 1))[0]);
		expect(scopesText([])).toBe("");
	});
});

const GLOSSARY = readFileSync(join(import.meta.dirname, "../../../../GLOSSARY.md"), "utf8");

/** `GLOSSARY.md` 的词条名 → 词条正文（到下一个词条为止）。词条名是行首的 `**词条**:`。 */
function glossaryEntries(): Map<string, string> {
	const entries = new Map<string, string>();
	const matches = [...GLOSSARY.matchAll(/^\*\*(.+?)\*\*:/gm)];
	for (const [index, match] of matches.entries()) {
		const name = match[1];
		if (name === undefined) continue;
		const start = (match.index ?? 0) + match[0].length;
		entries.set(name, GLOSSARY.slice(start, matches[index + 1]?.index ?? GLOSSARY.length));
	}
	return entries;
}

/**
 * 界面照契约原样用的短写：键是 `TERM` 的键，值是它对应的词条名（#439 CHK-16）。
 * 短写不是免检：词条正文里必须写明这个词，否则口径还是两份（如「secret 参数」正文里说界面上的开关也叫「secret」）。
 */
const SHORT_FORMS: Partial<Record<keyof typeof TERM, string>> = {
	secret: "secret 参数",
};

/** 不在 `GLOSSARY.md` 里的词，一条一个说法；空数组表示都对得上。 */
function termProblems(
	terms: Record<string, string>,
	shortForms: Partial<Record<string, string>> = SHORT_FORMS,
): string[] {
	const entries = glossaryEntries();
	const problems: string[] = [];
	for (const [key, word] of Object.entries(terms)) {
		const name = shortForms[key] ?? word;
		const body = entries.get(name);
		if (body === undefined) {
			problems.push(`${key}: 「${word}」不在 GLOSSARY.md 的词条里（应为词条名）`);
			continue;
		}
		if (shortForms[key] !== undefined && !body.includes(`「${word}」`)) {
			problems.push(`${key}: 「${word}」是「${name}」的短写，但词条正文没有写明`);
		}
	}
	return problems;
}

describe("TERM 与 GLOSSARY.md 一致（#439 CHK-16）", () => {
	it("词条按行首的 **词条**: 解析；先认两个一定有的，解析断了不会静默变绿", () => {
		const entries = glossaryEntries();
		expect(entries.has("场景")).toBe(true);
		expect(entries.has("secret 参数")).toBe(true);
	});

	it("TERM 的每个词都是 GLOSSARY.md 的词条名", () => {
		expect(termProblems(TERM)).toEqual([]);
	});

	it("短写表的键都是 TERM 的键：TERM 改了名字，短写表跟着报错", () => {
		expect(Object.keys(SHORT_FORMS).filter((key) => !(key in TERM))).toEqual([]);
	});

	it("不在 GLOSSARY 里的词会报出来（负例）", () => {
		expect(termProblems({ ...TERM, workflow: "工作流" })).toEqual([
			"workflow: 「工作流」不在 GLOSSARY.md 的词条里（应为词条名）",
		]);
	});

	it("短写没有在词条正文里写明也报出来（负例：短写不是免检）", () => {
		expect(termProblems({ secret: "secret" }, { secret: "场景" })).toEqual([
			"secret: 「secret」是「场景」的短写，但词条正文没有写明",
		]);
	});
});
