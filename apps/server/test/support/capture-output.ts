import { inspect } from "node:util";
import { vi } from "vitest";

/**
 * 捕获控制面写到标准输出、标准错误和 console 的全部内容（日志、事务错误日志），错误对象连 `cause`、自带的属性一起展开。
 * 用完调用 `restore()`。
 */
export function captureOutput(): {
	text: () => string;
	lines: () => string[];
	restore: () => void;
} {
	const collected: string[] = [];
	const render = (args: unknown[]): string =>
		args
			.map((arg) =>
				typeof arg === "string" ? arg : inspect(arg, { depth: 10, breakLength: Infinity }),
			)
			.join(" ");
	const spies = (["error", "warn", "log", "info", "debug"] as const).map((method) =>
		vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
			collected.push(render(args));
		}),
	);
	const writes = [process.stdout, process.stderr].map((stream) =>
		vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => {
			collected.push(
				typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString(),
			);
			return true;
		}) as never),
	);
	return {
		text: () => collected.join("\n"),
		lines: () => [...collected],
		restore: () => {
			for (const spy of [...spies, ...writes]) spy.mockRestore();
		},
	};
}
