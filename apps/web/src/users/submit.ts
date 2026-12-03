/**
 * 带明文密码的弹窗怎么提交（#1090，高风险）：不依赖 React，单独测。三条规矩：
 * 1. **取值和清空在发请求之前、同一步**：`take` 从输入框读出提交的内容并把输入框当场清空，`send` 才被调用（请求入口处输入框已经是空的）；
 * 2. **失败只留下可展示的文字**：捕获的错误当场换成一句话（`describe`），原始异常、`details`、`cause` 不离开这里，不进组件状态；
 * 3. **请求只影响发起它的那次打开**：关闭或重新打开弹窗（{@link RequestGate.reset}）之后，旧请求完成时不碰界面，不关新表单、
 *    不把旧的错误写进来；成功了照样通知调用方（要刷新用户列表）。
 */

/** 弹窗每打开、关闭一次换一代；请求发出时记下这一代，完成时看还是不是同一代。 */
export class RequestGate {
	#generation = 0;
	/** 关闭、重新打开时调：在这之前发出的请求都变成过期的。 */
	reset(): void {
		this.#generation += 1;
	}
	/** 记下此刻这一代，返回「请求完成时这一代还没变吗」。 */
	begin(): () => boolean {
		const started = this.#generation;
		return () => started === this.#generation;
	}
}

export async function submitSecret<Body, Value>(options: {
	gate: RequestGate;
	/** 读出提交的内容并清空输入框；在 `send` 之前调用。 */
	take: () => Body;
	send: (body: Body) => Promise<Value>;
	/** 把错误换成给人看的一句话（不含请求体）。 */
	describe: (error: unknown) => string;
	/** 请求开始：界面进入「进行中」。 */
	onStart: () => void;
	/** 仍是发起它的那次打开：成功。 */
	onDone: (value: Value) => void;
	/** 仍是发起它的那次打开：失败，只有一句话。 */
	onFailed: (message: string) => void;
	/** 成功了，但弹窗已经关过或重开过：只做和界面无关的事（刷新用户列表等）。 */
	onStaleDone: (value: Value) => void;
}): Promise<void> {
	const current = options.gate.begin();
	const body = options.take();
	options.onStart();
	let value: Value;
	try {
		value = await options.send(body);
	} catch (error) {
		// 原始异常在这里变成一句话，之后谁也拿不到它。
		const message = options.describe(error);
		if (current()) options.onFailed(message);
		return;
	}
	if (current()) options.onDone(value);
	else options.onStaleDone(value);
}
