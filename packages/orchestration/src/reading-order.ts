import { NODE_SIZE, type Position } from "./layout.js";

/**
 * 按阅读顺序排列：先上后下，纵向错开不到半张卡片的算同一行，同一行从左到右。
 * 纵坐标相同时按横坐标，再按 ID，结果不受输入顺序影响。画布的大纲按它排。
 */
export function readingOrder<T extends { id: string; position: Position }>(
	nodes: readonly T[],
): T[] {
	const byY = [...nodes].sort(
		(a, b) => a.position.y - b.position.y || a.position.x - b.position.x || (a.id < b.id ? -1 : 1),
	);
	const rows: T[][] = [];
	for (const node of byY) {
		const row = rows.at(-1);
		const top = row?.[0];
		if (row && top && node.position.y - top.position.y < NODE_SIZE.height / 2) row.push(node);
		else rows.push([node]);
	}
	return rows.flatMap((row) => row.sort((a, b) => a.position.x - b.position.x));
}
