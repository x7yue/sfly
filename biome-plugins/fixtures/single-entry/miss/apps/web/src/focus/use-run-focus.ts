// 唯一入口：同样的写法在这里不拦。
export const query = apiQuery(runFocusApi.focus, { params: { id: "run-1" } });
export const key = queryKey(runFocusApi.focus, { params: { id: "run-1" } });
