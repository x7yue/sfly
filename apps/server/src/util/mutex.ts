import { AsyncLocalStorage } from "node:async_hooks";

/** 一次互斥执行：`fn` 运行期间 `open` 为 true，结束（成功或抛出）后置为 false。 */
export interface MutexHold {
	open: boolean;
}

/** 当前异步调用链所在的那一次互斥执行；不在任何 `Mutex.run` 里时没有值。 */
export const currentHold = new AsyncLocalStorage<MutexHold>();

/**
 * 进程内互斥锁：控制面是单实例，所有改变运行/任务/Agent 状态的操作都串行执行，
 * 每个操作内部再用一个数据库事务落库，避免并发事件（结果上报、Agent 上下线、触发）交错。
 */
export class Mutex {
	#tail: Promise<unknown> = Promise.resolve();

	run<T>(fn: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(async () => {
			const hold: MutexHold = { open: true };
			try {
				return await currentHold.run(hold, fn);
			} finally {
				hold.open = false;
			}
		});
		this.#tail = result.catch(() => {});
		return result;
	}
}
