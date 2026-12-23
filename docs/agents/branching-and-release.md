# 分支、PR 与发版

GitHub 上的规则集（`gh api repos/x7yue/sfly/rulesets`）强制执行下面带「强制」的条目；改动规则集时同步更新本文。
规则集在 GitHub 的设置里，不在仓库，没有检查对照本文。

## `main`（强制）

- 只能经 PR 以 squash 方式合入，必须通过 CI 的 `check` 与 `e2e`；不能直接推送、强制推送或删除。
- 没有任何人可以绕过，包括代理：代理用的是维护者自己的 GitHub 身份，给维护者留的绕过权限代理也能用。
  紧急情况下由维护者在仓库设置里临时停用规则集 `main`，处理完立即恢复。什么算紧急、何时恢复靠维护者判断：规则集停用期间什么都不拦，也没有检查提醒恢复。
- 不要求 PR 基于最新的 `main`：合入后 `main` 上的 CI 仍会运行，发版前要求它通过。
- 目标是 `main` 的 PR，只在维护者明确说了可以合之后才合入（由维护者自己合，或者他明确让代理合）。没有得到明确的话，
  让 PR 保持打开，在报告里说明它在等维护者。
- 「维护者说了」靠判断：它在对话里，规则集不要求审批。

## `dev`（强制）

集成分支，承载路线图（带 `roadmap` 标签的 issue）的工作：一批相互依赖的改动先在这里合到一起，由维护者决定什么时候进 `main`。

- 规则与 `main` 相同（规则集 `dev`）：只能经 PR 以 squash 方式合入，必须通过 `check` 与 `e2e`，没有人可以绕过。
- 路线图的 PR 都以 `dev` 为目标：`gh pr create --base dev`，从 `origin/dev` 开分支。分支命名不变。
- 路线图的 PR 合入 `dev` 之前，要有审查者对着任务的验收标准审查通过。审查由负责协调的会话或维护者安排，实现者自己安排的不算：
  审查者不能是实现者本人，也不能是实现者为这个 PR 起的子代理或别的会话。负责协调的会话是把任务分派给实现者的会话
  （团队负责人）；自己写这个 PR 的会话不是。
  - 有负责协调的会话时：由它安排审查者（团队里的另一位成员，或它自己起的子代理，最好是不同的模型），审查结论发给它；
    检查通过、审查也通过后由它合入，不用等维护者。
  - 没有负责协调的会话时（单独工作的代理）：不自己安排审查，不自己合。让 PR 保持打开，在报告里向维护者说明它在等审查；
    维护者安排的审查，结论写成 PR 的评论。
- **`dev` 合入 `main` 只在维护者明确说了之后进行**，代理不开这个 PR，也不把路线图的分支指向 `main`。
  这期间 `main` 上只做维护者要求的修复，修完把同样的改动作为新的改动用一个 PR 带进 `dev`：两个分支都只允许 squash、要求线性历史，
  不能用合并提交把 `main` 合进 `dev`，squash 也不会让 `main` 上的提交成为 `dev` 的祖先。
- 合入 `dev` 不会自动关闭 issue：GitHub 的 `Closes #N` 只在合入默认分支时生效。PR 合入 `dev` 后手动关闭对应的 issue，
  评论里写明「已合入 `dev`（#PR 编号），随 `dev` 进 `main`」，并加上标签 `merged-to-dev`（含义和何时摘掉见 [triage-labels.md](./triage-labels.md)）。
- 这一节里哪些 PR 进 `dev`、谁审查、谁合入、何时进 `main`、合入后关 issue，都靠判断：要读 issue 和人的意图，
  代理和维护者又用同一个 GitHub 身份，规则集分不出是谁审查、谁让合的。规则集管的只有合入的方式和要通过的检查。

## 分支命名

