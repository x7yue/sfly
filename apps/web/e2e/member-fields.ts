import type { Locator, Page } from "@playwright/test";
import { MEMBER_FIELD, type MemberField } from "../src/lib/member-fields";
import { foldTextLayout, type UntrustedMode, untrustedPlain } from "../src/lib/untrusted-text";
import { expect } from "./fixtures";
import { expectNoUnsafeText } from "./untrusted-support";

// 成员写的名称和正文的端到端检查共用（#714）。所有区域都只经这里断言：先在区域里定位到**这个字段的值**的可见转写（找不到就失败），
// 再查这个区域有没有原样留下的有害字符。只扫描、不先定位的写法不允许出现在用例里：字段没有显示出来时，查不到有害字符也不算通过。

/** 字段的值：单行的名字，还是多行的正文（换行、制表符是排版，不写出来）。 */
type FieldMode = UntrustedMode;

/**
 * 夹具里的一个字段：名字（用来核对「字段 × 区域」表）、字段表里的哪个字段、值、单行还是多行。单行还是多行不在用例里写，
 * 取字段表（`MEMBER_FIELD`），和控制台显示时用的是同一张表；src/lib/untrusted-sites.test.ts 的区域清单登记的也是这张表里的字段。
 */
export interface Field {
	name: string;
	field: MemberField;
	value: string;
	mode: FieldMode;
}

const ZWJ = String.fromCodePoint(0x200d);
const ZWSP = String.fromCodePoint(0x200b);

/**
 * 成员写的一个字段的值，`label` 是这个值独有的字，一个字段的断言不会被另一个字段的显示满足。开头都是零宽连接符（看位置的），
 * 都有零宽空格（无条件拒绝的）。单行的名字中间有制表符（排版的，单行里要写出来）；多行的正文中间有换行和制表符（照常显示）。
 * `oneLine`：值要经只收一行的接口写进去（参数的说明保存版本时只能写一行），多行的字段也给一行的值。
 */
export function memberField(
	field: MemberField,
	name: string,
	label: string,
	options: { oneLine?: boolean } = {},
): Field {
	const mode = MEMBER_FIELD[field];
	const value =
		mode === "line" || options.oneLine
			? `${ZWJ}${label}\t甲${ZWSP}乙`
			: `${ZWJ}${label}\n第二行\t甲${ZWSP}乙`;
	return { name, field, value, mode };
}

/**
 * 显示的写法：`fold`：多行的正文放进了单行的地方，排版的字符折成空格；`line`：不管字段表，按单行写（换行、制表符也写出来），
 * 例如版本对比里参数的说明按单行的值显示。
 */
export interface ShownAs {
	fold?: boolean;
	line?: boolean;
}

/** 页面上显示出来的样子（看不见的字符写成 `⟨U+200B⟩`，复制出去也是这样）。 */
export const shown = (field: Field, options: ShownAs = {}): string =>
	options.fold
		? untrustedPlain(foldTextLayout(field.value))
		: untrustedPlain(field.value, options.line ? "line" : field.mode);

/** 「字段 × 区域」：每断言一处记一格，用例末尾核对每格都断言过。 */
export class Coverage {
	readonly #done = new Set<string>();
	constructor(readonly expected: ReadonlyArray<readonly [Field, string]>) {}

	mark(field: Field, region: string) {
		this.#done.add(`${field.name} @ ${region}`);
	}

	/** 列出的每一格都断言过。 */
	verify() {
		const missing = this.expected
			.map(([field, region]) => `${field.name} @ ${region}`)
			.filter((cell) => !this.#done.has(cell));
		expect(missing, "这些「字段 × 区域」没有断言到").toEqual([]);
	}
}

const textOf = (locator: Locator) => locator.evaluate((el) => el.textContent ?? "");

/** 区域里显示着这个字段的值（文字里能找到它的可见转写），区域里没有原样留下的有害字符。 */
export async function expectField(
	page: Page,
	coverage: Coverage,
	region: { name: string; locator: Locator },
	field: Field,
	options: ShownAs = {},
) {
	const want = shown(field, options);
	await expect
		.poll(() => textOf(region.locator), { message: `${region.name}里没有显示 ${field.name}` })
		.toContain(want);
	await expectNoUnsafeText(page, region.locator, `${region.name}：`);
	coverage.mark(field, region.name);
}

/** 属性（读屏名称、悬停提示、`<option>` 的文字）里写的是这个字段的值的纯文字转写。 */
export async function expectFieldAttribute(
	coverage: Coverage,
	region: { name: string; locator: Locator },
	attribute: string,
	field: Field,
) {
	const want = untrustedPlain(field.value);
	await expect
		.poll(() => region.locator.getAttribute(attribute), {
			message: `${region.name}的 ${attribute} 里没有 ${field.name}`,
		})
		.toContain(want);
	coverage.mark(field, region.name);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 差异行（版本对比、保存冲突）：在 `scope` 里按字段名找到那一行，改前的值在 `del` 里、改后的值在 `ins` 里，两边都要给。
 * 行标签要么只有字段名（保存冲突弹窗的差异列表），要么是「节点名 · 字段名」（版本历史的字段级 diff，04-G）。
 */
export async function expectDiffRow(
	page: Page,
	coverage: Coverage,
	region: { name: string; locator: Locator },
	label: string,
	change: { before: Field; after: Field },
	options: ShownAs = {},
) {
	const row = region.locator
		.getByText(label, { exact: true })
		.or(region.locator.getByText(new RegExp(` · ${escapeRegExp(label)}$`)))
		.locator("xpath=..");
	await expectField(
		page,
		coverage,
		{ name: `${region.name}的${label}（改前）`, locator: row.locator("del") },
		change.before,
		options,
	);
	await expectField(
		page,
		coverage,
		{ name: `${region.name}的${label}（改后）`, locator: row.locator("ins") },
		change.after,
		options,
	);
}
