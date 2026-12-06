// 名字序列测试的辅助：只许下标读取的数组、数组方法的间谍、版本比较、固定种子的随机数。

/** 一个名字的计量种类编号：与 `newMeter` 里 `by` 数组的下标对应。 */
export const KIND_NAME = 5;

/** `newMeter` 里每一类的权重；总量等式用它们按类加权求和。 */
const WEIGHTS = [1, 1, 3, 1, 1, 1, 1, 1];

/** 一个计量对象已用的总量，按每类的权重求和。 */
export function weighted(meter: { by: number[] }): number {
	return meter.by.reduce((sum, used, kind) => sum + used * (WEIGHTS[kind] as number), 0);
}

/** 版本号的比较：从新到旧。 */
export function newer(a: string, b: string): number {
	const x = a.split(".").map(Number);
	const y = b.split(".").map(Number);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (y[i] ?? 0) - (x[i] ?? 0);
		if (d) return d;
	}
	return 0;
}

/** 固定种子的随机数，每次取 [0, 1)。 */
export function rng(seed: number): () => number {
	let a = seed;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export interface ProbeStats {
	/** 按下标读取的次数。 */
	reads: number;
	/** 访问过的非下标属性（数组方法、迭代器等）。 */
	methods: string[];
}

/** 只许下标读取和 length 的数组：任何方法访问都记下来，按下标读取的次数也记下来。 */
export function probeArray<T>(
	length: number,
	element: (index: number) => T,
): { arr: T[]; stats: ProbeStats } {
	const stats: ProbeStats = { reads: 0, methods: [] };
	const arr = new Proxy([] as T[], {
		get(_target, key) {
			if (key === "length") return length;
			if (typeof key === "string" && /^\d+$/.test(key)) {
				stats.reads++;
				return element(Number(key));
			}
			stats.methods.push(String(key));
			return undefined;
		},
	});
	return { arr, stats };
}

/** 访问过的方法名，去重后用于报错文字。 */
export const methodNames = (stats: ProbeStats): string => [...new Set(stats.methods)].join(",");

export type ArrayMethod = "sort" | "map" | "filter" | "slice" | "concat" | "flat" | "flatMap";

export const WHOLE_ARRAY_METHODS: readonly ArrayMethod[] = [
	"sort",
	"map",
	"filter",
	"slice",
	"concat",
	"flat",
	"flatMap",
];

export interface ArrayCall {
	name: ArrayMethod;
	/** 被调用时数组的长度。 */
	length: number;
}

/** 运行期间在 `Array.prototype` 上装间谍，记下被调用的方法和数组长度；结束后还原。 */
export function spyOnArrays<R>(
	names: readonly ArrayMethod[],
	run: () => R,
): { result: R; calls: ArrayCall[] } {
	const proto = Array.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
	const saved = names.map((name) => proto[name] as (...args: unknown[]) => unknown);
	const calls: ArrayCall[] = [];
	names.forEach((name, i) => {
		proto[name] = function (this: unknown[], ...args: unknown[]) {
			calls.push({ name, length: this.length });
			return (saved[i] as (...args: unknown[]) => unknown).apply(this, args);
		};
	});
	try {
		return { result: run(), calls };
	} finally {
		names.forEach((name, i) => {
			proto[name] = saved[i] as (...args: unknown[]) => unknown;
		});
	}
}
