// 打码背后的自动机（#479）：按值集合建、缓存的多模式匹配——输出与参照实现逐字相同，线性时间，病的输入，
// 完整的出现的段数上限，值集合缓存的大小上限。规则的编号见 docs/SEMANTICS.md §2.1。值都是明显的假值。

import { describe, expect, it } from "vitest";
import {
	automatonBytes,
	buildAutomaton,
	MAX_AUTOMATON_CHARS,
	MAX_SPANS,
	maskedByAutomaton,
	scanSpans,
	scanSteps,
} from "../src/logs/aho-corasick.js";
import {
	SECRET_MASK,
	SET_CACHE_MAX_BYTES,
	SecretSet,
	secretPartsOf,
	secretSetOf,
} from "../src/logs/secrets.js";
import { regexMask } from "./support/regex-mask-oracle.js";
import { withSecretLimitsSync } from "./support/secret-limits.js";

const MASK = SECRET_MASK;
/** 一个值（单独作为 secret 参数）的打码器。 */
const setOf = (...values: unknown[]): SecretSet => secretSetOf(values);

describe("匹配是一个按值集合建、缓存的自动机（线性时间的多模式匹配）", () => {
	/** 参照实现：每个文本一次 `split/join`，长的在前（改成正则之前的写法）。 */
	const sequentialMask = (text: string, texts: readonly string[]): string =>
		[...texts].sort((a, b) => b.length - a.length).reduce((t, s) => t.split(s).join(MASK), text);

	it("正则元字符按字面匹配，不当成正则：点、加号、括号、反斜杠、斜杠、连字符、方括号、花括号", () => {
		const secrets = ["a.c", "x+y", "(p|q)", "back\\slash", "a/b-c", "[0-9]", "{1,2}", "^$", "a?b*"];
		const set = setOf(...secrets);
		expect(set.mask("abc xy p q backslash a-b-c 0 1 12 ab")).toBe(
			"abc xy p q backslash a-b-c 0 1 12 ab",
		);
		for (const secret of secrets) expect(set.mask(`<${secret}>`), secret).toBe(`<${MASK}>`);
	});

	it("长的在前：短的是长的一部分时，整段换成一个掩码", () => {
		const set = setOf("abcd", "abcdefgh");
		expect(set.mask("x abcdefgh y abcd z")).toBe(`x ${MASK} y ${MASK} z`);
	});

	it("值集合变了就是另一份：同一段文字按各自的集合打码，互不影响（自动机按值集合缓存）", () => {
		const one = setOf("alpha-secret");
		const two = setOf("alpha-secret", "bravo-secret");
		for (let i = 0; i < 3; i++) {
			expect(one.mask("alpha-secret bravo-secret")).toBe(`${MASK} bravo-secret`);
			expect(two.mask("alpha-secret bravo-secret")).toBe(`${MASK} ${MASK}`);
		}
		// 内容一样的另一个集合（另一次读取时重新算出来的）结果一样。
		expect(setOf("alpha-secret").mask("alpha-secret")).toBe(`${MASK}`);
	});

	it("互相重叠的值：重叠的位置合成一段，只换一个掩码，不留下任何一个值的尾巴；相邻但不重叠的各是一个掩码（正则的路径和字面量的路径一样）", () => {
		const cases: Array<[string[], string, string]> = [
			// abcd 和 cdef 在 abcdef 里重叠：合成一段
			[["abcd", "cdef"], "x abcdef y", `x ${MASK} y`],
			[["cdef", "abcd"], "x abcdef y", `x ${MASK} y`],
			// 三个连着重叠
			[["aaab", "abbb", "bbbc"], "..aaabbbc..", `..${MASK}..`],
			// 一个是另一个的一部分：只换一个
			[["abcd", "abcdefgh"], "x abcdefgh y", `x ${MASK} y`],
			// 相邻、不重叠：各是一个掩码
			[["abcd", "efgh"], "abcdefgh", `${MASK}${MASK}`],
			// 不相干的位置
			[["abcd", "wxyz"], "abcd-wxyz abcd", `${MASK}-${MASK} ${MASK}`],
		];
		for (const [texts, text, expected] of cases) {
			expect(setOf(...texts).mask(text), `${texts.join("+")} / ${text}`).toBe(expected);
		}
		// 很长的值（超过 1024 个字符）：和上面一样合并
		const long1 = `L1-${"x".repeat(1100)}-end`;
		const long2 = `${"x".repeat(1100)}-end-tail-${"y".repeat(10)}`;
		expect(setOf(long1, long2).mask(`a ${long1}-tail-${"y".repeat(10)} b`)).toBe(`a ${MASK} b`);
		// 一个长的、一个短的：重叠同样合并
		expect(setOf(long1, "end-zzzz").mask(`a ${long1}-zzzz b`)).toBe(`a ${MASK} b`);
	});

	it("随机的值集合和文字，和「所有出现的位置，重叠的合成一段，每段一个掩码」的参照实现对比：结果一样，不留下任何一个值", () => {
		// 固定种子的伪随机，失败时可以复现。
		let seed = 20261121;
		const random = (n: number): number => {
			seed = (seed * 1664525 + 1013904223) % 4294967296;
			return Math.floor((seed / 4294967296) * n);
		};
		const alphabet = [
			"a",
			"b",
			"c",
			".",
			"+",
			"(",
			")",
			"\\",
			"/",
			"-",
			"[",
			"]",
			"$",
			"|",
			"?",
			"{",
			"}",
			"^",
		];
		const word = (min: number, max: number): string =>
			Array.from(
				{ length: min + random(max - min + 1) },
				() => alphabet[random(alphabet.length)],
			).join("");
		/** 参照实现：每个文本的每个出现位置都记下来，重叠的合成一段，每段换一个掩码。 */
		const mergedMask = (text: string, texts: readonly string[]): string => {
			const spans: Array<[number, number]> = [];
			for (const t of texts) {
				for (let at = text.indexOf(t); at >= 0; at = text.indexOf(t, at + 1))
					spans.push([at, at + t.length]);
			}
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
			if (current) out += text.slice(cursor, current[0]) + MASK + text.slice(current[1]);
			else out = text;
			return out;
		};

		let overlapped = 0;
		for (let round = 0; round < 1500; round++) {
			const texts = [...new Set(Array.from({ length: 1 + random(8) }, () => word(1, 8)))];
			const set = setOf(...texts);
			// 文字：值、值的片段、噪声随机拼起来，一半的情况下让值之间首尾相接。
			const pieces = [
				...set.texts,
				...set.texts.map((t) => t.slice(1)),
				...set.texts.map((t) => t.slice(0, -1)),
				"a",
				"b",
				" ",
				"xyz",
			];
			const text = Array.from({ length: 1 + random(12) }, () => pieces[random(pieces.length)]).join(
				"",
			);
			const got = set.mask(text);
			const where = `${JSON.stringify(set.texts)} / ${JSON.stringify(text)}`;
			expect(got, where).toBe(mergedMask(text, set.texts));
			for (const t of set.texts) expect(got, where).not.toContain(t);
			if (got.split(MASK).length > 2 && got !== text) overlapped += 1;
		}
		// 确认随机的情形真的包含了有掩码的文字（不是几乎都没有匹配）。
		expect(overlapped).toBeGreaterThan(100);
	});

	it("真实的值：对象、数组、多行、各种写法，和参照实现的结果一样", () => {
		const values = [
			{
				env: "prod",
				pin: 123456,
				user: "admin-ops",
				nested: { deep: "口令一二三", list: ["a.b+c", "x"] },
			},
			["test-leaf-one", ["test-leaf-two"], 4242],
			"-----BEGIN KEY-----\nabcDEF123456\n-----END KEY-----",
			"test-secret-value",
			8080,
		];
		const set = setOf(...values);
		const lines = [
			...set.texts,
			`cfg=${JSON.stringify(values[0])} then ${JSON.stringify(values[1])}`,
			'{"env": "prod", "pin": 123456} user admin-ops 口令一二三',
			"unrelated line with nothing secret, port 80 and a.b",
			"abcDEF123456 -----END KEY----- 8080 test-secret-value",
		];
		for (const line of lines) expect(set.mask(line), line).toBe(sequentialMask(line, set.texts));
	});

	it("一万行日志、一百个值的集合：批量打码只建一次自动机（不随行数变慢）", () => {
		const set = setOf(...Array.from({ length: 100 }, (_, i) => `test-secret-value-${i}-end`));
		const lines = Array.from(
			{ length: 10_000 },
			(_, i) => `line ${i}: value test-secret-value-${i % 100}-end done`,
		);
		const started = performance.now();
		const masked = lines.map((line) => set.mask(line));
		const elapsed = performance.now() - started;
		expect(masked[7]).toBe(`line 7: value ${MASK} done`);
		// 很宽的上限，只防「每行重新建自动机」这种数量级的退化。
		expect(elapsed).toBeLessThan(2_000);
	});
});

