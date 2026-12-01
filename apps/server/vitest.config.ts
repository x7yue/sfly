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
			// 已知、待决定的位置：调用位置和事务开在哪两样原样都对上才不抛，照样报出来；别的一律抛。#455 第 2 步逐处决定之后清空了：
			// 事务里要用连接池的，要么显式传事务，要么经 outsideTransaction 写明有意独立和原因。
			SFLY_POOL_IN_TRANSACTION_KNOWN: JSON.stringify([]),
		},
		// 每个测试文件在独立进程里运行，各自创建临时数据库。
		pool: "forks",
		testTimeout: 20_000,
		hookTimeout: 60_000,
	},
});
