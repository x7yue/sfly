/**
 * 一个 JSON 值写进 PostgreSQL 的 `jsonb` 列、再读回来的样子：对象的键被重新排过（先按 UTF-8 的字节数，字节数相同的再按字节比），
 * 数组、字符串、布尔、空值照旧，`-0` 读回来是 `0`，超出双精度能表示的数的（请求体里的 `1e400` 这类，`JSON.parse` 得到
 * 无穷大，写进库里是 `null`，和 `JSON.stringify` 一样）也是 `null`。触发时请求体里的值要先过它，才和运行里（从库里读回来的值）是同一个值：
 * 运行里要打码的东西里有「对象按参数里写的键序整段写出」的几种写法，键序不同，写出来的文字就不同，总长也不同
 * （`runs/secret-size.ts` 比的就是总长，触发时放行、运行里却整段盖住，或者反过来，都是错的）。
 *
 * 和真的库对拍的用例：`test/jsonb-order.test.ts`。
 */
export function asStoredJson(value: unknown): unknown {
	const leaf = (v: unknown) => {
		if (typeof v !== "number") return v;
		// 无穷大和 NaN 写不进 JSON：`JSON.stringify` 写成 `null`，库里也是 `null`（#737）。
		if (!Number.isFinite(v)) return null;
		return Object.is(v, -0) ? 0 : v;
	};
	if (value === null || typeof value !== "object") return leaf(value);
	// 逐层处理，嵌套再深也一样。
	// 每一层：待转换的成员（数组的元素，或排好序的对象成员）、转换到第几个、已经转换好的结果。
	interface Frame {
		items: readonly unknown[];
		keys: readonly string[] | undefined;
		at: number;
		out: unknown[] | Record<string, unknown>;
	}
	const open = (container: object): Frame => {
		if (Array.isArray(container)) return { items: container, keys: undefined, at: 0, out: [] };
		const entries = Object.entries(container as Record<string, unknown>).map(([key, item]) => ({
			key,
			bytes: Buffer.from(key, "utf8"),
			item,
		}));
		entries.sort((a, b) => a.bytes.length - b.bytes.length || Buffer.compare(a.bytes, b.bytes));
		return {
			items: entries.map((e) => e.item),
			keys: entries.map((e) => e.key),
			at: 0,
			out: {},
		};
	};
	const deliver = (frame: Frame, converted: unknown) => {
		if (frame.keys === undefined) (frame.out as unknown[]).push(converted);
		else {
			// 和 JSON.parse 一样用数据属性写入：键是 `__proto__` 时也是自己的属性。
			Object.defineProperty(frame.out, frame.keys[frame.at] as string, {
				value: converted,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		frame.at++;
	};
	const stack: Frame[] = [open(value)];
	for (;;) {
		const top = stack[stack.length - 1] as Frame;
		if (top.at >= top.items.length) {
			stack.pop();
			const done = top.out;
			const parent = stack[stack.length - 1];
			if (parent === undefined) return done;
			deliver(parent, done);
			continue;
		}
		const item = top.items[top.at];
		if (item !== null && typeof item === "object") stack.push(open(item));
		else deliver(top, leaf(item));
	}
}
