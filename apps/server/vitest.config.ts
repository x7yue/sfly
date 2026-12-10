import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		globalSetup: ["test/support/agent-notice.ts"],
		// 事务进行中向连接池要连接（#455，src/db/transaction-context.ts）：测试里抛错。出清单时设成 report、配上
		// SFLY_POOL_IN_TRANSACTION_LOG，照常给连接、把每一处记进文件。探测装在 db/database.ts 的 databaseOn 造的连接池和 db 实例上，
		// 不用在测试开始前装。
		env: {
			SFLY_POOL_IN_TRANSACTION: process.env.SFLY_POOL_IN_TRANSACTION ?? "throw",
			// 每一步提交之前把引擎的链实例账本和库里的行逐行比对（src/engine/run-chains.ts），哪处写链实例绕过了账本就红。
			SFLY_VERIFY_RUN_CHAINS: "1",
		},
		// 每个测试文件在独立进程里运行，各自创建临时数据库。
		pool: "forks",
		testTimeout: 20_000,
		hookTimeout: 60_000,
	},
});
