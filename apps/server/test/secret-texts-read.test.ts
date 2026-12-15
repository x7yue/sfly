// 读取时的打码（#479、#517、#631、#622）：打不打码只看完整的出现，一次读取共用一份预算，secret 值与令牌原值
// 一次打码，Agent 拆开的超长行每一段带上下文。规则见 docs/SEMANTICS.md §2.1。值都是明显的假值。

import { ACTION_LIMITS, TOKEN_VALUE_PATTERN } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { actionField, actionName, actionReason, maskedAction } from "../src/actions/action-text.js";
import {
	buildAutomaton,
	MAX_AUTOMATON_CHARS,
	MAX_SPANS,
	maskedByAutomaton,
	mergeSpans,
	scanSpans,
} from "../src/logs/aho-corasick.js";
import {
	charCount,
	clearSecretSetCache,
	maskRecord,
	maskTokens,
	NO_SECRETS,
	OVERSIZE_NOTICE,
	READ_MASKS,
	SECRET_MASK,
	SET_CACHE_MAX_BYTES,
	type SecretSet,
	secretLimits,
	secretSetOf,
	WorkBudget,
} from "../src/logs/secrets.js";
import { withSecretLimitsSync } from "./support/secret-limits.js";

const MASK = SECRET_MASK;
/** 一个值（单独作为 secret 参数）的打码器。 */
const setOf = (...values: unknown[]): SecretSet => secretSetOf(values);

describe("打不打码只看完整的出现：部分匹配不影响输出（输出里有没有掩码不能成为猜 secret 值的依据）", () => {
	const { nameChars, valueChars, reasonChars } = ACTION_LIMITS;
	/** 两组长度、形状相同、内容不同的 secret 值（都是假值）：对不含任何完整出现的文字，输出必须逐字相同。 */
	const sets = {
		first: [
			"FAKE-tok-0123456789abcdef",
			"mnpqrs",
			"p4ss",
			{ password: "FAKE-obj-pass-value", user: "fake-user" },
			8260413,
		],
		second: [
			"GONE-tok-9876543210fedcba",
			"uvwxyz",
			"q7tt",
			{ password: "GONE-obj-pass-value", user: "gone-user" },
			5984062,
		],
	};
	/** 每个值的每种写法：作为文字里的「半截」的来源。 */
	// 对象整段写法的半截只取到叶子的值写完之前（写完了就是完整的出现）
	const sources = [
		"FAKE-tok-0123456789abcdef",
		"mnpqrs",
		"p4ss",
		'{"password":"FAKE-obj-pass-va',
		"8260413",
	];

	/** 文字：各种半截的结尾、带掩码的、正好到上限的、半截在开头的。没有任何一个含有完整的值。 */
	const texts = (limit: number): string[] => {
		const out: string[] = [];
		for (const source of sources) {
			for (let kept = 1; kept < source.length; kept++) {
				const part = source.slice(0, kept);
				out.push(
					`${"x".repeat(limit - kept)}${part}`, // 正好到上限，结尾是值的前缀
					`${MASK} ${part}`, // 带掩码、没到上限
					`${"y".repeat(limit - kept - 1)}${MASK}${part}`.slice(0, limit), // 带掩码、到上限
					`${part}${"z".repeat(limit - kept)}`, // 值的前缀在开头
					`${"w".repeat(10)}${part}…`, // 带「…」
				);
			}
			out.push(`${"x".repeat(limit)}`, source.slice(1), source.slice(0, -1));
		}
		return out;
	};

	const setsOf = () => [secretSetOf(sets.first), secretSetOf(sets.second)] as const;

	it("mask：对不含完整出现的文字，两组不同的值给出同样的输出，而且就是原文", () => {
		const [a, b] = setsOf();
		for (const limit of [nameChars, valueChars, 500, reasonChars]) {
			for (const text of texts(limit)) {
				const out = a.mask(text);
				expect(out, JSON.stringify(text.slice(-30))).toBe(b.mask(text));
				expect(out, JSON.stringify(text.slice(-30))).toBe(text);
			}
		}
	});

	it("写入时的名称、字段、失败原因和读取时再打一遍的名称、字段、失败原因：同样，输出只取决于完整的出现和长度上限", () => {
		const [a, b] = setsOf();
		const cut = (text: string, limit: number) => Array.from(text).slice(0, limit).join("");
		for (const text of texts(nameChars)) {
			expect(actionName(text, a)).toBe(actionName(text, b));
			expect(actionName(text, a)).toBe(cut(text, nameChars));
		}
		for (const text of texts(valueChars)) {
			expect(actionField(text, text, a)).toEqual(actionField(text, text, b));
			expect(actionField(text, text, a)[1]).toBe(cut(text, valueChars));
		}
		for (const text of texts(reasonChars)) {
			const out = actionReason(text, a);
			expect(out).toBe(actionReason(text, b));
			expect(out).toBe(
				Array.from(text).length > reasonChars ? `${cut(text, reasonChars - 1)}…` : text,
			);
		}
		for (const text of texts(nameChars)) {
			const action = {
				id: 1,
				parent: null,
				depth: 0,
				name: text,
				fields: { [text]: text },
				reason: text,
				started_at: "2026-01-01T00:00:01.000Z",
				agent_started_at: "2026-01-01T00:00:01.000Z",
				ended_at: "2026-01-01T00:00:02.000Z",
				agent_ended_at: "2026-01-01T00:00:02.000Z",
				duration_ms: 1000,
				result: "failed" as const,
			};
			expect(maskedAction(action, a)).toEqual(maskedAction(action, b));
			expect(maskedAction(action, a)).toEqual(action);
		}
	});

	it("完整出现的值照常换掉；值的一部分挨着完整的出现也只换完整的那一段", () => {
		const [a] = setsOf();
		const full = "FAKE-tok-0123456789abcdef";
		expect(a.mask(`${"x".repeat(nameChars - full.length)}${full}`)).toBe(
			`${"x".repeat(nameChars - full.length)}${MASK}`,
		);
		expect(a.mask(`${full} then FAKE-to`)).toBe(`${MASK} then FAKE-to`);
		expect(a.mask(`GONE-tok- ${full}`)).toBe(`GONE-tok- ${MASK}`);
	});
});

