/** 一个节点包版本的节点类型按名字查（同名的取第一个）。 */
const indexes = new WeakMap<readonly { name: string }[], Map<string, { name: string }>>();

export function nodeTypeNamed<T extends { name: string }>(
	types: readonly T[],
	name: string,
): T | undefined {
	let index = indexes.get(types);
	if (!index) {
		index = new Map();
		for (const type of types) {
			const typeName = type.name;
			if (!index.has(typeName)) index.set(typeName, type);
		}
		indexes.set(types, index);
	}
	return index.get(name) as T | undefined;
}
