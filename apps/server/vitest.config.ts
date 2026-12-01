import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		globalSetup: ["test/support/agent-notice.ts"],
		// 事务进行中向连接池要连接（#455，src/db/transaction-context.ts）：测试里抛错。出清单时设成 report、配上
		// SFLY_POOL_IN_TRANSACTION_LOG，照常给连接、把每一处记进文件。
		setupFiles: ["src/db/transaction-context.ts"],
		env: {
			SFLY_POOL_IN_TRANSACTION: process.env.SFLY_POOL_IN_TRANSACTION ?? "throw",
			// 已知、待 #455 第 2 步决定的位置：调用位置和事务开在哪两样原样都对上才不抛，照样报出来；别的一律抛。
			SFLY_POOL_IN_TRANSACTION_KNOWN: JSON.stringify([
				// 动作摘要（GET /tasks/:id/actions/summary）在只读快照事务里读打码用的值，缓存没命中时 #secretDocument 用连接池
				// 读运行绑定版本的文档（不可变、不拿锁）：并进快照还是有意独立待定。#455 第 2 步决定后删。
				{ site: "src/logs/task-logs.ts:727:21", transaction: "src/http/action-routes.ts:18:19" },
				// 测试替身：钩子 afterDetailRow 在 detail() 的快照事务中间、故意在另一条连接上提交一条 turn_end，模拟别的连接上的
				// 并发提交（有意独立）；要改成钩子在事务的上下文之外跑。#455 第 2 步决定后删。
				{
					site: "src/sessions/session-store.ts:1342:38",
					transaction: "test/session-store-order.test.ts:606:19",
				},
			]),
		},
		// 每个测试文件在独立进程里运行，各自创建临时数据库。
		pool: "forks",
		testTimeout: 20_000,
		hookTimeout: 60_000,
	},
});