describe("读取的预算：一次读取共用一份，只记完整的出现的段数，用完之后有完整出现的文字整段盖住，没有的原样（#517）", () => {
	let seed = 7;
	const random = (n: number): number => {
		seed = (seed * 1664525 + 1013904223) % 4294967296;
		return Math.floor((seed / 4294967296) * n);
	};
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	const word = (n: number) =>
		Array.from({ length: n }, () => alphabet[random(alphabet.length)]).join("");
	const rep = (c: string, n: number) => c.repeat(n);
	/** 几千个键的 secret 对象：一个值 20 个字符（假值）；`prefix` 是共同的开头（空串是互不相干的随机串）。 */
	const bigObject = (keys: number, prefix: string) =>
		Object.fromEntries(
			Array.from({ length: keys }, (_, i) => [`key_${i}`, `${prefix}${word(20)}`]),
		);
	const detail = (reason: string) => ({
		id: 1,
		parent: null,
		depth: 0,
		name: rep("n", 64),
		fields: Object.fromEntries(
			Array.from({ length: 8 }, (_, f) => [`${rep("k", 60)}${f}`, word(256)]),
		),
		reason,
		started_at: "2026-01-01T00:00:01.000Z",
		agent_started_at: "2026-01-01T00:00:01.000Z",
		ended_at: "2026-01-01T00:00:02.000Z",
		agent_ended_at: "2026-01-01T00:00:02.000Z",
		duration_ms: 1000,
		result: "failed" as const,
	});

	it("字符数不分配数组：和 Array.from 的码点数一致（emoji、孤立的代理项、空串）", () => {
		const units = ["a", "😀", "\ud83d", "\ude00", "中", "\u0000", "é"];
		for (let i = 0; i < 2000; i++) {
			const text = Array.from({ length: random(12) }, () => units[random(units.length)]).join("");
			expect(charCount(text), JSON.stringify(text)).toBe(Array.from(text).length);
		}
		expect(charCount("")).toBe(0);
	});

	it("没用完预算时：带预算的视图和原来的集合打码结果逐条相同", () => {
		const set = setOf("zebra-late-value", { env: "fake-env-value", user: "fake-user" }, 8260413);
		const view = set.withBudget();
		expect(view).not.toBe(set);
		expect(view.texts).toBe(set.texts);
		for (const text of [
			"nothing here",
			"load zebra-late-value ok",
			'cfg={"env":"fake-env-value","user":"fake-user"}',
			"pin 8260413",
			"",
		]) {
			expect(view.mask(text), text).toBe(set.mask(text));
		}
		// 没有要打码的东西时返回自己
		expect(NO_SECRETS.withBudget()).toBe(NO_SECRETS);
	});

	it("默认的预算取读取预算的上限：2^20 段；每个视图默认有自己的一份，也可以几个视图共用", () => {
		expect(new WorkBudget().masks).toBe(READ_MASKS);
		expect(READ_MASKS).toBe(1 << 20);
		const a = setOf("alpha-secret-aaa");
		const b = setOf("bravo-secret-bbb");
		const one = a.withBudget();
		one.mask("x alpha-secret-aaa y alpha-secret-aaa");
		// 另一个视图有自己的预算
		const other = new WorkBudget(1);
		expect(a.withBudget(other).mask("p alpha-secret-aaa q")).toBe(`p ${MASK} q`);
		expect(other.masks).toBe(0);
		expect(a.withBudget().mask("p alpha-secret-aaa q alpha-secret-aaa r")).toBe(
			`p ${MASK} q ${MASK} r`,
		);
		// 共用一份：两个集合的视图记在同一份上
		const shared = new WorkBudget(3);
		const viewA = a.withBudget(shared);
		const viewB = b.withBudget(shared);
		viewA.mask("p alpha-secret-aaa q alpha-secret-aaa");
		expect(shared.masks).toBe(1);
		expect(viewB.mask("bravo-secret-bbb x bravo-secret-bbb")).toBe(MASK);
		expect(shared.masks).toBe(0);
		expect(viewA.mask("alpha-secret-aaa")).toBe(MASK);
		// 用完之后没有完整出现的文字照常
		expect(viewA.mask("clean")).toBe("clean");
		expect(viewB.mask("")).toBe("");
	});

	it("没有扫过的字符数的预算：文字再长、再多，没有完整出现的都原样，也不用掉预算（运行视图里 40 个任务各输出 1 MiB 也一个不盖）", () => {
		const budget = new WorkBudget(5);
		const view = setOf("alpha-secret-aaa", { k: "v".repeat(500) }).withBudget(budget);
		for (const length of [1, 10, 4096, 100_000, 5_000_000]) {
			expect(view.mask(rep("z", length))).toBe(rep("z", length));
		}
		expect(view.mask("")).toBe("");
		expect(budget.masks).toBe(5);
		const MiB = 1024 * 1024;
		const run = secretSetOf(["fake-secret-value-123"]).withBudget();
		for (let i = 0; i < 40; i++) {
			const out = maskRecord({ report: `report ${i} ${rep("y", MiB - 20)}` }, run);
			expect(out.report === MASK, `第 ${i} 个任务`).toBe(false);
		}
	});

	it("预算刚好够和差一段：刚好够的照常，差一段的整段盖住，预算归零；用完之后没有完整出现的文字原样", () => {
		const set = setOf("alpha-secret-aaa");
		const text = "a alpha-secret-aaa b alpha-secret-aaa c alpha-secret-aaa d";
		const enough = new WorkBudget(3);
		expect(set.withBudget(enough).mask(text)).toBe(`a ${MASK} b ${MASK} c ${MASK} d`);
		expect(enough.masks).toBe(0);
		const short = new WorkBudget(2);
		const view = set.withBudget(short);
		expect(view.mask(text)).toBe(MASK);
		expect(short.masks).toBe(0);
		// 用完之后：有完整出现的整段盖住，没有的原样（不论多长）
		expect(view.mask("one alpha-secret-aaa and more")).toBe(MASK);
		expect(view.mask(`clean ${rep("z", 100_000)}`)).toBe(`clean ${rep("z", 100_000)}`);
		// 差一段的预算没有因为这次失败而被扣掉一部分之后又放行：再来一段完整的出现也不行
		const two = new WorkBudget(2);
		const twoView = set.withBudget(two);
		expect(twoView.mask("x alpha-secret-aaa y")).toBe(`x ${MASK} y`);
		expect(two.masks).toBe(1);
		expect(twoView.mask("p alpha-secret-aaa q alpha-secret-aaa")).toBe(MASK);
	});

	it("scanSpans 的上限是闭区间：段数等于上限时照常，多一段就放弃（返回 -1）", () => {
		const automaton = buildAutomaton(["abc"]) as NonNullable<ReturnType<typeof buildAutomaton>>;
		const text = "abc.abc.abc";
		expect(scanSpans(automaton, text, 3)).toBe(3);
		expect(scanSpans(automaton, text, 4)).toBe(3);
		expect(scanSpans(automaton, text, 2)).toBe(-1);
		expect(scanSpans(automaton, text, 0)).toBe(-1);
		expect(scanSpans(automaton, "no match", 0)).toBe(0);
		// 重叠的合成一段：只算一段
		const periodic = buildAutomaton(["abab"]) as NonNullable<ReturnType<typeof buildAutomaton>>;
		expect(scanSpans(periodic, "ababababab", 1)).toBe(1);
	});

	it("完整的出现按段数计入：段数超过剩下的，这段文字整段盖住；没有完整出现的文字不受影响", () => {
		const set = setOf("alpha-secret-aaa");
		const budget = new WorkBudget(3);
		const view = set.withBudget(budget);
		expect(view.mask("a alpha-secret-aaa b alpha-secret-aaa")).toBe(`a ${MASK} b ${MASK}`);
		expect(budget.masks).toBe(1);
		// 重叠的合成一段：只算一段
		expect(view.mask("alpha-secret-aaa")).toBe(MASK);
		expect(budget.masks).toBe(0);
		// 没有完整出现的照常，有完整出现的整段盖住
		expect(view.mask("nothing here")).toBe("nothing here");
		expect(view.mask("one alpha-secret-aaa and more")).toBe(MASK);
		expect(view.mask("nothing here either")).toBe("nothing here either");
	});

	it("一页日志：每行出现一个 secret 值，预算只够前 40 行，前面的行照常，后面的整行盖住；整页没有完整的出现时一行不盖", () => {
		const set = setOf("alpha-secret-aaa");
		const lines = Array.from(
			{ length: 100 },
			(_, i) => `line ${i} alpha-secret-aaa ${rep("z", 90)}`,
		);
		const view = set.withBudget(new WorkBudget(40));
		const masked = lines.map((line) => view.mask(line) === MASK);
		expect(masked.slice(0, 40).every((m) => !m)).toBe(true);
		expect(masked.slice(40).every((m) => m)).toBe(true);
		const clean = set.withBudget(new WorkBudget(1));
		for (let i = 0; i < 1000; i++) expect(clean.mask(`line ${i} ${rep("z", 4000)}`)).not.toBe(MASK);
	});

	describe("正常但大的值集合：读取一页不整段盖住（用默认的预算）", () => {
		const secretKinds = [
			["fake- 开头", "fake-"],
			["互不相干的随机串", ""],
		] as const;

		for (const [kind, prefix] of secretKinds) {
			const object = bigObject(5000, prefix);

			it(`${kind}的 5000 个键的 secret 对象：不超过总长上限；日志一页 300 行各 4000 个字符、一页 1000 行各 2000 个字符、一页 1000 行各 4000 个字符，一行不盖`, () => {
				const set = secretSetOf([object]);
				expect(set.oversize).toBe(false);
				expect(set.texts.reduce((n, t) => n + t.length, 0)).toBeLessThanOrEqual(
					MAX_AUTOMATON_CHARS,
				);
				for (const [lines, chars] of [
					[300, 4000],
					[1000, 2000],
					[1000, 4000],
				] as const) {
					const budget = new WorkBudget();
					const view = set.withBudget(budget);
					const text = word(chars);
					let masked = 0;
					for (let i = 0; i < lines; i++) if (view.mask(text) === MASK) masked += 1;
					expect(masked, `${lines} 行 × ${chars} 个字符`).toBe(0);
					expect(budget.masks, `${lines} 行 × ${chars} 个字符`).toBe(READ_MASKS);
				}
			});

			it(`${kind}的 5000 个键的 secret 对象：动作一页 500 条、失败原因各 4000 个字符（名称、字段也都在），一条不盖`, () => {
				const view = secretSetOf([object]).withBudget();
				const reason = word(4000);
				let masked = 0;
				for (let i = 0; i < 500; i++) {
					const out = maskedAction(detail(reason), view);
					if (out.reason === MASK || out.name === MASK) masked += 1;
				}
				expect(masked).toBe(0);
			});

			it(`${kind}的 5000 个键的 secret 对象：一个运行 200 个任务、每个输出一段 5000 个字符的报告，一个不盖；24 个任务各输出 1 MiB 也一个不盖`, () => {
				const view = secretSetOf([object]).withBudget();
				let masked = 0;
				for (let i = 0; i < 200; i++) {
					const out = maskRecord({ report: word(5000) }, view);
					if (out.report === MASK) masked += 1;
				}
				expect(masked).toBe(0);
				const big = rep("y", 1024 * 1024 - 20);
				for (let i = 0; i < 24; i++) {
					expect(maskRecord({ report: `report ${i} ${big}` }, view).report).not.toBe(MASK);
				}
			}, 30_000);
		}

		it("证书量级：50 个各 4 KB 的 PEM 证书加 100 个字符串，不超过总长上限，一页 1000 行各 4000 个字符也一行不盖", () => {
			const pem = () => {
				const body = Array.from({ length: 64 }, () => word(64)).join("\n");
				return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
			};
			const certs = Array.from({ length: 50 }, pem);
			const tokens = Array.from({ length: 100 }, (_, i) => `fake-token-${i}-${word(20)}`);
			const set = setOf(...certs, ...tokens);
			expect(set.oversize).toBe(false);
			expect(set.mask(`x ${certs[7]} y`)).toBe(`x ${MASK} y`);
			expect(set.mask(`x ${tokens[3]} y`)).toBe(`x ${MASK} y`);
			const budget = new WorkBudget();
			const view = set.withBudget(budget);
			const text = word(4000);
			for (let i = 0; i < 1000; i++) expect(view.mask(text)).toBe(text);
			expect(budget.masks).toBe(READ_MASKS);
		});

		it("病态的值集合一样便宜：1000 个各 1000 个字符、开头都是 a，一页 1000 行各 4096 个 a，一行不多盖，记的预算和别的集合一样", () => {
			const pathological = Array.from({ length: 1000 }, () => `${rep("a", 990)}${word(10)}`);
			const budget = new WorkBudget();
			const view = setOf(...pathological).withBudget(budget);
			const line = rep("a", 4096);
			let masked = 0;
			const started = performance.now();
			for (let i = 0; i < 1000; i++) if (view.mask(line) === MASK) masked += 1;
			// 耗时只是兜底的检查；确定的断言是下面两条
			expect(performance.now() - started, "一页").toBeLessThan(5000);
			expect(masked).toBe(0);
			expect(budget.masks).toBe(READ_MASKS);
		});
	});

	it("读取预算的上限可以调小（只给测试用）：新建的预算取调小之后的数，真实读取出口因此用几十条文字就能用完预算", () => {
		withSecretLimitsSync({ readMasks: 5 }, () => {
			const budget = new WorkBudget();
			expect(budget.masks).toBe(5);
			const view = setOf("alpha-secret-aaa").withBudget(budget);
			expect(view.mask(`${rep("alpha-secret-aaa ", 5)}`)).toBe(`${rep(`${MASK} `, 5)}`);
			expect(view.mask("alpha-secret-aaa")).toBe(MASK);
		});
		expect(new WorkBudget().masks).toBe(READ_MASKS);
		expect(secretLimits.readMasks).toBe(READ_MASKS);
		expect(secretLimits.cacheBytes).toBe(SET_CACHE_MAX_BYTES);
	});

	it("清掉值集合的缓存（只给测试用）：之后问同样的值是新建的另一个对象", () => {
		const before = secretSetOf(["clear-cache-value-1"]);
		expect(secretSetOf(["clear-cache-value-1"])).toBe(before);
		clearSecretSetCache();
		const after = secretSetOf(["clear-cache-value-1"]);
		expect(after).not.toBe(before);
		expect(after.mask("x clear-cache-value-1")).toBe(`x ${MASK}`);
	});
});

