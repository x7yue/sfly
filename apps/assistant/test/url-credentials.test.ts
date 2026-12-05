import { SECRET_MASK } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { forLog, LOG_TEXT_LIMIT, Redactor } from "../src/redact.js";
import { maskUrlCredentials } from "../src/url-credentials.js";

const OLD = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi;
const oldMask = (text: string) => text.replace(OLD, `$1${SECRET_MASK}@`);

/** 被截断的文字：末尾补一个哨兵 `@`，让没写完的密码也能被旧正则认出；哨兵被吃掉就不补 `@`，没被吃掉就去掉。 */
const oldMaskAtEnd = (text: string) => {
	let sentinelUsed = false;
	const masked = `${text}@`.replace(OLD, (whole: string, scheme: string, offset: number) => {
		if (offset + whole.length !== text.length + 1) return `${scheme}${SECRET_MASK}@`;
		sentinelUsed = true;
		return `${scheme}${SECRET_MASK}`;
	});
	return sentinelUsed ? masked : masked.slice(0, -1);
};

function mulberry32(seed: number) {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const PIECES = [
	"http://",
	"https://",
	"a",
	"b",
	"Z",
	"1",
	"_",
	".",
	"-",
	"+",
	":",
	"/",
	"@",
	"://",
	" ",
	"\t",
	"\n",
	"\r",
	"\u00a0",
	"\u2028",
	"\u3000",
	"\ufeff",
	"é",
	"ſ",
	"\u212a",
	"\ud83d\ude00",
	"user:pw@",
	"u:p@",
	"s3://k:v@h",
];

const randomText = (next: () => number) => {
	const length = Math.floor(next() * 14);
	let out = "";
	for (let i = 0; i < length; i++) out += PIECES[Math.floor(next() * PIECES.length)];
	return out;
};

describe("地址里的用户名和密码：和原来的正则一致", () => {
	it.each([
		["用户名和密码", "via https://user:pw@proxy.example/v1", "via https://******@proxy.example/v1"],
		["没有密码", "https://user@host/x", "https://user@host/x"],
		["没有用户名", "https://:pw@host/x", "https://:pw@host/x"],
		["密码为空", "https://user:@host/x", "https://user:@host/x"],
		["密码里有冒号", "https://user:p:w@host", "https://******@host"],
		["多处 @，到第一个为止", "https://user:pw@a@b", "https://******@a@b"],
		["多处冒号", "https://a:b:c:d@h", "https://******@h"],
		["相邻两条", "x://a:b@y x://c:d@z", "x://******@y x://******@z"],
		["前一条没有结尾，后一条完整", "a://x://y:z@", "a://x://******@"],
		["斜杠截断用户名", "http://us/er:pw@h", "http://us/er:pw@h"],
		["空白截断密码", "http://u:p w@h", "http://u:p w@h"],
		["换行截断密码", "http://u:p\nw@h", "http://u:p\nw@h"],
		["百分号编码", "http://us%40er:p%3Aw@h", "http://******@h"],
		["非 ASCII 用户名", "http://用户:密码@h", "http://******@h"],
		["非 ASCII 空白截断", "http://u:p\u00a0w@h", "http://u:p\u00a0w@h"],
		["协议名前是下划线（不是词边界）", "_http://u:p@h", "_http://u:p@h"],
		["协议名中间的位置才是起点", "1.http://u:p@h", "1.http://******@h"],
		["空串", "", ""],
		["只有协议", "http://", "http://"],
		["大小写", "HTTPS://U:P@H", "HTTPS://******@H"],
	])("%s", (_name, raw, expected) => {
		expect(maskUrlCredentials(raw)).toBe(expected);
		expect(oldMask(raw)).toBe(expected);
	});

	it("固定种子的随机串", () => {
		const next = mulberry32(20261205);
		for (let i = 0; i < 200_000; i++) {
			const text = randomText(next);
			expect(maskUrlCredentials(text), JSON.stringify(text)).toBe(oldMask(text));
		}
	});

	it("小字母表的全部串", () => {
		const alphabet = ["a", "1", ".", ":", "/", "@", " ", "_", "://"];
		const walk = (prefix: string, depth: number) => {
			expect(maskUrlCredentials(prefix), JSON.stringify(prefix)).toBe(oldMask(prefix));
			if (depth === 0) return;
			for (const piece of alphabet) walk(prefix + piece, depth - 1);
		};
		walk("", 6);
	});

	it("每个 UTF-16 码元放在协议名、用户名、密码、起点前面的位置", () => {
		for (let code = 0; code < 0x10000; code++) {
			const c = String.fromCharCode(code);
			for (const text of [
				`${c}a://u:p@h`,
				`a${c}://u:p@h`,
				`a://${c}:p@h`,
				`a://u${c}u:p@h`,
				`a://u:${c}@h`,
				`a://u:p${c}p@h`,
				`a://u:p${c}`,
			]) {
				expect(maskUrlCredentials(text), JSON.stringify(text)).toBe(oldMask(text));
			}
		}
	});
});

describe("文字被截断时末尾没写完的密码", () => {
	it.each([
		["密码写了一半", "see https://user:pa", "see https://******"],
		["密码只写了一个字符", "https://user:p", "https://******"],
		["刚写完冒号，密码还没有", "https://user:", "https://user:"],
		["用户名写了一半", "https://us", "https://us"],
		["密码写完了有 @", "https://user:pw@", "https://******@"],
	])("%s", (_name, raw, expected) => {
		expect(maskUrlCredentials(raw, true)).toBe(expected);
		expect(oldMaskAtEnd(raw)).toBe(expected);
	});

	it("固定种子的随机串和旧正则（补哨兵）一致", () => {
		const next = mulberry32(20261206);
		for (let i = 0; i < 200_000; i++) {
			const text = randomText(next);
			expect(maskUrlCredentials(text, true), JSON.stringify(text)).toBe(oldMaskAtEnd(text));
		}
	});
});

describe("写日志前的截断和打码", () => {
	const redactor = (...values: string[]) => {
		const r = new Redactor();
		r.add(values);
		return r;
	};

	it("没有被截断的文字和原来的流程结果一致", () => {
		const next = mulberry32(20261207);
		for (let i = 0; i < 20_000; i++) {
			const text = randomText(next);
			expect(forLog(text, [])).toBe(oldMask(oldShapesOnly(text)));
		}
	});

	it("截断点落在地址密码的每个位置：密码的任何一截都不留下", () => {
		const url = "https://alice:Qz9xPw7@host.example/v1";
		for (let at = 0; at <= url.length; at++) {
			const raw = `${"a".repeat(LOG_TEXT_LIMIT - at)}${url}${"b".repeat(50)}`;
			const logged = forLog(raw, []);
			expect(logged, `截断点 ${at}`).not.toContain("Q");
			expect(logged).not.toContain("z9");
			expect(logged).toMatch(/…（后面截掉了 \d+ 个字符）$/);
		}
	});

	it("截断点落在 Authorization、Bearer、x-api-key 的值里：值的任何一截都不留下", () => {
		for (const prefix of [
			"Authorization: Basic ",
			"token Bearer ",
			"x-api-key: ",
			'{"authorization":"',
		]) {
			const value = "Qz9xPw7Lm2Kd";
			for (let at = 0; at <= prefix.length + value.length; at++) {
				const raw = `${"a".repeat(LOG_TEXT_LIMIT - at)}${prefix}${value}${"b".repeat(50)}`;
				expect(forLog(raw, []), `${prefix} 截断点 ${at}`).not.toContain("Q");
			}
		}
	});

	it("截断点落在按值打码的值里：值的任何一截都不留下", () => {
		const value = "Qz9xPw7Lm2Kd";
		for (let at = 0; at <= value.length; at++) {
			const raw = `${"a".repeat(LOG_TEXT_LIMIT - at)}${value}${"b".repeat(50)}`;
			const logged = forLog(raw, [redactor(value)]);
			expect(logged, `截断点 ${at}`).not.toContain("Q");
			expect(logged).not.toContain("Pw7");
		}
	});

	it("1 MiB 的输入", () => {
		const shapes = [
			"a.".repeat(512 * 1024),
			"a-".repeat(512 * 1024),
			"a://".repeat(256 * 1024),
			"a://u:".repeat(170 * 1024),
			`a://${"u:".repeat(512 * 1024)}`,
			"http://u:p w".repeat(87_000),
			" ".repeat(1024 * 1024),
		];
		for (const text of shapes) {
			const started = performance.now();
			maskUrlCredentials(text);
			maskUrlCredentials(text, true);
			forLog(text, []);
			expect(performance.now() - started).toBeLessThan(2000);
		}
	});
});

/** 原来的三条形状正则（`forLog` 里除地址外的几条）。 */
function oldShapesOnly(text: string): string {
	return text
		.replace(/(authorization["']?\s*[:=]\s*["']?)[^"'\r\n,}]+/gi, `$1${SECRET_MASK}`)
		.replace(/((?:x-)?api[-_]?key["']?\s*[:=]\s*["']?)[^"'\s,}]+/gi, `$1${SECRET_MASK}`)
		.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${SECRET_MASK}`);
}
