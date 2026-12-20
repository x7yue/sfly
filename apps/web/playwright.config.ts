import { defineConfig, devices } from "@playwright/test";

/**
 * 端到端测试与视觉回归（ADR 0005）：每个测试启动自己的真实控制面（托管 dist/ 中的前端构建产物）、
 * 独立的 PostgreSQL 数据库和手动时钟，见 e2e/fixtures.ts。`pnpm test:e2e` 会先构建前端。
 *
 * 视觉基线依赖字体渲染，只在 Playwright 官方镜像里生成和比对（CI 也在同一镜像中运行），
 * 本机用 `pnpm test:e2e:docker`（更新基线加 `--update-snapshots`）。两者都设置 SFLY_VISUAL=1；
 * 未设置时（直接在本机 `pnpm test:e2e`）跳过视觉回归，只跑功能用例。
 */
/*
 * 截图迁移过渡名单（按 #1418 暂定，M5 迁移期，#1395 起）：
 * 这一批页面的截图基线还是旧皮肤；token 基础 PR 不改任何截图（SPEC 的 8.8：分批更新、禁止全量重录）。
 * 每个页面 PR 迁移一页时，把那个页面的 spec 从这里删掉，并用 `pnpm test:e2e:docker --update-snapshots` 重录它自己的基线、
 * 人工过目 diff；W-01（#1414）在名单清空后删掉这个开关。
 */
export const PENDING_VISUAL = [
	"visual-account",
	"visual-agents",
	"visual-dashboard",
	"visual-docs",
	"visual-editor",
	"visual-feishu-bots",
	"visual-monitor",
	"visual-packages",
	"visual-presets",
	"visual-project-settings",
	"visual-runs",
	"visual-scenarios",
	"visual-shell",
	"visual-users",
	"visual-versions",
] as const;

const visual = process.env.SFLY_VISUAL === "1";

export default defineConfig({
	testDir: "e2e",
	// 整个运行开始前建一个已迁移的模板库，每个用例的测试库从它复制，迁移只跑一次（#613）。
	globalSetup: "./e2e/global-setup.ts",
	// 视觉用例按命名约定认：以 visual 开头的 spec（`visual-*.spec.ts`），普通模式都跳过。
	// 视觉回归模式下跳过仍在 PENDING_VISUAL 里的页面（旧皮肤基线，等各页面 PR 迁完再开）。
	testIgnore: visual ? PENDING_VISUAL.map((name) => `**/${name}.spec.ts`) : ["**/visual*.spec.ts"],
	outputDir: "test-results",
	snapshotPathTemplate: "{testDir}/__screenshots__/{testFilePath}/{arg}{ext}",
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: 0,
	workers: process.env.CI ? 2 : undefined,
	// GitHub Actions 上的 github 报告器把失败的用例写成 check run 注释：
	// `gh api repos/{owner}/{repo}/check-runs/<job id>/annotations` 就能列出，不用下载日志。
	reporter: process.env.CI
		? [
				["list"],
				["html", { open: "never" }],
				...(process.env.GITHUB_ACTIONS ? [["github"] as [string]] : []),
			]
		: "list",
	timeout: 30_000,
	expect: {
		toHaveScreenshot: {
			animations: "disabled",
			caret: "hide",
			// 每个像素的颜色距离阈值（pixelmatch，Playwright 的默认值是 0.2）：0.2 宽到整行文字换了写法
			// （「尝试 1」改成「第 1 次尝试」）、表格选中行的底色深了 8 个灰度级都能通过。0.03 能发现这两种变化和
			// 一个字的改动；同一份代码连渲两遍偶尔有 1 个像素不同（抗锯齿判断之后剩下的），所以允许最多 10 个像素
			// 不同（`maxDiffPixels`）：真的改了一个字至少 60 个像素。取值的依据和试验写在 docs/ARCHITECTURE.md §7.5。
			threshold: 0.03,
			maxDiffPixels: 10,
		},
	},
	use: {
		...devices["Desktop Chrome"],
		viewport: { width: 1440, height: 900 },
		locale: "zh-CN",
		timezoneId: "Asia/Shanghai",
		colorScheme: "dark",
		trace: "retain-on-failure",
	},
	projects: [{ name: "chromium" }],
});