| 前缀 | 用途 |
|---|---|
| `spec/<issue>-<描述>` | 大功能的规格与实现 |
| `impl/<描述>` | 大功能拆出的实现分支 |
| `design/<描述>` | 设计文档、原型、ADR |
| `fix/<issue>-<描述>` | 修复缺陷 |
| `chore/<描述>` | 工具链、CI、开发环境、文档 |
| `release/X.Y.Z` | 只改版本号，为发版做准备（测试版也用它，如 `release/X.Y.Z+beta.N`，见「测试版发布」） |

Cindy worktree 自动生成的 `cindy/<名字>` 分支，推送前改成上面的前缀：`git push -u origin HEAD:<前缀>/<描述>`。

推送前的钩子（`.githooks/pre-push`）检查推送的目标分支名：不是上面表里的前缀（也不是 `main`、`dev`）就拒绝，报错里列出允许的前缀。钩子读这张表的第一列，所以表是唯一的定义：增删前缀改这张表，第一列写成单个 `` `前缀/…` ``（前缀是小写字母、数字和连字符，多余的空白不碍事；不要在一格里写两个前缀、不要给前缀加粗）。钩子读不懂的行会明确报出那一行并拒绝推送，不会悄悄丢掉；`scripts/tests/test_pre_push.py` 逐行核对钩子读到的前缀和表里写的一致。`--no-verify` 能跳过；要硬拦，得在规则集里加分支名规则。

## CI 什么时候运行

- PR（草稿也算）的每次推送、`main` 和 `dev` 上的每个提交。其他分支上只推送、没有 PR 时不运行：要在合并前验证就开一个草稿 PR，
  或手动触发（`gh workflow run ci.yml --ref <分支>`）。
- PR 有新的推送时，上一次推送还没跑完的 CI 被取消；`main` 上每个提交的 CI 都跑完，连着合入几个 PR 也不会互相取消。
  `dev` 上连着合入几个 PR 时只保证最新的提交跑完：它不发版，验的是合在一起之后还通过。
- `e2e` 在 PR 上先完整跑一遍，再把这个 PR 新增或改动的 `apps/web/e2e/**/*.spec.ts`（含 `visual-*.spec.ts`）重复运行 2–5 次
  （用例多时次数少，`scripts/e2e-changed.sh`），没有改动的 spec 时跳过；`main` 和 `dev` 上的 push 不跑重复这一步。
  这一步失败说明用例不稳定，处理见 CODING_STANDARDS「测试」。
- 推送前的钩子（`.githooks/pre-push`）检查分支名（见「分支命名」），再跑版本号、生成代码、lint、类型检查；测试由 CI 负责，推送前想自己跑用 `pnpm test`。
- `check` 是汇总：`rust`、`py`、`ts`、`package` 四个 job 全部成功它才通过。`e2e` 也是汇总：端到端测试分 4 片并行
  （`e2e (1/4)` 到 `e2e (4/4)`），全部成功它才通过。规则集只认 `check` 与 `e2e` 这两个名字。
- CI 失败时先用 `pnpm ci:failures <运行 ID>` 看失败的测试和断言差异，不用下载完整日志。这是排查的做法，不是规则，没有检查。

## PR

- 新增 ADR 的 PR，合入前先把最新的目标分支合进自己的分支：`pnpm lint:docs` 会拿它和目标分支比，能发现编号这期间被占用；两个 PR 同时开着、各自拿了同一个编号时，检查单靠自己拦不住，后合入的那个要在先合入之后再合一次目标分支。
  CI 里目标分支取自 PR；本地默认和 `origin/main` 比，目标是 `dev` 的分支用 `ADR_BASE_REF=origin/dev pnpm lint:docs`。
- `.github/pull_request_template.md` 是新 PR 描述的默认内容，只列 CI 查不出来的三条提醒（修偶发失败写明加压复现、关键路径贴性能结论、新增 ADR 先合目标分支），别的规则不放进去。靠判断：模板里放什么要看那条规则 CI 能不能查，改模板的 PR 由审查看。
- 标题用祈使句：squash 合入后它就是 `main` 上的提交标题（GitHub 自动追加 ` (#编号)`），各提交的信息成为正文。
- 加上分类标签，Release 说明按它分组（`.github/release.yml`）：`enhancement` 新功能、`bug` 修复、`documentation` 文档；其余归入「其他」。
  标题和标签靠判断：中文的祈使语气机器判断不了，分哪一类要读懂改动。
