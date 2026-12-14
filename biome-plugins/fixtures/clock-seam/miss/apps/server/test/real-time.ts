// 不应命中：规则的只管控制面的源码（apps/server/src）；测试自己等真实时间是测试的事。
export const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
export const now = () => Date.now();
