import { defineConfig, devices } from "@playwright/test";

/**
 * 端到端测试与视觉回归（ADR 0005）：每个测试启动自己的真实控制面（托管 dist/ 中的前端构建产物）、
 * 独立的 PostgreSQL 数据库和手动时钟，见 e2e/fixtures.ts。`pnpm test:e2e` 会先构建前端。
 *
 * 视觉基线依赖字体渲染，只在 Playwright 官方镜像里生成和比对（CI 也在同一镜像中运行），
 * 本机用 `pnpm test:e2e:docker`（更新基线加 `--update-snapshots`）。两者都设置 SFLY_VISUAL=1；
 * 未设置时（直接在本机 `pnpm test:e2e`）跳过视觉回归，只跑功能用例。
 */
const visual = process.env.SFLY_VISUAL === "1";

export default defineConfig({
	testDir: "e2e",
	// 整个运行开始前建一个已迁移的模板库，每个用例的测试库从它复制，迁移只跑一次（#613）。
	globalSetup: "./e2e/global-setup.ts",
	// 视觉用例按命名约定认：以 visual 开头的 spec（`visual-*.spec.ts`），普通模式都跳过。
	testIgnore: visual ? [] : ["**/visual*.spec.ts"],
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
		// 固定 Skia 的栅格路径：Chromium 默认按 CPU 指令集（SSE/AVX/AVX-512/NEON）在运行时挑 Skia 的 SIMD 实现。
		// 同一镜像、同一份 DOM 在不同机型的 CI runner 上，50% 缩放画布里 1px 连线的抗锯齿边缘会被取整成略微不同的
		// 覆盖度（editor-run-state-stopped.png 在部分 x86_64 runner 上整条 travelled 连线的底边淡 13 个灰阶、
		// 高亮连线的顶边亮 10 个灰阶，恰好 17 个像素被 pixelmatch 判为不同，见 #1419）。这是确定的机器差异，
		// 不是没等住。关掉运行时分发让所有 x86_64 机器走同一份基础实现；arm64 本机与 x86_64 镜像加这个参数后
		// 现有基线仍然匹配（0 个超出阈值的像素）。
		launchOptions: { args: ["--disable-skia-runtime-opts"] },
	},
	projects: [{ name: "chromium" }],
});
