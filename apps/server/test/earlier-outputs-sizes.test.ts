// 前面节点的输出：值的大小判断。能成功的输入不会被判成太大。
import { DiagnosticBudget, scanJson } from "@sfly/schema";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	TEXT_SIZE_FACTOR,
	VALUE_SIZE_BASE,
	VALUE_SIZE_DIVISOR,
} from "../src/engine/earlier-outputs.js";
import { ADMIN_DATABASE_URL } from "./support/test-database.js";

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const CONTROL = Array.from({ length: 31 }, (_, i) => String.fromCharCode(i + 1));
function randomString(rand: () => number, max: number): string {
	const n = Math.floor(rand() * max);
	let s = "";
	for (let i = 0; i < n; i++) {
		const r = rand();
		if (r < 0.5) s += String.fromCharCode(97 + Math.floor(rand() * 26));
		else if (r < 0.65) s += CONTROL[Math.floor(rand() * CONTROL.length)];
		else if (r < 0.75) s += '"\\'[Math.floor(rand() * 2)];
		else if (r < 0.9) s += String.fromCodePoint(0x4e00 + Math.floor(rand() * 2000));
		else s += String.fromCodePoint(0x1f600 + Math.floor(rand() * 50));
	}
	return s;
}
function randomNumber(rand: () => number, adversarial: boolean): number {
	const r = rand();
	if (r < 0.3) return Math.floor(rand() * 100);
	if (r < 0.5) return rand() * 1000 - 500;
	if (r < 0.8) {
		const span = adversarial ? 640 : 60;
		return (rand() + 0.1) * 10 ** Math.floor(rand() * span - span / 2);
	}
	return -(rand() + 0.1) * 10 ** Math.floor(rand() * 40 - 20);
}
function randomValue(rand: () => number, depth: number, adversarial: boolean): unknown {
	const r = rand();
	if (depth <= 0 || r < 0.45) {
		const k = rand();
		if (k < 0.3) return randomNumber(rand, adversarial);
		if (k < 0.4) return rand() < 0.5;
		if (k < 0.45) return null;
		return randomString(rand, 40);
	}
	const n = Math.floor(rand() * (rand() < 0.1 ? 60 : 6));
	if (r < 0.75) return Array.from({ length: n }, () => randomValue(rand, depth - 1, adversarial));
	const o: Record<string, unknown> = {};
	for (let i = 0; i < n; i++)
		o[randomString(rand, 12) || `k${i}`] = randomValue(rand, depth - 1, adversarial);
	return o;
}

const FIXED: [string, unknown][] = [
	["empty array", []],
	["empty object", {}],
	["empty string", ""],
	["zero", 0],
	["negative zero", -0],
	["true", true],
	["false", false],
	["null", null],
	["5e-324", 5e-324],
	["1e308", 1e308],
	["-1.7976931348623157e308", -1.7976931348623157e308],
	["1e21", 1e21],
	["1e-7", 1e-7],
	["control chars", "\u0001\u0002\u0003\u0004\u0005"],
	["quotes", '"""\\\\\\'],
	["multi-byte", "字".repeat(100)],
	["emoji", "😀".repeat(100)],
	["zeros x 5000", Array.from({ length: 5000 }, () => 0)],
	["ones x 5000", Array.from({ length: 5000 }, () => 1)],
	["floats x 2000", Array.from({ length: 2000 }, (_, i) => i / 7)],
	["5e-324 x 2000", Array.from({ length: 2000 }, () => 5e-324)],
	["1e308 x 2000", Array.from({ length: 2000 }, () => 1e308)],
	["1e-7 x 2000", Array.from({ length: 2000 }, () => 1.5e-7)],
	["empty arrays x 3000", Array.from({ length: 3000 }, () => [])],
	["empty objects x 3000", Array.from({ length: 3000 }, () => ({}))],
	["nulls x 5000", Array.from({ length: 5000 }, () => null)],
	["trues x 5000", Array.from({ length: 5000 }, () => true)],
	["short strings x 5000", Array.from({ length: 5000 }, () => "a")],
	["control strings x 3000", Array.from({ length: 3000 }, () => "\u0001")],
	["object short keys", Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`k${i}`, i]))],
	[
		"object single-char keys",
		Object.fromEntries(Array.from({ length: 800 }, (_, i) => [String.fromCharCode(0x4e00 + i), 0])),
	],
	[
		"nested depth 200",
		(() => {
			let v: unknown = 0;
			for (let i = 0; i < 200; i++) v = [v];
			return v;
		})(),
	],
	[
		"nested objects depth 100",
		(() => {
			let v: unknown = 0;
			for (let i = 0; i < 100; i++) v = { a: v };
			return v;
		})(),
	],
	["long key", { ["k".repeat(5000)]: 1 }],
	["array of small objects", Array.from({ length: 2000 }, (_, i) => ({ a: i, b: "x", c: null }))],
];

