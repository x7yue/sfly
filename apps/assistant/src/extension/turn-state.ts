// 本轮配置：要按值打码的值，和这一轮的配置是否已经读到。

export interface TurnState {
	/** 到目前为止读到过的要打码的值：装载时的模型值和每次读到的本轮 secret，只增不减。 */
	readonly known: ReadonlySet<string>;
	/** 这一轮的配置已经读到。 */
	readonly fresh: boolean;
	/** 读取本轮配置，读到的值并入 `known`。 */
	refresh(): boolean;
	/** 这一轮的配置作废。 */
	invalidate(): void;
}

export function createTurnState(deps: {
	initial: readonly string[];
	readSecrets: () => readonly string[];
}): TurnState {
	const known = new Set<string>();
	const add = (values: readonly string[]): void => {
		for (const value of values) if (value !== "") known.add(value);
	};
	add(deps.initial);
	let fresh = false;
	return {
		known,
		get fresh() {
			return fresh;
		},
		refresh() {
			try {
				const values: unknown = deps.readSecrets();
				if (!Array.isArray(values) || !values.every((value) => typeof value === "string")) {
					return false;
				}
				add(values);
				fresh = true;
				return true;
			} catch {
				return false;
			}
		},
		invalidate() {
			fresh = false;
		},
	};
}
