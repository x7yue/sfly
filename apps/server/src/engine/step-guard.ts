import type { Tx } from "../db/database.js";
import { currentHold, type MutexHold } from "../util/mutex.js";
import type { Step } from "./step.js";

/** 事务 → 登记它时所在的那一次互斥执行。 */
const liveSteps = new WeakMap<Tx, MutexHold>();

/** 在互斥执行的调用链里跑事务体：登记这个事务属于当前这一次互斥执行，结束时撤销。 */
export async function withLiveStep<T>(tx: Tx, fn: () => Promise<T>): Promise<T> {
	const hold = currentHold.getStore();
	if (hold === undefined) throw new Error("不在互斥执行里，不能开始一次状态迁移");
	liveSteps.set(tx, hold);
	try {
		return await fn();
	} finally {
		liveSteps.delete(tx);
	}
}

/** 要写运行输入总量的函数先调用：`step` 必须是此刻仍在进行的这次互斥执行里、这条调用链上的那次状态迁移。 */
export function assertLiveStep(step: Pick<Step, "tx">): void {
	const hold = liveSteps.get(step.tx);
	if (hold === undefined || !hold.open || currentHold.getStore() !== hold) {
		throw new Error("不是当前互斥执行里的状态迁移");
	}
}
