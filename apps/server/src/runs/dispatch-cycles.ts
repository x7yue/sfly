import type { RunPlan } from "../engine/chain.js";

/**
 * 在「子流程调度子流程」的环上的子流程入口（含调度自己的）：只有它们往下算出来的东西会受「现在这条路上有哪些子流程」影响。
 * 很大的场景也能算。
 */
export function chainsOnDispatchCycle(plan: RunPlan): ReadonlySet<string> {
	const edges = new Map<string, string[]>();
	for (const chain of new Set([plan.main, ...plan.chains.values()])) {
		for (const node of chain.nodes) {
			if (node.kind !== "async") continue;
			const to = plan.dispatch.get(node.id);
			if (to === undefined || !plan.chains.has(to)) continue;
			const list = edges.get(chain.entry.id);
			if (list) list.push(to);
			else edges.set(chain.entry.id, [to]);
		}
	}
	const order = new Map<string, number>();
	const low = new Map<string, number>();
	const open: string[] = [];
	const inOpen = new Set<string>();
	const cyclic = new Set<string>();
	let clock = 0;
	for (const first of edges.keys()) {
		if (order.has(first)) continue;
		const frames: { id: string; at: number }[] = [{ id: first, at: 0 }];
		order.set(first, clock);
		low.set(first, clock++);
		open.push(first);
		inOpen.add(first);
		for (let top = frames[frames.length - 1]; top; top = frames[frames.length - 1]) {
			const next = (edges.get(top.id) ?? [])[top.at++];
			if (next !== undefined) {
				if (next === top.id) cyclic.add(next);
				if (!order.has(next)) {
					order.set(next, clock);
					low.set(next, clock++);
					open.push(next);
					inOpen.add(next);
					frames.push({ id: next, at: 0 });
				} else if (inOpen.has(next)) {
					low.set(top.id, Math.min(low.get(top.id) as number, order.get(next) as number));
				}
				continue;
			}
			frames.pop();
			const parent = frames[frames.length - 1];
			if (parent)
				low.set(parent.id, Math.min(low.get(parent.id) as number, low.get(top.id) as number));
			if (low.get(top.id) !== order.get(top.id)) continue;
			const members: string[] = [];
			for (let id = open.pop() as string; ; id = open.pop() as string) {
				inOpen.delete(id);
				members.push(id);
				if (id === top.id) break;
			}
			if (members.length > 1) for (const id of members) cyclic.add(id);
		}
	}
	return cyclic;
}