describe("预算只取决于完整的出现：部分匹配不改变输出，也不改变用掉的预算，值集合的形状也不改变", () => {
	let seed = 21;
	const random = (n: number): number => {
		seed = (seed * 1664525 + 1013904223) % 4294967296;
		return Math.floor((seed / 4294967296) * n);
	};
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
	const word = (n: number) =>
		Array.from({ length: n }, () => alphabet[random(alphabet.length)]).join("");
	const rep = (c: string, n: number) => c.repeat(n);

	/** 两组形状、长度都不同的 secret 值（都是假值）：一组有很长的值和周期性的值，一组都是随机串。 */
	const first = [
		`FAKE-${word(30)}`,
		rep("a", 1500) + word(10),
		`${rep("ab", 600)}FAKE-periodic`,
		"mnpqrs",
		{ password: `FAKE-${word(20)}`, user: "fake-user" },
		8260413,
	];
	const second = Array.from({ length: 40 }, () => `GONE-${word(24)}`);
	/** 一个值被「半截」的各种写法：前缀（结尾留下的）、后缀、中间。 */
	const partials = (value: string): string[] => [
		value.slice(0, 1),
		value.slice(0, 5),
		value.slice(0, 32),
		value.slice(0, Math.floor(value.length / 2)),
		value.slice(0, -1),
		value.slice(1),
		value.slice(3, -3),
	];
	const stringsOf = (values: unknown[]) => secretSetOf(values).texts.filter((t) => t.length > 4);
	const pieces = [...stringsOf(first), ...stringsOf(second)].flatMap(partials);
	const all = [...stringsOf(first), ...stringsOf(second)];
	/** 没有任何一个值的完整出现的文字：值的半截各种拼法。 */
	const lines = pieces
		.flatMap((piece) => [
			`${word(40)}${piece}${word(40)}`,
			`${piece}${rep(piece.slice(0, 32), 40)}x`,
			`${rep(piece.slice(0, 32), 60)}${word(5)}`,
			rep("a", 1800) + piece.slice(0, 32),
		])
		.filter((text) => !all.some((value) => text.includes(value)));

	it("对没有完整出现的文字，换一组值（形状也不同）：输出相同，就是原文，用掉的预算相同，就是一点没用", () => {
		const a = secretSetOf(first);
		const b = secretSetOf(second);
		const budgetA = new WorkBudget(7);
		const budgetB = new WorkBudget(7);
		const viewA = a.withBudget(budgetA);
		const viewB = b.withBudget(budgetB);
		for (const text of lines) {
			expect(viewA.mask(text), text.slice(0, 40)).toBe(text);
			expect(viewB.mask(text), text.slice(0, 40)).toBe(text);
			expect(budgetA.masks).toBe(budgetB.masks);
		}
		expect(lines.length).toBeGreaterThan(100);
		expect(budgetA.masks).toBe(7);
	});

	it("预算在哪里用完和部分匹配、值集合的形状无关：每行有一处完整的出现、周围是别的值的半截，预算只够前 7 行时，哪些行被盖住两组一样", () => {
		const own = (values: unknown[], value: string) => {
			const view = secretSetOf(values).withBudget(new WorkBudget(7));
			return lines
				.slice(0, 60)
				.map((text, i) => view.mask(`${text} ${value} ${lines[i + 1]}`) === MASK);
		};
		const maskedA = own(first, first[0] as string);
		const maskedB = own(second, second[0] as string);
		expect(maskedA).toEqual(maskedB);
		expect(maskedA.slice(0, 7).every((m) => !m)).toBe(true);
		expect(maskedA.slice(7).every((m) => m)).toBe(true);
	});

	it("有完整出现的文字：用掉的段数就是合并之后的段数，别的什么都不影响", () => {
		const value = `FAKE-${word(30)}`;
		for (const set of [setOf(value), setOf(value, ...second)]) {
			const budget = new WorkBudget(100);
			const view = set.withBudget(budget);
			expect(view.mask(`${value} x ${partials(value)[1]} ${value}${value}`)).toBe(
				`${MASK} x ${partials(value)[1]} ${MASK}${MASK}`,
			);
			expect(budget.masks).toBe(100 - 3);
		}
	});
});

