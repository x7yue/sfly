// 控制面启动行（main.ts 打印的 `sfly control plane <版本>: http <url>, grpc <url>`）的匹配正则。
// 版本号原样插进正则里会被当元字符：测试版 `0.6.0+beta.1` 的 `+` 是量词，匹配不到字面量，测试干等启动超时。
// 版本号先按字面量转义，任何版本号（含 `+beta.N`）都只按字面匹配。

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const controlPlaneStarted = (version: string): RegExp =>
	new RegExp(`^sfly control plane ${escapeRegExp(version)}: http (\\S+), grpc (\\S+)$`);
