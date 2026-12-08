import type { OrchestrationWarning } from "@sfly/orchestration";

/**
 * 编辑器里显示的警告：警告只是提示，算不出来时（记一条日志，只写这一步没算出来，不带错误本身）显示没有警告，编辑器照常打开、照常编辑。
 * `compute` 是文档的静态检查（`documentWarnings`）。
 */
export function editorWarnings(compute: () => OrchestrationWarning[]): OrchestrationWarning[] {
	try {
		return compute();
	} catch {
		console.error("场景的警告没有算出来，编辑器里暂时不显示警告");
		return [];
	}
}