describe("secret 值和令牌原值一次打码：两种出现都在原文上找，合成一组，一次换掉，不分先后（#631）", () => {
	const TOKEN = "sfly_pat_0123456789abcdef0123456789abcdef";
	const TOKEN_B = "sfly_prj_fedcba9876543210fedcba9876543210";
	/** 独立的参照：secret 值每个写法的每个出现位置（indexOf）加上令牌的出现位置（正则），重叠的合成一段，每段一个掩码。 */
	const unionMask = (text: string, values: readonly string[]): string => {
		const spans: Array<[number, number]> = [];
		for (const v of values) {
			for (let at = text.indexOf(v); at >= 0; at = text.indexOf(v, at + 1))
				spans.push([at, at + v.length]);
		}
		for (const m of text.matchAll(new RegExp(TOKEN_VALUE_PATTERN.source, "g")))
			spans.push([m.index, m.index + m[0].length]);
		spans.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
		let out = "";
		let cursor = 0;
		let current: [number, number] | undefined;
		for (const span of spans) {
			if (current && span[0] < current[1]) {
				current[1] = Math.max(current[1], span[1]);
				continue;
			}
			if (current) {
				out += text.slice(cursor, current[0]) + MASK;
				cursor = current[1];
			}
			current = [span[0], span[1]];
		}
		return current ? out + text.slice(cursor, current[0]) + MASK + text.slice(current[1]) : text;
	};

	it("secret 值落在令牌里面：整个令牌和那个值是一段、一个掩码（先换值的话令牌认不出，前缀和一半留着）", () => {
		const set = setOf("hunter2-secret-xyz");
		const text = `x sfly_pat_aaaaaaaa${"hunter2-secret-xyz"}bbbbbbbb y`;
		expect(set.mask(text)).toBe(`x ${MASK} y`);
		expect(set.mask(text)).toBe(unionMask(text, set.texts));
	});

	it("令牌落在 secret 值里面（值本身带着一个令牌）：一段、一个掩码", () => {
		const value = `Authorization: Bearer ${TOKEN} end`;
		const set = setOf(value);
		expect(set.mask(`log: ${value}.`)).toBe(`log: ${MASK}.`);
	});

	it("互相重叠（secret 值的开头在令牌里、结尾在令牌外，反过来也一样）：合成一段，并集", () => {
		const tail = "tail-abcdefgh";
		const set = setOf(`${tail} and more`, "zz-head and more");
		// 令牌一直到空格；值从令牌的尾巴开始、延伸到令牌外
		expect(set.mask(`a sfly_pat_aaaaaaaaaaaaaaaa${tail} and more z`)).toBe(`a ${MASK} z`);
		// 值的结尾落在令牌的开头：值 `zz-head and more` 的后半段和令牌的前缀不会重叠（空格隔开），各是一段
		expect(set.mask(`${tail} and more ${TOKEN}`)).toBe(`${MASK} ${MASK}`);
		const overlap = setOf("key=sfly_pat_0123");
		const text = `k key=${TOKEN} z`;
		expect(overlap.mask(text)).toBe(`k ${MASK} z`);
		expect(overlap.mask(text)).toBe(unionMask(text, overlap.texts));
	});

	it("相邻但不重叠：各是一个掩码（令牌后面紧跟值、值后面紧跟令牌）", () => {
		const set = setOf(" secret-after", "key=");
		expect(set.mask(`${TOKEN} secret-after`)).toBe(`${MASK}${MASK}`);
		expect(set.mask(`key=${TOKEN}`)).toBe(`${MASK}${MASK}`);
		// 两边都挨着：三段、三个掩码
		expect(set.mask(`a key=${TOKEN} secret-after b`)).toBe(`a ${MASK}${MASK}${MASK} b`);
	});

	it("没有 secret 值时只认令牌；令牌的前缀、后面太短的、别的以 sfly_ 开头的名字不动；多个令牌各是一段", () => {
		expect(NO_SECRETS.mask(`a ${TOKEN} b ${TOKEN_B} c`)).toBe(`a ${MASK} b ${MASK} c`);
		expect(maskTokens(`a ${TOKEN} b ${TOKEN_B} c`)).toBe(`a ${MASK} b ${MASK} c`);
		const set = setOf("hunter2-secret-xyz");
		for (const text of ["sfly_pat_", "sfly_pat_abc hunter2", "sfly_stub.nodes", "plain"]) {
			expect(set.mask(text)).toBe(unionMask(text, set.texts));
			expect(NO_SECRETS.mask(text)).toBe(text);
		}
		expect(set.mask("sfly_pat_abc hunter2-secret-xyz")).toBe(`sfly_pat_abc ${MASK}`);
	});

	it("随机的组合（值、令牌、带尾巴的令牌、值的半截、令牌的前缀、各种分隔）：和独立的参照实现逐字相同；令牌和值各自的出现都不留下", () => {
		let seed = 631;
		const random = (n: number): number => {
			seed = (seed * 1664525 + 1013904223) % 4294967296;
			return Math.floor((seed / 4294967296) * n);
		};
		const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
		const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789_-";
		const word = (n: number) => Array.from({ length: n }, () => pick([...alphabet])).join("");
		let touched = 0;
		let both = 0;
		for (let round = 0; round < 4000; round++) {
			const values = Array.from({ length: 1 + random(3) }, () =>
				pick([
					`hunter2-${word(6)}`,
					word(4 + random(10)),
					`${word(3)}=`,
					` ${word(5)}`,
					`tok ${TOKEN}`,
					`sfly_pat_${word(5 + random(8))}`,
					`${word(8)} and ${word(8)}`,
				]),
			);
			const set = setOf(...values);
			const pieces = [
				...set.texts,
				...set.texts.map((t) => t.slice(1)),
				...set.texts.map((t) => t.slice(0, -1)),
				TOKEN,
				TOKEN_B,
				`sfly_pat_${word(16 + random(8))}`,
				`sfly_prj_${word(4)}`,
				"sfly_pat_",
				" ",
				"=",
				'"',
				word(3),
				word(20),
			];
			for (let k = 0; k < 3; k++) {
				const text = Array.from({ length: 1 + random(8) }, () => pick(pieces)).join("");
				const got = set.mask(text);
				const where = `${JSON.stringify(set.texts)} / ${JSON.stringify(text)}`;
				expect(got, where).toBe(unionMask(text, set.texts));
				// 令牌原值（完整的）、secret 值（完整的）都不留下：原文里的每个完整的出现，输出里没有它的任何一个完整的样子
				for (const m of text.matchAll(new RegExp(TOKEN_VALUE_PATTERN.source, "g")))
					expect(got, where).not.toContain(m[0]);
				for (const v of set.texts) {
					if (text.includes(v)) expect(got, where).not.toContain(v);
				}
				if (got !== text) touched += 1;
				if (got !== text && text.includes("sfly_") && set.texts.some((v) => text.includes(v)))
					both += 1;
			}
		}
		expect(touched).toBeGreaterThan(3000);
		expect(both).toBeGreaterThan(300);
	});

	it("段数预算：令牌和 secret 值的段一起计入（合并之后的段数）；超过剩下的整段盖住，预算归零", () => {
		const set = setOf("hunter2-secret-xyz");
		const budget = new WorkBudget(3);
		const view = set.withBudget(budget);
		// 一个值、两个令牌：3 段
		expect(view.mask(`a hunter2-secret-xyz b ${TOKEN} c ${TOKEN_B}`)).toBe(
			`a ${MASK} b ${MASK} c ${MASK}`,
		);
		expect(budget.masks).toBe(0);
		// 用完之后：有令牌的整段盖住，没有任何出现的原样
		expect(view.mask(`t ${TOKEN}`)).toBe(MASK);
		expect(view.mask("clean")).toBe("clean");
		// 值在令牌里面：合并成一段，只记一段
		const merged = new WorkBudget(1);
		const text = `sfly_pat_aaaaaaaa${"hunter2-secret-xyz"}bbbbbbbb`;
		expect(set.withBudget(merged).mask(text)).toBe(MASK);
		expect(merged.masks).toBe(0);
		// 两段、预算一段：整段盖住
		const short = new WorkBudget(1);
		expect(set.withBudget(short).mask(`a hunter2-secret-xyz b ${TOKEN}`)).toBe(MASK);
		expect(short.masks).toBe(0);
	});

	it("wouldChange：有令牌或有完整的值出现就是真，什么都没有是假；不计预算", () => {
		const budget = new WorkBudget(1);
		const view = setOf("hunter2-secret-xyz").withBudget(budget);
		expect(view.wouldChange(`t ${TOKEN}`)).toBe(true);
		expect(view.wouldChange("a hunter2-secret-xyz b")).toBe(true);
		expect(view.wouldChange("sfly_pat_abc hunter2")).toBe(false);
		expect(budget.masks).toBe(1);
		expect(NO_SECRETS.wouldChange(`t ${TOKEN}`)).toBe(true);
		expect(NO_SECRETS.wouldChange("plain")).toBe(false);
	});

	it("mergeSpans：只有令牌那一组（没有扫描）、两组交错、重叠合并、相邻各自一段、一组包含另一组", () => {
		const automaton = buildAutomaton(["bb", "dddd"]) as NonNullable<
			ReturnType<typeof buildAutomaton>
		>;
		const text = "aabbccddddee";
		const count = scanSpans(automaton, text, MAX_SPANS); // [2,4) [6,10)
		expect(count).toBe(2);
		// 令牌 [4,6)：和两边都相邻、不重叠，三段
		let n = mergeSpans(count, [4], [6]);
		expect(maskedByAutomaton(text, n, "#")).toBe("aa###ee"); // 三段各一个掩码
		expect(n).toBe(3);
		// 令牌 [3,7)：和两边都重叠，合成一段
		scanSpans(automaton, text, MAX_SPANS);
		n = mergeSpans(2, [3], [7]);
		expect(n).toBe(1);
		expect(maskedByAutomaton(text, n, "#")).toBe("aa#ee");
		// 只有令牌
		n = mergeSpans(0, [1, 8], [3, 9]);
		expect(n).toBe(2);
		expect(maskedByAutomaton(text, n, "#")).toBe("a#bccdd#dee");
	});
});

