// Drizzle 表定义（唯一来源）。修改后运行 `pnpm --filter @sfly/server db:generate --name <描述>` 生成迁移。
// 表随各票据加入，见 docs/ARCHITECTURE.md §6.2。按领域分在下面几个文件里（#844），这里汇总：
// 别的代码、drizzle-kit（drizzle.config.ts）都从这里取。

export * from "./access-schema.js";
export * from "./agent-schema.js";
export * from "./feishu-schema.js";
export * from "./identity-schema.js";
export * from "./orchestration-schema.js";
export * from "./peer-ticket-schema.js";
export * from "./run-schema.js";
export * from "./session-schema.js";
export * from "./vault-schema.js";
export * from "./version-conflict-schema.js";