describe("SecretSet 构造", () => {
	it("多个 SecretParts 合并：去重，scalars、containers 各自合并", () => {
		const set = new SecretSet([
			secretPartsOf(4242),
			secretPartsOf(4242),
			secretPartsOf({ a: "abcd" }),
		]);
		expect(set.texts.filter((t) => t === "4242")).toHaveLength(1);
		expect([...set.scalars]).toEqual(["4242"]);
		expect([...set.containers]).toEqual(['{"a":"abcd"}']);
		expect(set.isEmpty).toBe(false);
	});
});

describe("自动机的输出和参照实现逐字相同：重叠、嵌套、开头相同、重复出现、各种写法", () => {
	/** 独立的参照：每个文本的每个出现位置（indexOf）都记下来，重叠的合成一段，每段换一个掩码。 */
	const mergedMask = (text: string, texts: readonly string[]): string => {
		const spans: Array<[number, number]> = [];
		for (const t of texts) {
			for (let at = text.indexOf(t); at >= 0; at = text.indexOf(t, at + 1))
				spans.push([at, at + t.length]);
		}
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
	let seed = 31337;
	const random = (n: number): number => {
		seed = (seed * 1664525 + 1013904223) % 4294967296;
		return Math.floor((seed / 4294967296) * n);
	};
	const pick = <T>(items: readonly T[]): T => items[random(items.length)] as T;

	it("随机的值集合（小字母表，长短不一，常有嵌套、重叠、开头相同）和文字：自动机、indexOf 参照、原来的正则做法三个结果相同，不留下任何一个值", () => {
		const alphabet = ["a", "b", "c", "d", "e"];
		const word = (min: number, max: number) =>
			Array.from({ length: min + random(max - min + 1) }, () => pick(alphabet)).join("");
		let masked = 0;
		let nested = 0;
		let overlapped = 0;
		for (let round = 0; round < 4000; round++) {
			const texts = [...new Set(Array.from({ length: 1 + random(6) }, () => word(1, 9)))];
			const set = setOf(...texts);
			const pieces = [
				...set.texts,
				...set.texts.map((t) => t.slice(1)),
				...set.texts.map((t) => t.slice(0, -1)),
				"a",
				"e",
				"x",
			];
			for (let k = 0; k < 3; k++) {
				const text = Array.from({ length: 1 + random(10) }, () => pick(pieces)).join("");
				const got = set.mask(text);
				const where = `${JSON.stringify(set.texts)} / ${JSON.stringify(text)}`;
				expect(got, where).toBe(mergedMask(text, set.texts));
				expect(got, where).toBe(regexMask(set.texts, text, MASK));
				for (const t of set.texts) expect(got, where).not.toContain(t);
				if (got !== text) masked += 1;
				if (got.split(MASK).length > 2) overlapped += 1;
			}
			if (set.texts.some((x) => set.texts.some((y) => x !== y && y.includes(x)))) nested += 1;
		}
		// 确认随机的情形真的包含了有掩码、有多段、有嵌套的（不是几乎都没有匹配）
		expect(masked).toBeGreaterThan(3000);
		expect(overlapped).toBeGreaterThan(300);
		expect(nested).toBeGreaterThan(300);
	});

	it("正则元字符、中文、emoji、各种转义：随机的值（和它的各种写法）拼成的文字，和参照实现的结果相同", () => {
		const alphabet = [
			"a",
			".",
			"+",
			"(",
			"\\",
			"/",
			"-",
			"[",
			"$",
			"|",
			"口",
			"令",
			"😀",
			'"',
			"\n",
			" ",
			"é",
		];
		const word = (min: number, max: number) =>
			Array.from({ length: min + random(max - min + 1) }, () => pick(alphabet)).join("");
		for (let round = 0; round < 1500; round++) {
			const values: unknown[] = Array.from({ length: 1 + random(4) }, () => {
				const kind = random(5);
				if (kind === 0) return word(1, 8);
				if (kind === 1) return random(100000);
				if (kind === 2)
					return { a: word(4, 8), b: [word(4, 8), random(5000)], c: { d: word(1, 6) } };
				if (kind === 3) return [word(4, 9), word(4, 9)];
				return `${word(3, 6)}\n${word(4, 6)}\n${word(4, 6)}`;
			});
			const set = setOf(...values);
			const pieces = [
				...set.texts,
				...set.texts.map((t) => t.slice(1)),
				...set.texts.map((t) => t.slice(0, -1)),
				"a",
				" ",
				"xyz",
			];
			for (let k = 0; k < 3; k++) {
				const text = Array.from({ length: 1 + random(10) }, () => pick(pieces)).join("");
				const where = `${JSON.stringify(set.texts)} / ${JSON.stringify(text)}`;
				const got = set.mask(text);
				expect(got, where).toBe(mergedMask(text, set.texts));
				expect(got, where).toBe(regexMask(set.texts, text, MASK));
			}
		}
	});

	it("很长的值（超过 1024 个字符）：互相部分重叠、开头相同、嵌套、周期性、一段里出现好几次，和 indexOf 参照一致", () => {
		const junk = (n: number, alphabet = "abcdefgh") =>
			Array.from({ length: n }, () => pick([...alphabet])).join("");
		for (let round = 0; round < 60; round++) {
			const head = junk(40, "xyz");
			const a = head + junk(1030 + random(100));
			// b 的开头是 a 的结尾（部分重叠）；c 和 a 开头相同；d 嵌套在 a 里；e 是周期性的
			const b = a.slice(-60) + junk(1030 + random(100));
			const c = head + junk(1030 + random(100));
			const d = a.slice(5, 5 + 1030);
			const e = "xyzx".repeat(300);
			const texts = [a, b, c, d, e];
			const set = setOf(...texts);
			const pieces = [
				junk(random(50)),
				a,
				junk(random(30)),
				a + b.slice(60),
				c,
				junk(7),
				d,
				b,
				e,
				e.slice(2),
			];
			for (let k = 0; k < 4; k++) {
				const text = Array.from({ length: 1 + random(6) }, () => pick(pieces)).join("");
				expect(set.mask(text), `round ${round}`).toBe(mergedMask(text, texts));
			}
		}
	});

	it("稠密区的大小不改变结果：转移表只放最浅的几层，其余走链上的孩子、哈希表、失败链，两种节点混在一起，结果和参照实现相同（含 NUL 字符）", () => {
		const alphabet = ["a", "b", "c", "\u0000", "d"];
		const word = (min: number, max: number) =>
			Array.from({ length: min + random(max - min + 1) }, () => pick(alphabet)).join("");
		let sparse = 0;
		for (let round = 0; round < 1500; round++) {
			const texts = [...new Set(Array.from({ length: 1 + random(12) }, () => word(1, 14)))];
			const pieces = [
				...texts,
				...texts.map((t) => t.slice(1)),
				...texts.map((t) => t.slice(0, -1)),
				"a",
				"\u0000",
			];
			const text = Array.from({ length: 1 + random(14) }, () => pick(pieces)).join("");
			for (const denseEntries of [1, 7, 40, 200, 1 << 20]) {
				const automaton = buildAutomaton(texts, MAX_AUTOMATON_CHARS, denseEntries);
				expect(automaton).toBeDefined();
				const a = automaton as NonNullable<typeof automaton>;
				if (a.dense < a.ch.length - a.dense - 1) sparse += 1; // 有稀疏节点
				const count = scanSpans(a, text, MAX_SPANS);
				const got = count === 0 ? text : maskedByAutomaton(text, count, MASK);
				expect(
					got,
					`dense=${denseEntries} ${JSON.stringify(texts)} / ${JSON.stringify(text)}`,
				).toBe(mergedMask(text, texts));
			}
		}
		expect(sparse).toBeGreaterThan(1000);
	});

	it("字符种类很多（几百个不同的汉字，字符类的个数远超 64，也超过 256）：随机的值和文字，和参照实现逐字相同", () => {
		for (const kinds of [90, 400, 3000]) {
			const alphabet = Array.from({ length: kinds }, (_, i) =>
				String.fromCharCode(0x4e00 + ((i * 7) % 20000)),
			);
			const word = (min: number, max: number) =>
				Array.from({ length: min + random(max - min + 1) }, () => pick(alphabet)).join("");
			let masked = 0;
			for (let round = 0; round < 300; round++) {
				const texts = [...new Set(Array.from({ length: 1 + random(8) }, () => word(2, 6)))];
				const set = setOf(...texts);
				const pieces = [
					...set.texts,
					...set.texts.map((t) => t.slice(1)),
					...set.texts.map((t) => t.slice(0, -1)),
					...alphabet.slice(0, 40),
				];
				for (let k = 0; k < 3; k++) {
					const text = Array.from({ length: 1 + random(12) }, () =>
						random(3) === 0 ? word(1, 3) : pick(pieces),
					).join("");
					const where = `${kinds} 种字符 / ${JSON.stringify(set.texts)} / ${JSON.stringify(text)}`;
					const got = set.mask(text);
					expect(got, where).toBe(mergedMask(text, set.texts));
					if (got !== text) masked += 1;
				}
			}
			expect(masked, `${kinds} 种字符`).toBeGreaterThan(300);
		}
	});

	it("字符种类很多的值集合：值里用到的每一种字符都认得出，认出的位置和段数和参照实现一样（一个值里几百种字符，后面出现的字符类号大）", () => {
		const alphabet = Array.from({ length: 700 }, (_, i) => String.fromCharCode(0x4e00 + i));
		const values = Array.from({ length: 60 }, (_, v) =>
			Array.from({ length: 20 }, (_, i) => alphabet[(v * 11 + i * 37) % 700]).join(""),
		);
		const set = setOf(...values);
		for (const value of values) {
			expect(set.mask(`a${value}b`), value).toBe(`a${MASK}b`);
			// 值的最后一个字符换成别的：不是完整的出现
			const broken = `${value.slice(0, -1)}${alphabet[(alphabet.indexOf(value.at(-1) as string) + 1) % 700]}`;
			expect(set.mask(`a${broken}b`), broken).toBe(`a${broken}b`);
		}
	});

	it("全部 65536 个码元都出现在值里：字符类表没有回绕，每个码元（含孤立的代理项、NUL）都认得出，最后出现的码元在稠密区里也是", () => {
		const units = Array.from({ length: 65536 }, (_, i) => String.fromCharCode(i));
		const chunks = [0, 1, 2, 3].map((k) => units.slice(k * 16384, (k + 1) * 16384).join(""));
		// 最后一块的最后一个码元（65535）是第 65536 种字符；后面的文本又用到它和第一个码元，它们在最浅的几层里（走转移表，用字符类）
		const texts = [...chunks, "\uffffAB", "\uffffCD", "\u0000EF"];
		const automaton = buildAutomaton(texts) as NonNullable<ReturnType<typeof buildAutomaton>>;
		expect(automaton.width).toBe(65537);
		// 每一块都认得出；相邻的块各是一段
		const text = `x${chunks[0]}y${chunks[1]}${chunks[2]}z${chunks[3]}w\uffffAB q\u0000EF r\uffffCD s\uffffAC`;
		const count = scanSpans(automaton, text, MAX_SPANS);
		expect(count).toBe(7);
		expect(maskedByAutomaton(text, count, MASK)).toBe(mergedMask(text, texts));
		// 差最后一个码元的不是完整的出现
		const short = `x${(chunks[3] as string).slice(0, -1)}`;
		expect(scanSpans(automaton, short, MAX_SPANS)).toBe(0);
		// 经值集合：整个值（没有换行，不然每一行还要再算一份），加上它在 JSON 里的各种写法，总长在上限以内
		const all = units.filter((u) => u !== "\n" && u !== "\r").join("");
		const set = setOf(all);
		expect(set.oversize).toBe(false);
		expect(set.mask(`a${all}b`)).toBe(`a${MASK}b`);
	});

	it("明确的几种：嵌套、部分重叠、自己和自己重叠（周期性的值）、相邻、很长的和很短的混在一起", () => {
		const cases: Array<[string[], string, string]> = [
			[["abcd", "bc"], "..abcd..bc..", `..${MASK}..${MASK}..`],
			[["abcdef", "cd", "abc"], "x abcdef y abc cd z", `x ${MASK} y ${MASK} ${MASK} z`],
			[["abcd", "cdef"], "abcdef", MASK],
			[["abab"], "ababab", MASK],
			[["abab"], "abab-abab", `${MASK}-${MASK}`],
			[["abcabc"], "abcabcabc", MASK],
			[["0".repeat(8)], `x${"0".repeat(30)}y`, `x${MASK}y`],
		];
		for (const [texts, text, expected] of cases) {
			expect(setOf(...texts).mask(text), `${texts.join("+")} / ${text}`).toBe(expected);
		}
		const long = `L-${"x".repeat(1100)}-end`;
		expect(setOf(long, "end").mask(`a ${long} b end`)).toBe(`a ${MASK} b ${MASK}`);
		expect(setOf("x".repeat(1100)).mask(`1${"x".repeat(2200)}2`)).toBe(`1${MASK}2`);
	});
});

describe("线性时间：每个字符的步数由构造保证，和值的个数、形状无关（数步数，不看耗时）", () => {
	/** 步数不超过 2 × 长度：前进一步，退回的步数合计不超过前进的步数（深度每前进一步最多加一）。 */
	const expectLinear = (texts: string[], text: string, label: string) => {
		const automaton = buildAutomaton(texts);
		expect(automaton, label).toBeDefined();
		const { advances, fails } = scanSteps(automaton as NonNullable<typeof automaton>, text);
		expect(advances, label).toBe(text.length);
		expect(fails, label).toBeLessThanOrEqual(advances);
	};
	const rep = (c: string, n: number) => c.repeat(n);
	let seed = 5;
	const random = (n: number): number => {
		seed = (seed * 1664525 + 1013904223) % 4294967296;
		return Math.floor((seed / 4294967296) * n);
	};
	const word = (n: number, alphabet = "abcdefghijklmnopqrstuvwxyz0123456789") =>
		Array.from({ length: n }, () => alphabet[random(alphabet.length)]).join("");

	/** b 次幂的 Zimin 结构：S(k+1) = (S(k) x)^(b−1) S(k)，开头一层套一层的循环。 */
	const zimin = (b: number, letters: string[]): string => {
		let s = letters[0] as string;
		for (let k = 1; k < letters.length; k++) s = `${(s + letters[k]).repeat(b - 1)}${s}`;
		return s;
	};

	it("开头相同的很多个长值、周期性的值、Zimin 结构的值：在同样结构的文字里，步数不超过 2 × 长度", () => {
		const low = "abcdefghijklmnop";
		for (const b of [2, 3, 4, 8]) {
			const levels = Math.floor(Math.log(1000) / Math.log(b));
			const values = Array.from({ length: 200 }, (_, i) =>
				zimin(b, [...low.slice(0, levels - 1), String.fromCharCode(65 + (i % 26))]).slice(0, 1023),
			);
			const text = zimin(b, [...low.slice(0, levels + 3)]).slice(0, 60_000);
			expectLinear(values, text, `zimin b=${b}`);
		}
		expectLinear(
			Array.from({ length: 650 }, (_, i) => `${rep("a", 1490)}${i.toString(36).padStart(10, "0")}`),
			rep("a", 60_000),
			"650 个开头相同的长值 / 全是 a",
		);
		expectLinear(
			Array.from({ length: 1000 }, () => rep("a", 290) + word(10)),
			rep("a", 60_000),
			"1000 个 290 个 a 开头的值 / 全是 a",
		);
		expectLinear([rep("ab", 500), rep("ab", 700), rep("ba", 600)], rep("ab", 30_000), "周期性");
		expectLinear(
			Array.from({ length: 2000 }, () => word(60, "ab")),
			word(60_000, "ab"),
			"小字母表上的随机值",
		);
	});

	it("值集合的大小不改变每个字符的步数：一个值和五千个值，同样的文字，前进的步数都是文字的长度", () => {
		const text = word(50_000);
		for (const count of [1, 100, 5000]) {
			expectLinear(
				Array.from({ length: count }, () => word(24)),
				text,
				`${count} 个随机值`,
			);
		}
	});

	it("总长上限：超过 MAX_AUTOMATON_CHARS 建不了；上限以内的几十万个字符，建的时间和总长成正比（不看耗时，数节点）", () => {
		expect(buildAutomaton(["z".repeat(MAX_AUTOMATON_CHARS + 1)])).toBeUndefined();
		const total = 300_000;
		const values = Array.from({ length: 3000 }, () => word(total / 3000));
		const automaton = buildAutomaton(values);
		expect(automaton).toBeDefined();
		// 节点数不超过总长加上稠密区的空位：存储和总长成正比
		const a = automaton as NonNullable<typeof automaton>;
		expect(a.ch.length).toBeLessThanOrEqual(2 * total + 16);
	});
});

describe("完整的出现的段数有上限：输出不会被撑大", () => {
	it("一个字符的 secret 值，文字里每个位置都是它：段数超过上限时整段盖住，输出就是一个掩码", () => {
		const set = setOf("x");
		const many = "x ".repeat(MAX_SPANS + 10); // 每个 x 一段，段数超过上限
		expect(set.mask(many)).toBe(MASK);
		// 上限以内：每段一个掩码
		const some = "x ".repeat(1000);
		expect(set.mask(some)).toBe(`${MASK} `.repeat(1000));
	}, 30_000);

	it("相邻的出现各是一段，重叠的合成一段：段数按合并之后算（周期性的值在周期性的文字里只有一段）", () => {
		const set = setOf("0".repeat(8));
		expect(set.mask("0".repeat(1_000_000))).toBe(MASK);
		const single = setOf("x");
		expect(single.mask("xxxx")).toBe(MASK.repeat(4));
	});
});

describe("病态输入：周期性的值在周期性的文字里，也是线性的一遍扫描，只盖住出现的部分", () => {
	/** 在这个时限内返回（很宽，只防「卡几秒」这个数量级）。 */
	const FAST_MS = 1000;

	it("1024 个 0 的值在 1 MB 的 0 里：很快返回，所有出现合成一段", () => {
		const set = setOf("0".repeat(1024));
		const text = "0".repeat(1_000_000);
		const started = performance.now();
		const out = set.mask(text);
		expect(performance.now() - started).toBeLessThan(FAST_MS);
		expect(out).toBe(MASK);
	});

	it("20000 个 0 的值在 256 KB 的 0 里、周围有别的文字：只盖住出现的那一段，周围的文字原样", () => {
		const set = setOf("0".repeat(20_000));
		const text = `before ${"0".repeat(262_144)} after`;
		const started = performance.now();
		const out = set.mask(text);
		expect(performance.now() - started).toBeLessThan(FAST_MS);
		expect(out).toBe(`before ${MASK} after`);
		// 没有达到值的长度的 0：不是 secret 值，原样
		expect(set.mask(`before ${"0".repeat(19_999)} after`)).toBe(
			`before ${"0".repeat(19_999)} after`,
		);
	});

	it("正常的输入：400 万字的输出里出现 100 次 4 万字的值，每次都盖住，周围的文字原样", () => {
		const secret = `${"abcdefghij".repeat(4096)}-end`;
		const set = setOf(secret);
		const text = Array.from({ length: 100 }, (_, i) => `row ${i} ${secret} ok`).join("\n");
		const out = set.mask(text);
		expect(out.split(MASK).length - 1).toBe(100);
		expect(out).toContain("row 99 ****** ok");
		expect(out).not.toContain("abcdefghij");
	});

	it("值集合里有会部分重叠的几个值，文字里首尾相接地出现很多次：合并成一段", () => {
		const set = setOf("abcd-xyz", "xyz-efgh");
		const text = "abcd-xyz-efgh ".repeat(1000);
		expect(set.mask(text)).toBe(`${MASK} `.repeat(1000));
	});
});

describe("值集合缓存的大小上限（按条数和占用的字节数：文本加上建好的自动机）", () => {
	let seed = 99;
	const random = (n: number): number => {
		seed = (seed * 1664525 + 1013904223) % 4294967296;
		return Math.floor((seed / 4294967296) * n);
	};
	const word = (n: number, alphabet = "abcdefghijklmnopqrstuvwxyz0123456789") =>
		Array.from({ length: n }, () => alphabet[random(alphabet.length)]).join("");
	/** 一份约 12 万个字符的值集合（互不相干的随机串，`tag` 让每份不一样）。 */
	const medium = (tag: string) => Array.from({ length: 2000 }, (_, i) => `${tag}-${i}-${word(52)}`);
	const bytesOf = (values: string[]): number => {
		const set = secretSetOf(values);
		const automaton = buildAutomaton(set.texts) as NonNullable<ReturnType<typeof buildAutomaton>>;
		return 2 * set.texts.reduce((n, t) => n + t.length, 0) + automatonBytes(automaton);
	};

	it("条数超过 64：最早的被丢掉，最新的一份总是留着；被丢掉的再问是重新算的另一个对象，结果一样", () => {
		const first = secretSetOf([`cache-limit-value-${0}`]);
		for (let i = 1; i <= 70; i++) secretSetOf([`cache-limit-value-${i}`]);
		const last = secretSetOf(["cache-limit-value-70"]);
		expect(secretSetOf(["cache-limit-value-70"])).toBe(last);
		const again = secretSetOf(["cache-limit-value-0"]);
		expect(again).not.toBe(first);
		expect(again.mask("x cache-limit-value-0 y")).toBe(`x ${MASK} y`);
	});

	it("字节数超过上限：自动机建好之后才计入，大的集合把最早的挤出去，最新的一份总是留着，哪怕它自己就超过上限", () => {
		const [v1, v2, v3] = [medium("one"), medium("two"), medium("three")] as [
			string[],
			string[],
			string[],
		];
		const one = bytesOf(v1);
		withSecretLimitsSync({ cacheBytes: Math.floor(2.5 * one) }, () => {
			const a = secretSetOf(v1);
			const b = secretSetOf(v2);
			const c = secretSetOf(v3);
			// 还没建自动机：只有文本的字节数，三份都在
			expect(secretSetOf(v1)).toBe(a);
			expect(secretSetOf(v2)).toBe(b);
			expect(secretSetOf(v3)).toBe(c);
			// 建好之后计入：三份合计 3 × one > 2.5 × one，最早的一份被挤出去
			a.mask("warm");
			b.mask("warm");
			expect(secretSetOf(v1)).toBe(a);
			c.mask("warm");
			expect(secretSetOf(v1)).not.toBe(a);
			expect(secretSetOf(v2)).toBe(b);
			expect(secretSetOf(v3)).toBe(c);
			expect(secretSetOf(v1).mask(`x ${v1[7]} y`)).toBe(`x ${MASK} y`);
		});
		withSecretLimitsSync({ cacheBytes: 1 }, () => {
			const only = secretSetOf(v1);
			only.mask("warm");
			expect(secretSetOf(v1)).toBe(only);
			const next = secretSetOf(v2);
			next.mask("warm");
			expect(secretSetOf(v2)).toBe(next);
			expect(secretSetOf(v1)).not.toBe(only);
		});
	});

	/** 一份值集合的文本占的字节数（每个字符按 2 字节）和建好的自动机占的字节数，和缓存记的一致。 */
	const sizesOf = (values: string[]) => {
		const set = secretSetOf(values);
		const automaton = buildAutomaton(set.texts) as NonNullable<ReturnType<typeof buildAutomaton>>;
		return {
			text: 2 * set.texts.reduce((n, t) => n + t.length, 0),
			automaton: automatonBytes(automaton),
		};
	};

	it("一份集合被挤出去之后才建好自动机：它的字节数不再计入缓存的总数（计入的话总数只增不减，缓存越来越小）", () => {
		const [a, b, c, d] = ["fa", "fb", "fc", "fd"].map(medium) as [
			string[],
			string[],
			string[],
			string[],
		];
		const sizes = [a, b, c, d].map(sizesOf);
		const auto = (i: number) => (sizes[i] as { automaton: number }).automaton;
		const text = (i: number) => (sizes[i] as { text: number }).text;
		// 上限：b、c、d 的自动机和文本放得下，再加上 a 的自动机就放不下
		const limit =
			auto(1) + auto(2) + auto(3) + text(0) + text(1) + text(2) + text(3) + Math.floor(auto(0) / 2);
		withSecretLimitsSync({ cacheBytes: limit }, () => {
			const sa = secretSetOf(a);
			const sb = secretSetOf(b);
			const sc = secretSetOf(c);
			const sd = secretSetOf(d);
			// 依次建 b、c、d 的自动机：合计在上限以内，a 还在缓存里（只有文本）
			sb.mask("warm");
			sc.mask("warm");
			sd.mask("warm");
			// 再放一份新的、建好自动机：超过上限，最早的 a、b 被挤出去，留下 c、d、e
			const e = medium("fe");
			const se = secretSetOf(e);
			se.mask("warm");
			// a（已经不在缓存里）这时才建自动机：不计入；计入的话总数超过上限，c 也被挤出去
			sa.mask("warm");
			expect(secretSetOf(c), "c 还在缓存里").toBe(sc);
			expect(secretSetOf(d)).toBe(sd);
			expect(secretSetOf(e)).toBe(se);
		});
	});

	it("文本的字节数计入缓存（只算自动机的话上限就放宽了一圈）：自动机合计刚好放得下、加上文本就放不下", () => {
		const [a, b, c] = ["ga", "gb", "gc"].map(medium) as [string[], string[], string[]];
		const sizes = [a, b, c].map(sizesOf);
		const autos = sizes.reduce((n, x) => n + x.automaton, 0);
		const texts = sizes.reduce((n, x) => n + x.text, 0);
		withSecretLimitsSync({ cacheBytes: autos + Math.floor(texts / 2) }, () => {
			const sa = secretSetOf(a);
			for (const values of [a, b, c]) secretSetOf(values).mask("warm");
			// 三份的自动机合计放得下，加上文本放不下：最早的一份被挤出去
			expect(secretSetOf(a)).not.toBe(sa);
			expect(secretSetOf(c)).toBe(secretSetOf(c));
		});
	});

	it("两份都放得下就不会交替重建：缓存里的集合，再问是同一个对象，自动机也是同一个", () => {
		const [v1, v2] = [medium("alt-a"), medium("alt-b")] as [string[], string[]];
		withSecretLimitsSync({}, () => {
			const a = secretSetOf(v1);
			const b = secretSetOf(v2);
			a.mask("warm");
			b.mask("warm");
			for (let i = 0; i < 6; i++) {
				expect(secretSetOf(v1)).toBe(a);
				expect(secretSetOf(v2)).toBe(b);
			}
		});
	});

	it("默认的上限（SET_CACHE_MAX_BYTES）放得下 8 份总长到上限的自动机：几种形状（随机串、一个很长的值、窗口、两个字符的值）取最大的", () => {
		const hex = "0123456789abcdef";
		const windows = (total: number, length: number) => {
			const count = Math.floor(total / length);
			const t = word(count + length, hex);
			return Array.from({ length: count }, (_, i) => `${t.slice(i, i + length - 1)}Z`);
		};
		const shapes: Array<[string, string[]]> = [
			["随机十六进制串", Array.from({ length: 16_000 }, () => word(64, hex))],
			["一个很长的值", [word(MAX_AUTOMATON_CHARS, hex)]],
			["窗口", windows(MAX_AUTOMATON_CHARS - 1000, 64)],
			["很短的窗口", windows(MAX_AUTOMATON_CHARS - 1000, 8)],
			[
				"两个字符的值（700 种字符的所有组合）",
				Array.from({ length: 490_000 }, (_, i) =>
					String.fromCharCode(0x4e00 + Math.floor(i / 700), 0x4e00 + (i % 700)),
				),
			],
		];
		let largest = 0;
		for (const [name, values] of shapes) {
			const total = values.reduce((n, v) => n + v.length, 0);
			expect(total, name).toBeLessThanOrEqual(MAX_AUTOMATON_CHARS);
			const automaton = buildAutomaton(values);
			expect(automaton, name).toBeDefined();
			largest = Math.max(
				largest,
				2 * total + automatonBytes(automaton as NonNullable<typeof automaton>),
			);
		}
		expect(8 * largest).toBeLessThanOrEqual(SET_CACHE_MAX_BYTES);
	}, 60_000);
});
