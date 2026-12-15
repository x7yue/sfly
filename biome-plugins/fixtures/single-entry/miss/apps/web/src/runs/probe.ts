// 别的接口不算；只取前缀（不带参数）的写法是失效用的，也不拦。
export const focusPrefix = queryKey(runFocusApi.focus);
export const list = apiQuery(runsApi.list, { query: { page: 1 } });
export const other = queryKey(actionsApi.page, { params: { id: "task-1" } });