const ADVERSARIAL = new Set([
	"5e-324",
	"1e308",
	"-1.7976931348623157e308",
	"5e-324 x 2000",
	"1e308 x 2000",
]);

interface Sample {
	name: string;
	/** 解析时的计量。 */
	measured: number;
	size: number;
	text: number;
	/** 判断用的值。 */
	judged: number;
	kind: string;
	fresh: number;
}

describe("能成功的输入不会被判成太大", () => {
	let client: pg.Client;
	beforeAll(async () => {
		client = new pg.Client({ connectionString: ADMIN_DATABASE_URL });
		await client.connect();
		await client.query("create temp table sizes(id serial primary key, outputs jsonb)");
	});
	afterAll(async () => {
		await client?.end();
	});

	async function measure(name: string, value: unknown): Promise<Sample> {
		const scan = scanJson(value, new DiagnosticBudget(1 << 30));
		expect(scan.complete).toBe(true);
		await client.query("delete from sizes");
		await client.query("insert into sizes(outputs) values ($1::jsonb)", [
			JSON.stringify({ k: value }),
		]);
		const { rows } = await client.query(
			`select jsonb_typeof(v) as kind, pg_column_size(v) as size, pg_column_size(v::text::jsonb) as fresh, octet_length(v::text) as text,
			        case when jsonb_typeof(v) = 'string' then octet_length(v #>> '{}')
			             when jsonb_typeof(v) in ('array','object') then greatest(0, (pg_column_size(v) - $1::int) / $2::int)
			             when jsonb_typeof(v) = 'number' then 1 else 4 end as judged
			   from (select (select jsonb_object_agg(e.key, e.value) from jsonb_each(outputs) as e) -> 'k' as v from sizes) q`,
			[VALUE_SIZE_BASE, VALUE_SIZE_DIVISOR],
		);
		return {
			name,
			measured: scan.bytes,
			size: Number(rows[0].size),
			text: Number(rows[0].text),
			judged: Number(rows[0].judged),
			kind: rows[0].kind as string,
			fresh: Number(rows[0].fresh),
		};
	}

	it("固定样本", async () => {
		for (const [name, value] of FIXED) {
			const sample = await measure(name, value);
			expect(sample.judged, name).toBeLessThanOrEqual(sample.measured);
			expect(sample.size, name).toBe(sample.fresh);
			if (!ADVERSARIAL.has(name)) {
				expect(sample.text, name).toBeLessThanOrEqual(TEXT_SIZE_FACTOR * sample.measured);
			}
		}
	});

	it("随机样本（固定种子）(i)", async () => {
		const rand = mulberry32(20261207);
		for (let i = 0; i < 400; i++) {
			const sample = await measure(`random ${i}`, randomValue(rand, 6, false));
			expect(sample.judged, sample.name).toBeLessThanOrEqual(sample.measured);
			expect(sample.text, sample.name).toBeLessThanOrEqual(TEXT_SIZE_FACTOR * sample.measured);
		}
	});

	it("随机样本（固定种子）(ii)", async () => {
		const rand = mulberry32(20261207);
		for (let i = 0; i < 400; i++) {
			const sample = await measure(`random ${i}`, randomValue(rand, 6, true));
			expect(sample.judged, sample.name).toBeLessThanOrEqual(sample.measured);
		}
	});
});
