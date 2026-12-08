import { z } from "zod";
import { RunState } from "./http/run-summary.js";
import { documentViewNames, OrchestrationDocument } from "./orchestration-document.js";
import { MetricDeclarationView, PackageMetadata } from "./package-metadata.js";

export * from "./artifact-url.js";
export * from "./assign-limit.js";
export * from "./assistant-protocol.js";
export * from "./count-only-periods.js";
export * from "./display-text.js";
export * from "./document-names.js";
export * from "./focus-list.js";
export * from "./focus-reading.js";
export * from "./http/index.js";
export * from "./inputs-too-large.js";
export * from "./json-size.js";
export * from "./metric-format.js";
export * from "./node-retries.js";
export * from "./node-timeout.js";
export * from "./orchestration-document.js";
export * from "./package-limits.js";
export * from "./package-metadata.js";
export * from "./pending-operations.js";
export * from "./queue-timeout.js";
export * from "./removed-document-fields.js";
export * from "./removed-nodes.js";
export * from "./run-failures.js";
export * from "./run-log-order.js";
export * from "./run-log-scope.js";
export * from "./run-state.js";
export * from "./scenario-document-limits.js";
export * from "./scenario-edits.js";
export * from "./secret-mask.js";
export * from "./series.js";
export * from "./sessions.js";
export * from "./text-safety.js";
export * from "./utf8-bytes.js";

/** 导出给 Python CLI 使用的 JSON Schema：文件名（不含扩展名） → zod schema。 */
export const exportedSchemas = {
	"orchestration-document": OrchestrationDocument,
	"package-metadata": PackageMetadata,
	"run-state": RunState,
} as const;

/** 按输入形态导出 JSON Schema（draft 2020-12）；带默认值的字段在输入中可省略。 */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
	return z.toJSONSchema(schema, { io: "input", target: "draft-2020-12" });
}

/** 响应视图（不封闭、不带转换）在生成的类型里用的名字：它描述的那个 schema 的名字。 */
export const responseViewNames = {
	...documentViewNames,
	MetricDeclaration: MetricDeclarationView,
} as const;
