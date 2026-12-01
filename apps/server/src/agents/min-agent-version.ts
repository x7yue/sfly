import { compareVersions } from "@sfly/orchestration";

/**
 * 控制面最低支持的 Agent 版本（#436，docs/ARCHITECTURE.md §5.5「最低支持的 Agent 版本」）：**上一个 Release**。
 * 这是跨版本自更新测试（`pnpm test:bundle`，ADR 0014）实际保证的范围：升级控制面之后，上一个 Release 的 Agent 在新控制面上
 * 跑完手上的任务再自更新。更旧的 Agent 握手时被拒绝（{@link belowMinimumAgentVersion}），提示手动升级，控制面里不再留兼容它们的分支。
 *
 * 发版时改成这次发版的上一个 Release：`scripts/release/version.sh check vX.Y.Z`（发版工作流跑它）检查它等于低于 X.Y.Z 的
 * 最高 Release tag，不等时失败并写明怎么改。脚本按 `MIN_AGENT_VERSION = "X.Y.Z"` 这一行读它，写法不要改。
 */
export const MIN_AGENT_VERSION = "0.4.0";

/** 这个版本的 Agent 低于最低支持的版本 `minimum`（默认 {@link MIN_AGENT_VERSION}）：握手时拒绝。 */
export function belowMinimumAgentVersion(version: string, minimum = MIN_AGENT_VERSION): boolean {
	return compareVersions(version, minimum) < 0;
}

/**
 * 拒绝时回给 Agent 的报错（Agent 每次重连都把它打到自己的标准错误上，systemd 的日志里看得到），也是 Agent 页显示的下一步。
 * 只写版本号和怎么做，不带名称以外的 Hello 内容。
 */
export function belowMinimumMessage(
	name: string,
	version: string,
	controlPlaneUrl: string,
	minimum = MIN_AGENT_VERSION,
): string {
	return (
		`Agent「${name}」的版本 ${version} 低于控制面支持的最低版本 ${minimum}（控制面只支持上一个 Release 起的 Agent），` +
		`连接被拒绝，也就不能自动更新。在这台 Agent 的机器上手动升级：重新运行安装命令` +
		`（curl -fsSL ${controlPlaneUrl}/install.sh | sh -s -- 加上原来的参数，名称和凭据不变；` +
		`当初用 sudo 装成系统级服务的照样用 sudo），见安装文档「版本与自动更新」里的「手动升级」`
	);
}