- 改了 API 客户端生成的类型（`packages/client/src/generated/`）的 PR，标明兼容性：不兼容的另加标签 `breaking-change`，并在描述里写明变了什么、自建页面要怎么改；兼容的加 `client-compatible`。Release 说明把带 `breaking-change` 的 PR 放在最前面的「API 客户端的不兼容变化」里：1.0 之前不保证跨版本兼容（ADR 0022），用户要在升级前知道要改什么。
  CI 的「PR 信息」（`.github/workflows/pr-checks.yml`，`scripts/pr_checks.py`）在这种 PR 两个标签都没带、或者都带了时失败；加上或去掉标签会重新检查。fork 来的 PR 作者打不了标签，由维护者打。
  - 不兼容的变化：删除或改名领域、方法、字段、事件；请求里新增必填的字段，或者可选的字段变成必填；字段的类型变了，或者响应里的枚举多了值（页面里穷举它的代码要跟着改）；响应里去掉字段，或者字段从总有值变成可能为空。只新增方法、可选的请求字段或响应字段不算。
  - 生成的类型提交在仓库里，看 PR 的 diff 里 `packages/client/src/generated/` 的变化来判断。
- 用 `gh pr merge <编号> --auto --squash` 合入：先满足目标分支那一节（「`main`（强制）」或「`dev`（强制）」）的合入条件，再开自动合并；CI 通过后自动合入并删除分支，不用守着 CI。
  只能 squash、要等 `check` 与 `e2e` 由规则集强制；用不用 `--auto`、开之前满没满足合入条件靠判断（同「`dev`（强制）」最后一条）。
  CI 已经跑完、PR 处于 clean 状态时 `--auto` 报 `Pull request is in clean status`（自动合已经没有可等的东西），这时直接 `gh pr merge <编号> --squash --delete-branch` 合入。

### 关键路径的改动要贴 `pnpm perf` 结果

性能测试不进 CI（docs/ARCHITECTURE.md §7.6），所以改动关键路径（清单见下）的 PR，由作者在本地运行 `pnpm perf`（约 10 分钟），
把报告的结论、总览和「与发版基线相比变化超过 20% 的数值」贴进 PR 描述。报告在本机结果目录
（默认 `~/.local/share/sfly/perf/<时间>/report.md`，命令结束时打印路径），每份报告同时与两份基准对比：
本机上一次（任何 worktree 里跑的都算），以及仓库里 `docs/perf/` 下最近一个版本的发版报告（发版基线）。

关键路径的清单（名称、范围、文件）在 `docs/agents/perf-critical-paths.json`：PR 改了清单里的文件时，CI 的「PR 信息」给出提醒（只警告，不失败：只改注释也会命中）。关键路径的范围变了（拆分、挪文件）时改这份清单，`scripts/tests/test_pr_checks.py` 检查清单里的文件都还在。「PR 信息」用的检查脚本和清单取目标分支上的版本，PR 里对它们的修改合入之后才生效，所以 PR 关不掉对自己的检查。

- 与发版基线的变化包含上次发版以来所有已合入的改动。要分清哪些来自这个 PR，在改动前（例如 `main` 上）先跑一次，
  再看改动后与本机上一次的对比。
- 发版基线是在发版那台机器上跑的：换了机器时报告里写明「不是同一台机器跑的，不对比」，这时按上一条在改动前后各跑一次，
  贴与本机上一次的对比，并说明发版基线为什么没有对比。
- 硬性断言不满足（结论「不通过」）说明有 bug，修好再合入；变差超过 20% 的数值在描述里说明原因。
  机器负载会让吞吐、延迟、CPU 波动，这类数值只有明显变差、复跑仍然如此时才需要处理。
