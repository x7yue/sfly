// 唯一入口：同样的写法在这里不拦。
export const summary = apiQuery(actionsApi.summary, { params: { id: "task-1" } });
export const summaryKey = queryKey(actionsApi.summary, { params: { id: "task-1" } });