describe("被 Agent 拆开的超长行：每一段带上下文，跨在拆分处的值只出现一个掩码，几段接起来和不拆时一样（#622）", () => {
	const TOKEN = "sfly_pat_0123456789abcdef0123456789abcdef";
	type Piece = { text: string; before: string; after: string };
	/** 和 Agent（agent/src/logs/lines.rs 的 `LineSplitter`）同样的拆法：每段不超过 `max` 个字符，带前一段结尾和后一段开头各最多 `ctx` 个字符。 */
	const splitLikeAgent = (line: string, max: number, ctx: number): Piece[] => {
		const pieces: Piece[] = [];
		let pos = 0;
		let before = "";
		while (line.length - pos > max) {
			const text = line.slice(pos, pos + max);
			pieces.push({ text, before, after: line.slice(pos + max, pos + max + ctx) });
			before = text.slice(-ctx);
			pos += max;
		}
		pieces.push({ text: line.slice(pos), before, after: "" });
		return pieces;
	};
	const joinMasked = (set: SecretSet, pieces: Piece[]) =>
		pieces.map((p) => set.maskInContext(p.text, p.before, p.after)).join("");

	it("一个值正好跨在拆分处：前一段里是一个掩码，后一段里它的剩余部分去掉；几段接起来和不拆时一样", () => {
		const set = setOf("SECRET-VALUE-XYZ");
		const pieces: Piece[] = [
			{ text: "head SECRET-VA", before: "", after: "LUE-XYZ tail and more" },
			{ text: "LUE-XYZ tail and more", before: "head SECRET-VA", after: "" },
		];
		expect(set.maskInContext(pieces[0]?.text ?? "", "", pieces[0]?.after ?? "")).toBe(
			`head ${MASK}`,
		);
		expect(set.maskInContext(pieces[1]?.text ?? "", pieces[1]?.before ?? "", "")).toBe(
			" tail and more",
		);
		expect(joinMasked(set, pieces)).toBe(set.mask("head SECRET-VALUE-XYZ tail and more"));
		// 单独看任何一段（旧版本的 Agent 不带上下文）认不出：两半都留着，和现在一样
		expect(set.mask("head SECRET-VA")).toBe("head SECRET-VA");
		expect(set.mask("LUE-XYZ tail and more")).toBe("LUE-XYZ tail and more");
	});

	it("两段上下文都是空串：就是 mask（没有拆开的行、事件管道里的行、旧版本的 Agent 发的行）", () => {
		const set = setOf("SECRET-VALUE-XYZ");
		for (const text of ["", "plain", "a SECRET-VALUE-XYZ b", `t ${TOKEN}`]) {
			expect(set.maskInContext(text, "", ""), text).toBe(set.mask(text));
			expect(NO_SECRETS.maskInContext(text, "", ""), text).toBe(NO_SECRETS.mask(text));
		}
	});

	it("令牌原值跨在拆分处：同样只出现一个掩码；没有 secret 值时也一样", () => {
		const half = 20;
		const line = `x ${TOKEN} y`;
		const cut = 2 + half;
		const pieces: Piece[] = [
			{ text: line.slice(0, cut), before: "", after: line.slice(cut, cut + 30) },
			{ text: line.slice(cut), before: line.slice(Math.max(0, cut - 30), cut), after: "" },
		];
		expect(joinMasked(NO_SECRETS, pieces)).toBe(`x ${MASK} y`);
		expect(joinMasked(setOf("SECRET-VALUE-XYZ"), pieces)).toBe(`x ${MASK} y`);
	});

	it("值集合太大（建不了自动机）：整段盖住，和 mask 一样（带不带上下文一样）；说明那一行原样", () => {
		const set = withSecretLimitsSync({ automatonChars: 50 }, () => {
			const made = setOf(`fake-oversize-${"v".repeat(100)}`);
			expect(made.oversize).toBe(true);
			return made;
		});
		expect(set.maskInContext("some text", "before", "after")).toBe(MASK);
		expect(set.maskInContext("some text", "before", "after")).toBe(set.mask("some text"));
		// 说明那一行（平台写的，不带上下文）和 mask 的规则一样
		expect(set.maskInContext(OVERSIZE_NOTICE, "", "")).toBe(OVERSIZE_NOTICE);
	});

	it("值比上下文长、只跨一个拆分处：保证范围之外，不出错，不比不带上下文时露出得多；露出一部分、或者只去掉不留掩码，都不含完整的值", () => {
		const value = `V-${"y".repeat(12)}`; // 14 个字符，上下文只有 8：两边各留不下整个值
		const set = setOf(value);
		const isSubsequence = (small: string, big: string): boolean => {
			let at = 0;
			for (const ch of big) if (ch === small[at]) at += 1;
			return at === small.length;
		};
		/** 值从第 `start` 个字符开始，拆分处在第 50 个字符：两段各自的输出（去掉填充的 p、q）。 */
		const shown = (start: number) => {
			const line = `${"p".repeat(start)}${value}${"q".repeat(40)}`;
			const pieces = splitLikeAgent(line, 50, 8);
			expect(pieces.length).toBe(2);
			return pieces.map((p) => {
				const out = set.maskInContext(p.text, p.before, p.after);
				// 不带上下文时这一段里没有完整的出现，原样露出；有上下文时只会去掉、换成掩码，不会多出别的字符
				expect(set.mask(p.text)).toBe(p.text);
				expect(isSubsequence(out.replaceAll(MASK, ""), p.text)).toBe(true);
				expect(out).not.toContain(value);
				return out.replaceAll(/[pq]/g, "");
			});
		};
		// 开头在拆分处前 5 个字符：前一段只露出值的开头一小段、没有掩码，后一段把剩下的去掉、也不留掩码（读的人看不出这里删过东西）
		expect(shown(45)).toEqual(["V-yyy", ""]);
		// 开头在拆分处前 9 个字符：前一段整个盖住，后一段（前面的上下文只够到值的第二个字符）露出值的结尾一小段
		expect(shown(41)).toEqual([MASK, "yyyyy"]);
	});

	it("值比上下文长（不论跨几段）：不保证认得出，但不出错，别的出现照常盖住", () => {
		const long = `LONG-${"x".repeat(60)}`;
		const set = setOf(long, "short-secret");
		const line = `a short-secret b ${long} c short-secret d`;
		const pieces = splitLikeAgent(line, 20, 8);
		expect(pieces.length).toBeGreaterThanOrEqual(4);
		const out = joinMasked(set, pieces);
		expect(out).not.toContain("short-secret");
		expect(out.startsWith(`a ${MASK} b `)).toBe(true);
		expect(out.endsWith(` c ${MASK} d`)).toBe(true);
	});

	it("结果只取决于这三段文字：重发、乱序到达、别的段有没有到都不影响；对同样的三段永远是同样的结果", () => {
		const set = setOf("SECRET-VALUE-XYZ");
		const pieces = splitLikeAgent(
			"0123456789 SECRET-VALUE-XYZ 0123456789 SECRET-VALUE-XYZ end",
			24,
			16,
		);
		const forward = pieces.map((p) => set.maskInContext(p.text, p.before, p.after));
		const reverse = [...pieces]
			.reverse()
			.map((p) => set.maskInContext(p.text, p.before, p.after))
			.reverse();
		expect(reverse).toEqual(forward);
		expect(pieces.map((p) => set.maskInContext(p.text, p.before, p.after))).toEqual(forward);
		expect(forward.join("")).toBe(
			set.mask("0123456789 SECRET-VALUE-XYZ 0123456789 SECRET-VALUE-XYZ end"),
		);
	});

	it("随机的超长行（值、令牌、带尾巴的令牌、重叠的值，跨在拆分处的各种位置）：几段接起来和不拆时逐字相同，没有留下值或令牌的任何完整的出现", () => {
		let seed = 622;
		const random = (n: number): number => {
			seed = (seed * 1664525 + 1013904223) % 4294967296;
			return Math.floor((seed / 4294967296) * n);
		};
		const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;
		const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789 -_.,中文";
		const filler = (n: number) => Array.from({ length: n }, () => pick([...alphabet])).join("");
		let crossing = 0;
		for (let round = 0; round < 1500; round++) {
			// 上下文不短于最长的出现（值最长约 25 个字符，令牌带尾巴最长约 65 个字符）：保证的范围
			const max = 90 + random(40);
			const ctx = 70 + random(20);
			const values = Array.from({ length: 1 + random(3) }, () =>
				pick([
					`SECRET-${filler(3 + random(5))}`,
					filler(5 + random(6)),
					`${filler(4)} and ${filler(4)}`,
				]),
			);
			const set = setOf(...values);
			let line = filler(random(30));
			for (let k = 0; k < 4 + random(10); k++) {
				line += pick([...values, TOKEN, `sfly_prj_${filler(18)}`, "sfly_pat_", filler(8)]);
				line += filler(random(40));
			}
			const pieces = splitLikeAgent(line, max, ctx);
			const joined = joinMasked(set, pieces);
			const where = `${JSON.stringify(set.texts)} / max ${max} ctx ${ctx} / ${JSON.stringify(line)}`;
			expect(joined, where).toBe(set.mask(line));
			for (const text of set.texts) {
				if (line.includes(text)) expect(joined, where).not.toContain(text);
			}
			if (pieces.length > 1 && joined !== line) crossing += 1;
		}
		expect(crossing).toBeGreaterThan(800);
	});
});