- 只改了其中一段时可以先用 `pnpm perf --only <项>` 排查（`pnpm perf --list` 列出各项），贴进 PR 的是完整一次的报告。
- 长时负载测试 `pnpm perf:soak`（默认 1 小时，`--duration` 指定）只在维护者要求时运行，同样贴报告。要不要跑由维护者定，没有检查。

这一节除了「PR 信息」的提醒都靠作者和审查：性能测试不进 CI，PR 里贴没贴、贴的是不是完整一次、变差的原因说没说清，CI 查不到；提醒只警告不失败，因为只改注释也会命中。

### 专项测量

为做决定而做的测量（比较两种实现、找瓶颈、验证一个假设），不属于 `pnpm perf` 的固定项目，按下面的规则留存，
让以后的人找得到、看得懂、能复现：

- 完整报告贴在对应 issue 或 PR 的评论里：数值、测量方法、机器（CPU、内存、系统）、提交号、样本量（轮数、每轮次数、时长）。
- 调研文档（`docs/research/`）只写结论与关键数值，链接到那条评论。
- 以后还要用的测量脚本整理成 `pnpm perf` 的一项（`apps/server/perf/items/`，docs/ARCHITECTURE.md §7.6）；一次性的脚本不进仓库，
  但报告里写清楚怎么测的（命令、参数、负载），别人照着能重做。
- 测量的中间文件和结果不放 `/tmp`（小、重启即清，还会挤满）：放在本机的固定目录，例如 `pnpm perf` 的本机结果目录
  `~/.local/share/sfly/perf/` 旁边自建子目录；也不要只留在会被清理的 worktree 里。
- 这一节靠判断：测量是一次性的，产物在本机和评论里，不经过仓库。

## 发版

1. 从 `main` 新建 `release/X.Y.Z`，运行 `pnpm release:version set X.Y.Z`，提交并开 PR。
   同一个 PR 里把控制面最低支持的 Agent 版本（`apps/server/src/agents/min-agent-version.ts` 的 `MIN_AGENT_VERSION`）改成上一个 Release，
   并删掉只为更旧的 Agent 留的兼容分支（docs/ARCHITECTURE.md §5.5「最低支持的 Agent 版本」）；发版的 tag 检查会核对版本号。
   兼容分支删没删干净靠审查：哪段代码只为更旧的 Agent 留着要读代码。
2. 在这个分支上、提交好之后运行 `pnpm perf --release`（必跑，约 10 分钟：release 构建的 Agent、打包后的控制面与本机
   PostgreSQL，docs/ARCHITECTURE.md §7.6）。它与 `pnpm perf` 相同，只是通过后再把报告存进 `docs/perf/X.Y.Z/report.{json,md}`；
   有未提交的改动、被中断或结论不通过（硬性断言不满足或某项出错）时不存，命令以退出码 1 结束并说明原因。
   不通过时不发版，先修复后重跑。把 `docs/perf/X.Y.Z/` 提交进发版 PR；描述里只贴结论和变化（与发版基线——上一个版本的
   报告——相比变化超过 20% 的数值，变差的说明原因或确认是机器波动），不贴整份报告。确认后合入。
   维护者要求跑长时负载测试时，用 `pnpm perf:soak --release`，存为同一目录下的 `soak.{json,md}`。
3. 等 `main` 上这个提交的 CI 通过，在它上面打 tag 并推送：`git tag vX.Y.Z <提交> && git push origin vX.Y.Z`。
4. `.github/workflows/release.yml` 接手：校验版本号（各处与 tag 一致，`docs/perf/X.Y.Z/report.json` 已提交且版本号一致——没跑性能测试就发不出；最低支持的 Agent 版本是上一个 Release）、确认提交在 `main` 上且 CI 已通过，构建并发布（产物见 README「发布」）。
   Release 说明里的变更列表从上一个平台版本起算（见下文「变更列表的起点」）。

