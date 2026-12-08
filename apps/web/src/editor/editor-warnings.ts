import type { OrchestrationWarning } from "@sfly/orchestration";

/**
 * 编辑器里显示的警告：警告只是提示，算不出来时（记一条日志）显示没有警告，编辑器照常打开、照常编辑。
 * `compute` 是文档的静态检查（`documentWarnings`）。
 */
export function editorWarnings(compute: () => OrchestrationWarning[]): OrchestrationWarning[] {
	try {
		return compute();
	} catch (error) {
		console.error("场景的警告没有算出来", error);
		return [];
	}
}
