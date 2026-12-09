// 运行状态整份大小的限制：随机的运行，和「每去掉一条就整份重新数字节」的参照写法逐项比对。
import { describe, expect, it } from "vitest";
import {
	projectRunState,
	type RunState,
	type RunStateSource,
	runStateBytes,
} from "../src/index.js";

/** 限制整份大小的参照写法：每去掉一条就整份重新数字节。 */
function fitReference(state: RunState, maxBytes: number): void {
	if (runStateBytes(state) <= maxBytes) return;
	const nodes = new Map(
		state.chains.flatMap((chain) => chain.nodes.map((node) => [node.node_id, node] as const)),
	);
	state.truncated = true;
	for (const id of [...state.failures].reverse()) {
		if (runStateBytes(state) <= maxBytes) return;
		const error = nodes.get(id)?.error;
		if (!error || error.message === "") continue;
		error.message = "";
		error.message_truncated = true;
	}
}

/** 确定的伪随机数（同一个种子同一串数）。 */
function randomOf(seed: number): () => number {
	let x = seed >>> 0 || 1;
	return () => {
		x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
		return x / 2 ** 32;
	};
}

const PIECES = ["a", "ValueError: ", "中文", "é", "😀", '"', "\\", "\n", "\t", "\u0001", " ", "x"];

/** 随机的运行：几个链实例、几个节点（节点 ID 在链实例之间可能重复）、一部分失败，错误信息长短和字符都不一样。 */
function randomSource(seed: number): RunStateSource {
	const random = randomOf(seed);
	const pick = (n: number) => Math.floor(random() * n);
	const text = (max: number) =>
		Array.from({ length: pick(max) }, () => PIECES[pick(PIECES.length)]).join("");
	const chains = Array.from({ length: 1 + pick(4) }, (_, c) => ({
		id: `c${c}`,
		chain_id: `s${c}`,
		name: c === 0 ? null : `子流程${c}`,
		depth: c === 0 ? 0 : 1,
		parent_chain_instance_id: c === 0 ? null : "c0",
		async_node_id: c === 0 ? null : `spawn${c}`,
		status: "running" as const,
		started_at: "2026-01-01T00:00:00.000Z",
		ended_at: null,
		nodes: Array.from({ length: 1 + pick(6) }, (_, n) => {
			const failed = random() < 0.6;
			// 节点 ID 偶尔和别的链实例里的重复。
			const nodeId = random() < 0.2 ? `shared${pick(2)}` : `c${c}n${n}`;
			return {
				node_id: nodeId,
				display_name: null,
				kind: "package",
				status: failed ? ("failed" as const) : ("success" as const),
				attempts: [
					{
						attempt: 1,
						started_at: "2026-01-01T00:00:01.000Z",
						ended_at: `2026-01-01T00:00:${String(10 + pick(40))}.000Z`,
						error: failed
							? { kind: "node_error", message: `${text(120)}ValueError: ${text(200)}` }
							: null,
					},
				],
			};
		}),
	}));
	return {
		run: {
			id: "r",
			scenario: { id: "s", name: "巡检", version: 1 },
			status: "running",
			triggered_by: "小明",
			triggered_via: null,
			started_at: "2026-01-01T00:00:00.000Z",
			ended_at: null,
			cancel: null,
		},
		chains,
	};
}

describe("整份状态的大小限制：随机的运行", () => {
	it("限制整份大小之后的结果，和参照写法逐项相同（异常信息有长有短、含引号反斜杠换行和多字节字符）", () => {
		let trimmed = 0;
		let partial = 0;
		let kept = 0;
		for (let seed = 1; seed <= 400; seed++) {
			const random = randomOf(seed * 7919);
			const limits = random() < 0.3 ? { message: 1 + Math.floor(random() * 60) } : {};
			const source = randomSource(seed);
			const unlimited = projectRunState(source, { limits });
			const full = runStateBytes(unlimited);
			// 从放得下到连全部去掉也放不下，各种上限都取到。
			const bytes = Math.floor(full * (0.02 + random() * 1.08));
			const expected = structuredClone(unlimited);
			fitReference(expected, bytes);
			const actual = projectRunState(source, { limits: { ...limits, bytes } });
			expect(actual, `seed ${seed}`).toEqual(expected);
			if (!actual.truncated) kept++;
			else if (actual.chains.some((c) => c.nodes.some((n) => n.error?.message === ""))) partial++;
			else trimmed++;
		}
		// 几种情形都有，随机数据才有区分力。
		expect(kept).toBeGreaterThan(20);
		expect(partial).toBeGreaterThan(20);
		expect(trimmed).toBeGreaterThan(5);
	});
	it("上限正好等于某一步去掉之后的大小，或者少一个字节：结果和参照写法逐项相同", () => {
		let boundaries = 0;
		for (let seed = 1; seed <= 150; seed++) {
			const source = randomSource(seed);
			const unlimited = projectRunState(source);
			// 参照写法每一步之后整份的字节数：开始（顶层 truncated 已置为 true）、每去掉一条之后。
			const walk = structuredClone(unlimited);
			walk.truncated = true;
			const nodes = new Map(
				walk.chains.flatMap((chain) => chain.nodes.map((node) => [node.node_id, node] as const)),
			);
			const sizes = [runStateBytes(walk)];
			for (const id of [...walk.failures].reverse()) {
				const error = nodes.get(id)?.error;
				if (!error || error.message === "") continue;
				error.message = "";
				error.message_truncated = true;
				sizes.push(runStateBytes(walk));
			}
			for (const size of sizes) {
				for (const bytes of [size, size - 1]) {
					const expected = structuredClone(unlimited);
					fitReference(expected, bytes);
					expect(
						projectRunState(source, { limits: { bytes } }),
						`seed ${seed} bytes ${bytes}`,
					).toEqual(expected);
					boundaries++;
				}
			}
		}
		expect(boundaries).toBeGreaterThan(500);
	});
});
