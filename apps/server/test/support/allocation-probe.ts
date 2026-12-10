// 记录一段时间里的大块分配：谁分配的（按连接留出的输入缓冲、连接库、其它）、多大、在哪个阶段。
// 输入缓冲按登记表的正常出口记；其余按 `Uint8Array`、`ArrayBuffer`、`Buffer` 的构造入口记，按调用栈分来源。
import { InputRegistry, type RegistryOwner } from "../../src/gateway/input-registry.js";

type AllocationOwner = "input" | "library" | "other";

interface Allocation {
	owner: AllocationOwner;
	bytes: number;
	phase: string;
}

export interface AllocationProbe {
	readonly records: Allocation[];
	/** 之后的分配记到这个阶段名下。 */
	mark(phase: string): void;
	of(owner: AllocationOwner, phase?: string): number[];
	/** 装过的登记表现在一共登记着多少字节、多少块。 */
	held(): { bytes: number; count: number };
	stop(): void;
}

function ownerOf(): AllocationOwner {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 30;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = limit;
	return stack.includes("@connectrpc") ? "library" : "other";
}

/** 只记不小于 `threshold` 字节的分配。用完必须 `stop()`。 */
export function startAllocationProbe(threshold: number): AllocationProbe {
	const records: Allocation[] = [];
	const registries = new Set<InputRegistry>();
	let phase = "start";
	let inRegistry = 0;
	const note = (bytes: unknown) => {
		if (typeof bytes !== "number" || bytes < threshold || inRegistry > 0) return;
		records.push({ owner: ownerOf(), bytes, phase });
	};

	const proto = InputRegistry.prototype;
	const acquire = proto.acquire;
	proto.acquire = function observed(this: InputRegistry, owner: RegistryOwner, bytes: number) {
		registries.add(this);
		inRegistry += 1;
		try {
			const buffer = acquire.call(this, owner, bytes);
			if (bytes >= threshold) records.push({ owner: "input", bytes, phase });
			return buffer;
		} finally {
			inRegistry -= 1;
		}
	};

	const global = globalThis as unknown as { Uint8Array: unknown; ArrayBuffer: unknown };
	const typed = global.Uint8Array as Uint8ArrayConstructor;
	const raw = global.ArrayBuffer as ArrayBufferConstructor;
	const trap = (target: object): object =>
		new Proxy(target, {
			construct(original, args, newTarget) {
				const first: unknown = args[0];
				note(typeof first === "number" ? first : undefined);
				return Reflect.construct(original as new (...a: unknown[]) => object, args, newTarget);
			},
		});
	global.Uint8Array = trap(typed);
	global.ArrayBuffer = trap(raw);
	const allocators = ["alloc", "allocUnsafe", "allocUnsafeSlow"] as const;
	const saved = allocators.map((name) => Buffer[name]);
	for (const [i, name] of allocators.entries()) {
		const original = saved[i] as (size: number, ...rest: unknown[]) => Buffer;
		(Buffer as unknown as Record<string, unknown>)[name] = (size: number, ...rest: unknown[]) => {
			note(size);
			return original.call(Buffer, size, ...rest);
		};
	}

	return {
		records,
		mark: (next) => {
			phase = next;
		},
		of: (owner, at) =>
			records
				.filter((r) => r.owner === owner && (at === undefined || r.phase === at))
				.map((r) => r.bytes),
		held: () => {
			let bytes = 0;
			let count = 0;
			for (const registry of registries) {
				bytes += registry.held;
				count += registry.count;
			}
			return { bytes, count };
		},
		stop: () => {
			proto.acquire = acquire;
			global.Uint8Array = typed;
			global.ArrayBuffer = raw;
			for (const [i, name] of allocators.entries()) {
				(Buffer as unknown as Record<string, unknown>)[name] = saved[i];
			}
		},
	};
}
