/** 控制台里一次运行的运行监控页的路径（#499：属于项目的页面都在 `/p/<项目>/` 下）。对外的链接（飞书卡片、预检和版本冲突的说明）都用它。 */
export const runPagePath = (project: string, runId: string): string =>
	`/p/${project}/runs/${runId}`;
