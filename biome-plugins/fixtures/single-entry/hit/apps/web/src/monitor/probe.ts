// 在 useRunFocus / useActionSummary 之外自己拼这两个接口的查询。
// @hit
export const focus = apiQuery(runFocusApi.focus, { params: { id: "run-1" } });
// @hit
export const focusKey = queryKey(runFocusApi.focus, { params: { id: "run-1" } });
// @hit
export const summary = apiQuery(actionsApi.summary, { params: { id: "task-1" } });
// @hit
export const summaryKey = queryKey(actionsApi.summary, { params: { id: "task-1" } });