- 版本号：0.x 阶段新功能升次版本号，修复升补丁版本号；正式版只支持 `X.Y.Z`，测试版见下一节（ADR 0010）。格式由 `scripts/release/version.sh` 检查；升哪一位靠判断：要看这一版有没有新功能。
- 只发布 `main` 上的提交，不维护旧版本的修复分支：有问题就修复后发新的补丁版本。前半句由 `release.yml` 检查（提交要在 `main` 上，见第 4 步）；不开修复分支是约定，靠判断，GitHub 上没有拦的规则。测试版发布的是 `dev` 上的提交，见下一节。
- `v*` tag 推送后不能更新或删除（强制），Release 发布后附件与 tag 都不能修改（Immutable releases）。发错版本时，发一个新的补丁版本。

## 测试版发布

需要把 `dev` 上还没进 `main` 的改动提前交给使用者试用时，直接对已通过 CI 的 `dev` 提交通过 `workflow_dispatch` 触发 `.github/workflows/release-beta.yml` 一键发布测试版（发什么版本、什么时候发由维护者定）。旧的「开 `release/X.Y.Z+beta.N` 分支改版本号 → 提 PR 合入 `dev` → 等第二遍 CI → 手工推 tag」流程不再需要，避免在 `dev` 上留下无意义的版本号噪音提交和重复 CI 等待。

1. 确认目标提交已经在 `dev` 上、该提交在 `dev` 上的 `ci.yml` 已通过，且仓库里 `apps/server/src/agents/min-agent-version.ts` 的 `MIN_AGENT_VERSION` 仍是基础版本对应的上一个稳定 Release（现在是 `0.5.0`）。不需要 `pnpm perf --release`，`docs/perf/` 下也不要有测试版的报告。
2. 在 GitHub Actions 里手动运行 `.github/workflows/release-beta.yml`（或命令行运行 `gh workflow run release-beta.yml --ref dev -f version=X.Y.Z+beta.N`，可选 `-f ref=<dev 上的提交 SHA 或分支>`，默认 `dev`）：
   - **`prepare` 校验（只读，不打 tag）**：严格校验 `version` 为 `X.Y.Z+beta.N`、`refs/tags/vX.Y.Z+beta.N` 尚不存在、目标提交在 `dev` 上且 `dev` 的 `ci.yml` 已通过（`scripts/release/wait-ci.sh <提交> dev`）、`MIN_AGENT_VERSION` 与基础版本对应的上一个稳定 Release 一致（`scripts/release/version.sh check-beta`）。
   - **构建期版本注入与并行构建**：`agent`（x86_64 / aarch64 musl）与 `server-bundle`（依赖安装、前端/SDK/客户端构建与控制面预打包）在各自临时工作区执行 `scripts/release/version.sh set <版本>` 与 `scripts/release/version.sh check v<版本>` 后并行构建，不修改 `dev` 仓库文件；两者全部完成后在 `image` 阶段合并组装并推送/导出镜像。
   - **原子发布（构建失败不留废 tag）**：只有构建、镜像推送和离线导出全部成功后，`publish` 才生成 `SHA256SUMS` 与说明，并用 `gh release create --target <SHA> --prerelease --latest=false` 原子创建指向该提交的 `vX.Y.Z+beta.N` tag 并发布 Pre-release。构建失败不会在仓库里提前留下不可删除的 `v*` tag。
