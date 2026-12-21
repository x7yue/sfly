# @sfly/web

sfly 的前端：纯 SPA（TanStack Router + TanStack Query、shadcn/ui on Base UI、Tailwind v4、React Flow），构建产物由控制面在同一端口托管（ADR 0006）。

- 架构与页面：`docs/ARCHITECTURE.md §7`
- 设计体系（token、CSS layer、组件清单、状态样式、快捷键注册表、新页面检查清单）：`docs/DESIGN-SYSTEM.md`
- HTTP 契约：`packages/schema/src/http/contract.ts` 文件头；客户端在 `src/lib/api.ts`、`src/lib/sse.ts`

| 命令 | 作用 |
|---|---|
| `pnpm dev` | vite 开发服务器（端口 3000，`/api` 代理到 `SFLY_API_URL`，默认 `http://127.0.0.1:8080`） |
| `pnpm build` | 生成 `dist/`（路由树 `src/routeTree.gen.ts` 在构建时生成） |
| `pnpm test` | 纯逻辑模块的 vitest 单测 |
| `pnpm test:e2e` | 构建 API 客户端和前端后运行 Playwright 端到端测试（`e2e/`，不含视觉回归） |
| `pnpm typecheck` | 源码与 e2e 的类型检查 |

视觉回归只在 Playwright 官方镜像里比对：在仓库根目录运行 `pnpm test:e2e:docker`（加 `--update-snapshots` 更新 `e2e/__screenshots__` 的基线）。
在 macOS 上（Docker Desktop）一次跑全量视觉回归，偶尔有个别用例失败：「准备 page 30 秒超时」，或页面里有一个请求一直没有结束；失败的用例每次不同，换一遍就过，CI（Linux）上没有出现过。视觉全量偶发失败先单独重跑那条用例（`pnpm test:e2e:docker -g "用例名"`），单独重跑能过的就不是这次改动引起的。

## 字体与字号

- 字体经 `@fontsource` 打包进 `dist/`，不依赖外网或系统字体：`Geist`（拉丁界面文字，400/500/600）、`Geist Mono`（数值、ID、版本号、命令，400/500/600）、`Noto Sans SC`（中文，400/500/700——没有 600 的 SemiBold，中文的 600 由浏览器按 CSS 字重匹配落到 700 Bold；等宽字体里的中文也回退到它）。导入清单在 `src/styles/fonts.css`，构建时 `vite.config.ts` 的 `fontsWoff2Only` 去掉每段 `@font-face` 里的 woff 回退，只留 woff2。
- e2e 用的 Playwright 镜像不需要装这些字体：页面加载的是构建产物里自带的字体，`shell.spec.ts` 在浏览器里核对三套字体各字重都已加载。
- 字号只有十档（`caption`、`meta`、`mono`、`mono-sm`、`body`、`body-strong`、`lead`、`section`、`title`、`hero`），定义在 `src/styles/app.css` 的 `@theme inline`；不得出现小于 12px 的字号，全角中文标题不加 `-0.04em` 字距（`src/lib/typography.ts` 的 `titleTracking`）。规则由 `src/styles/typography.test.ts`、`src/styles/design-rules.test.ts`、`src/lib/typography.test.ts` 守住。
