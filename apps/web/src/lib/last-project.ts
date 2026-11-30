/**
 * 「上次用的项目」（#499）：浏览器里记着的、打开过并且能进的项目，只用来给不带项目的旧地址和不在项目下的页面选项目。
 * 单独放一个文件、不依赖接口：运行监控的链接（`monitor/run-link.ts`）也用它，那个文件 e2e 也会引用。
 */

/** 默认项目：迁移时建出，没有上次用的项目时去它。 */
export const DEFAULT_PROJECT = "default";

const LAST_PROJECT_KEY = "sfly:last-project";

/** 上次用的项目（打开过、并且能进的那个）；没有时是默认项目。 */
export function lastProject(): string {
	try {
		return localStorage.getItem(LAST_PROJECT_KEY) || DEFAULT_PROJECT;
	} catch {
		return DEFAULT_PROJECT;
	}
}

/** 记下这次用的项目（确认能进之后由项目的布局调用）。 */
export function rememberProject(project: string): void {
	try {
		localStorage.setItem(LAST_PROJECT_KEY, project);
	} catch {
		// 浏览器不让写（隐私模式）：只是少了「上次用的项目」，不影响别的。
	}
}
