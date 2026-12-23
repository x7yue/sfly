/**
 * URL 路径的一段：和 `encodeURIComponent` 一样转义，但保留 `+`（`encodeURIComponent` 把它写成 `%2B`）。
 * 版本号（测试版 `0.6.0+beta.1`，docs/agents/branching-and-release.md「测试版发布」）在路径里可以原样写 `+`（RFC 3986 的子分隔符，
 * 路径里不是空格）；Agent 把 SDK wheel 地址的最后一段原样当成本地文件名交给 uv，uv 只认 `+`、不认 `%2B`。
 */
export const encodePathSegment = (segment: string): string =>
	encodeURIComponent(segment).replace(/%2B/g, "+");
