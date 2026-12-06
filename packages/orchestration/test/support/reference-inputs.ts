// 引用解析测试的输入生成：固定种子的随机拼接、短输入的全部拼接。

export function* randomInputs(count: number, extra: readonly string[] = []): Generator<string> {
	let seed = 20261205;
	const rnd = () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const parts = [
		...extra,
		"${{",
		"}}",
		"$",
		"{",
		"}",
		" ",
		"\t",
		"\n",
		"\r",
		" ",
		" ",
		" ",
		"﻿",
		"　",
		"a",
		".",
		"b c",
	];
	for (let i = 0; i < count; i++) {
		let s = "";
		const len = Math.floor(rnd() * 14);
		for (let k = 0; k < len; k++) s += parts[Math.floor(rnd() * parts.length)];
		yield s;
	}
}

export function* everyShortInput(
	maxLen: number,
	alphabet: readonly string[] = ["${{", "}}", " ", "\n", "a", "$", "{", "}"],
): Generator<string> {
	const stack: Array<[string, number]> = [["", 0]];
	while (stack.length > 0) {
		const [s, depth] = stack.pop() as [string, number];
		yield s;
		if (depth < maxLen) for (const x of alphabet) stack.push([s + x, depth + 1]);
	}
}