3. 产物与命名约定：
   - 版本号用 `+` 本地版本段（`X.Y.Z+beta.N`）：Cargo 原样保留，`uv build` 产出 `sfly-X.Y.Z+beta.N-py3-none-any.whl`，`npm pack` 产出 `sfly-client-X.Y.Z+beta.N.tgz`，控制面、Agent、SDK 之间仍按版本号精确字符串比较。不能用 `0.6.0-beta.1`（PEP 440 会规范成 `0.6.0b1`）。
   - Release 标 prerelease（`--prerelease --latest=false`）：测试版不占 Latest，也不进正式版的变更列表和跨版本自更新测试。
   - 变更列表的起点是上一个稳定版 `vX.Y.Z`（`scripts/release/previous-tag.sh` 按基础版本找，忽略测试版 tag）。
   - 镜像标签不能含 `+`：测试版镜像用 `X.Y.Z-beta.N`（`scripts/release/version.sh image-tag` 输出，`+` 换成 `-`），只有这一个标签，不打 `X.Y`、`latest` 浮动标签；离线镜像文件名 `sfly-server-X.Y.Z-beta.N-linux-{amd64,arm64}.tar.gz` 和 Release 说明里的 `docker pull` 命令用同一个映射。Agent、SDK、API 客户端的附件名和下载路径用版本号原样（含 `+`）。
   - Release 说明开头写明这是测试版、不要用于生产，并链接迁移指南（`docs/guide/migrate-<主版本>-<次版本>.md`，例如 `migrate-0-6.md`）。升级起点（「从 vX.Y.Z 升级」）和指南链接由工作流把 `scripts/release/previous-tag.sh` 算出的上一个稳定 tag 作为第三个参数传给 `scripts/release/notes.sh`，不写死版本号。
4. 测试版发布后同样不可修改：发错了就发下一个 `+beta.N`，或者修好之后发正式版。

- 正式版仍然从 `main` 走 `.github/workflows/release.yml` 发布，只支持 `X.Y.Z`，步骤见上一节。测试版包含 `dev` 上的全部改动；正式版以之后发布的 `vX.Y.Z` 为准。
- 测试版的控制面、Agent、SDK 也必须是同一个版本号（含 `+beta.N`）：控制面只给与自己版本相同的 Agent 派任务，SDK wheel 按版本号精确匹配。

## 发布 sfly-std

标准节点包 `sfly-std`（`std/`，ADR 0017）的版本号独立于平台，写在 `std/pyproject.toml` 的 `[project].version`，不受
`pnpm release:version` 管理。

1. 从 `main` 新建 `release/std-X.Y.Z`，改 `std/pyproject.toml` 的版本号（用到新版 SDK 的接口时同时调高
   `[tool.sfly] requires-sdk`，用到新的 Agent 能力时同时调高 `requires-agent`），`uv lock` 后提交并开 PR 合入。
   用没用到新接口靠判断：要读代码；`std/tests/test_package.py` 只检查声明了下限。
2. 等 `main` 上这个提交的 CI 通过，打 tag 并推送：`git tag std-vX.Y.Z <提交> && git push origin std-vX.Y.Z`。
3. `.github/workflows/std-release.yml` 接手：确认提交在 `main` 上且 CI 已通过，运行 `scripts/release/std.sh pack`
   （tag 与版本号一致、节点包元信息检查、构建 `.sflypkg`、`SHA256SUMS` 和含最低 Agent 版本的发布说明），上传到草稿 Release
   后发布。不标为 Latest，不推镜像，不自动登记到控制面（部署者以平台管理员的身份发布到公共项目，`POST /projects/public/packages`，步骤见开发文档「标准节点」页）。发布说明后面附上与上一个 `std-vX.Y.Z` 相比的变更列表，
   首次发布不附。

- 发布前在本地 dry-run：`bash scripts/release/std.sh pack std-vX.Y.Z`，产物在 `out/std/`，与 Release 附件相同，只是不上传。跑没跑 dry-run 不留痕迹，靠自觉；工作流里的 `std.sh pack` 会做同样的检查，dry-run 只是让问题早一点暴露。
- 与平台一样只支持 `X.Y.Z`，发布后不可修改；发错时发新的补丁版本。

## 变更列表的起点

