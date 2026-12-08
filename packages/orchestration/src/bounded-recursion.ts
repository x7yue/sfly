/**
 * 嵌套的值（输入值、类型声明）的逐层处理：把每一层写成生成器，`yield 子任务` 交出下一层，结果由 {@link runTask} 送回；
 * 处理的顺序和提前结束的位置与逐层调用相同。
 */
export type Task<T> = Generator<Task<T>, T, T>;

/** 执行一个任务：子任务做完，把结果送回上一层。 */
export function runTask<T>(root: Task<T>): T {
	const stack: Task<T>[] = [root];
	let reply: T | undefined;
	for (;;) {
		const top = stack[stack.length - 1] as Task<T>;
		const step = top.next(reply as T);
		if (step.done) {
			stack.pop();
			if (stack.length === 0) return step.value;
			reply = step.value;
		} else {
			stack.push(step.value);
			reply = undefined;
		}
	}
}

/** 值里（进入数组和对象）所有字符串，按先序（数组按下标、对象按 `Object.values` 的顺序）。 */
export function* stringLeaves(value: unknown): Generator<string> {
	const todo: unknown[] = [value];
	while (todo.length > 0) {
		const current = todo.pop();
		if (typeof current === "string") {
			yield current;
		} else if (Array.isArray(current)) {
			for (let i = current.length - 1; i >= 0; i--) todo.push(current[i]);
		} else if (current !== null && typeof current === "object") {
			const values = Object.values(current);
			for (let i = values.length - 1; i >= 0; i--) todo.push(values[i]);
		}
	}
}
