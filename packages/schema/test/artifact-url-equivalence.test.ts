import { describe, expect, it } from "vitest";
import { parseArtifactUrl } from "../src/artifact-url.js";

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PREVIOUS = new RegExp(
	`^https?://[^\\s"]*/tasks/(${UUID_PATTERN})/artifacts/([^\\s"?#]+)$`,
	"i",
);

function previous(value: string): { taskId: string; name: string } | null {
	const m = PREVIOUS.exec(value);
	if (!m?.[1] || !m[2]) return null;
	try {
		return { taskId: m[1], name: m[2].split("/").map(decodeURIComponent).join("/") };
	} catch {
		return null;
	}
}

const ID = "0b6f1c2a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
const OTHER = "ffffffff-0000-4000-8000-123456789abc";

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const PIECES = [
	"http://",
	"https://",
	"HTTPS://",
	"ftp://",
	"host",
	"host:8080",
	"/",
	"/tasks/",
	"/TASKS/",
	`/tasks/${ID}/artifacts/`,
	`/Tasks/${ID.toUpperCase()}/Artifacts/`,
	`/tasks/${OTHER}/artifacts/`,
	`/tasks/${ID.slice(0, 35)}/artifacts/`,
	`/tasks/${ID}/artifact/`,
	"x",
	"out/a.txt",
	"%E4%B8%AD",
	"%20",
	"%E0%A4%A",
	"%",
	"?",
	"#",
	"?a=b",
	" ",
	"\t",
	"\n",
	"\u3000",
	"\u00a0",
	"\u2028",
	"\ufeff",
	'"',
	"ſ",
	"\u212a",
	"\ud800",
	"中",
];

describe("产物地址解析与旧写法一致", () => {
	it("固定种子的随机串", () => {
		const next = random(20261205);
		for (let i = 0; i < 40000; i++) {
			const length = 1 + Math.floor(next() * 9);
			let value = next() < 0.8 ? (next() < 0.5 ? "http://" : "https://") : "";
			for (let j = 0; j < length; j++) {
				value += PIECES[Math.floor(next() * PIECES.length)];
			}
			expect(parseArtifactUrl(value), JSON.stringify(value)).toEqual(previous(value));
		}
	});

	it("固定种子的随机串，以合法地址为底", () => {
		const next = random(7);
		for (let i = 0; i < 20000; i++) {
			let value = `http://h/tasks/${ID}/artifacts/${["a", "b/c", "%E4%B8%AD", ""][Math.floor(next() * 4)]}`;
			const edits = 1 + Math.floor(next() * 3);
			for (let j = 0; j < edits; j++) {
				const at = Math.floor(next() * (value.length + 1));
				const piece = PIECES[Math.floor(next() * PIECES.length)] ?? "";
				value =
					next() < 0.5
						? value.slice(0, at) + piece + value.slice(at)
						: value.slice(0, at) + value.slice(at + 1 + Math.floor(next() * 3));
			}
			expect(parseArtifactUrl(value), JSON.stringify(value)).toEqual(previous(value));
		}
	});

	const cases: Record<string, string> = {
		重叠的两处取靠后的: `http://h/tasks/${ID}/artifacts/tasks/${OTHER}/artifacts/x`,
		靠后一处名称为空: `http://h/tasks/${ID}/artifacts/a/tasks/${OTHER}/artifacts/`,
		靠后一处名称含问号: `http://h/tasks/${ID}/artifacts/a/tasks/${OTHER}/artifacts/b?c`,
		前缀里有问号和井号: `http://h/p?q=1#f/tasks/${ID}/artifacts/z`,
		名称里有问号: `http://h/tasks/${ID}/artifacts/z?w`,
		名称里有井号: `http://h/tasks/${ID}/artifacts/z#w`,
		大写方案和大写十六进制: `HTTP://H/TASKS/${ID.toUpperCase()}/ARTIFACTS/Z`,
		方案后紧跟路径: `http:///tasks/${ID}/artifacts/x`,
		只有方案: "http://",
		空串: "",
		方案不对: `file:///tasks/${ID}/artifacts/x`,
		带空格: `http://h /tasks/${ID}/artifacts/x`,
		名称带空格: `http://h/tasks/${ID}/artifacts/x y`,
		带引号: `http://h/"/tasks/${ID}/artifacts/x`,
		名称带换行: `http://h/tasks/${ID}/artifacts/x\n`,
		带全角空格: `http://h/\u3000/tasks/${ID}/artifacts/x`,
		带不间断空格: `http://h/tasks/${ID}/artifacts/x\u00a0`,
		带字节序标记: `http://h/tasks/${ID}/artifacts/\ufeffx`,
		带行分隔符: `http://h/tasks/${ID}/artifacts/x\u2028y`,
		名称解码失败: `http://h/tasks/${ID}/artifacts/%E0%A4%A`,
		任务号少一位: `http://h/tasks/${ID.slice(1)}/artifacts/x`,
		任务号含非十六进制: `http://h/tasks/${ID.replace("0b", "0z")}/artifacts/x`,
		特殊大小写字符不当作字母: `http://h/taſks/${ID}/artifacts/x`,
		开尔文符号不当作字母: `http://h/tas\u212as/${ID}/artifacts/x`,
		孤立代理项: `http://h/tasks/${ID}/artifacts/\ud800`,
		名称恰好一个字符: `http://h/tasks/${ID}/artifacts/x`,
		名称恰好没有字符: `http://h/tasks/${ID}/artifacts/`,
		路径段多层: `http://h/tasks/${ID}/artifacts/a/b/c/%E4%B8%AD.txt`,
		连续斜杠的名称: `http://h/tasks/${ID}/artifacts//x`,
	};
	for (const [name, value] of Object.entries(cases)) {
		it(`边角：${name}`, () => {
			expect(parseArtifactUrl(value)).toEqual(previous(value));
		});
	}
});

describe("产物地址解析的耗时", () => {
	const MIB = 1024 * 1024;
	const REF = `/tasks/${ID}/artifacts/a`;
	const shapes: Record<string, string> = {
		样本1: `http://${REF.repeat(Math.ceil(MIB / REF.length))}#`,
		样本2: `http://${REF.repeat(Math.ceil(MIB / REF.length))}?`,
		样本3: `http://${REF.repeat(Math.ceil(MIB / REF.length))} `,
		样本4: `http://${REF.repeat(Math.ceil(MIB / REF.length))}`,
		样本5: `http://${"/".repeat(MIB)}`,
		样本7: `http://${"/tasks/".repeat(Math.ceil(MIB / 7))}`,
		样本6: `http://${`/tasks/${ID}/artifact`.repeat(Math.ceil(MIB / 53))}#`,
	};
	for (const [name, value] of Object.entries(shapes)) {
		it(`1 MiB：${name}`, () => {
			const start = performance.now();
			parseArtifactUrl(value);
			expect(performance.now() - start).toBeLessThan(1000);
		});
	}
});