平台（`vX.Y.Z`）与 sfly-std（`std-vX.Y.Z`）的 tag 在同一个仓库里，版本号各自独立。GitHub 自动生成变更列表时自己挑上一个
tag，可能跨系列选到另一边的，所以两个工作流都显式指定起点：上一个 Release——已发布（非草稿、非预发布）、同一前缀的
`X.Y.Z` 里按语义版本比当前小的最大者（`v0.0.10` 的起点是 `v0.0.9`，不会是 `std-v0.1.0`；测试版 `vX.Y.Z+beta.N` 按基础版本 `X.Y.Z` 找，结果仍是稳定版），没有时（首次发布）不附起点。
只看已发布的 Release 而不是所有 tag：tag 推送后不能删除，发版失败被放弃的 tag 不能当起点，否则那段改动不会出现在任何
已发布 Release 的说明里。与「跨版本自更新测试」的「上一个 Release」是同一个定义，选择逻辑都在 `scripts/release/previous-tag.sh`
（从标准输入读候选 tag）。

- 发版前在本地确认起点（sfly-std 传 `std-vX.Y.Z`），工作流的日志里也会打印「变更列表起点」。确认这一步靠自觉；选起点的逻辑由下面的测试守着：

  ```sh
  gh release list --exclude-drafts --exclude-pre-releases --limit 1000 --json tagName --jq '.[].tagName' |
    bash scripts/release/previous-tag.sh vX.Y.Z
  ```

- 测试在 `scripts/tests/test_previous_tag.py`（`pnpm test:py` 运行），喂候选 tag 列表验证选出的起点。

## 跨版本自更新测试

Agent 只跟随控制面的版本（ADR 0014）：升级控制面后，旧 Agent 要在新控制面上把手上的任务跑完，再自更新到新版本。
所以相邻两个版本之间的会话协议（Hello、心跳、日志、结果与 Ack、Welcome 里的更新字段）必须兼容，由 CI 保证：

- `pnpm fetch:previous-agent`（CI 的 Previous release agent 步骤）从 GitHub Release 下载「上一个 Release」——已发布的
  `vX.Y.Z` 里低于当前版本号的最高版本——的 Agent 和同版本的 SDK wheel，按 `SHA256SUMS` 校验。只用 Release 附件，不用 Actions Artifacts（ADR 0010）。
  发版前把版本号改成 X.Y.Z 之后，测试的就是「上一个发布版本的 Agent 能否升级到 X.Y.Z」。
- `pnpm test:bundle` 的 `bundle-self-update.test.ts`：旧 Agent 装在 `$SFLY_HOME/bin`，先连上以上一个版本号启动的控制面、
  接到一个闸门任务；任务运行中换成当前打包的控制面（同一个数据库和端口），验证 Agent 重连后下载新二进制、上报「等待任务结束」，
  任务结束、结果被 Ack 后替换自己并 execve（进程号不变），以当前版本握手并照常接新任务。
- 上一个 Release 的 Agent 还不支持自更新（二进制不认识 `--no-auto-update`）或没有更旧的 Release 时，测试标为跳过，
  原因写在输出里。第一个带自更新的版本没有可比较的旧版本，从它的下一个版本起生效。
- 本地验证全流程：`pnpm bundle:server && pnpm fetch:previous-agent --simulate && pnpm test:bundle`（用当前打包的 Agent
  加隐藏的版本覆盖参数扮演版本 0.0.0）。

失败时：先看卡在哪一步——旧 Agent 重连不上或报错、更新状态没有到「等待任务结束」、任务没有成功（例如被当成 `agent_lost`）、
替换后没有以当前版本握手。这说明当前控制面与已经部署出去的上一个版本的 Agent 不兼容，升级后那些 Agent 会掉线或丢任务：
修改当前代码，让它继续理解旧 Agent 的消息（proto 只做向后兼容的新增，新增的语义在旧 Agent 不发送时保持原样）。不要跳过或放宽
这项测试来发版，也不能靠修改已发布的 Release 修复（Release 不可变）。确实需要不兼容的改动时，先与维护者确认，并在 Release 说明里
写明老 Agent 要手动升级。改测试算不算放宽要读懂改动，靠审查；确认和 Release 说明也靠判断，CI 只查兼容性测试本身过不过。`fetch:previous-agent` 本身失败（下载或校验不过）时查 `gh` 的登录、网络和那个 Release 的附件。
