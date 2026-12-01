# sfly

面向内网测试的自动化任务编排平台：在画布上把用户用 Python SDK 开发的节点编排成链，派发到指定的 Agent 上执行。

## 文档

- [GLOSSARY.md](./GLOSSARY.md)：统一术语
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)：架构设计
- [docs/SEMANTICS.md](./docs/SEMANTICS.md)：场景执行语义规范
- [docs/DESIGN-SYSTEM.md](./docs/DESIGN-SYSTEM.md)：前端设计体系（token、组件、状态样式、快捷键、HTTP 契约用法）
- [docs/adr/](./docs/adr/)：架构决策记录
- [PRODUCT.md](./PRODUCT.md)：产品定位（用户、目的、原则）
- [DESIGN.md](./DESIGN.md)：界面的视觉设计系统（配色、字体、布局）
- [CODING_STANDARDS.md](./CODING_STANDARDS.md)：代码审查对照的规范（测试、数据库、文档）

## 开发

工具链：Node（当前 LTS，主版本只写在 `.node-version`，镜像和打包都读取它）、pnpm 10、Rust（版本只写在 `rust-toolchain.toml`，rustup 自动用它）、protoc、uv（CI 和 `pnpm linux` 用 `.tool-versions` 里的版本）；测试需要 PostgreSQL（`DATABASE_URL`，默认 `postgres://sfly:sfly@127.0.0.1:5432/sfly`，需要建库权限）。

| 命令 | 作用 |
|---|---|
| `pnpm bootstrap` | 安装 JS/TS、Rust、Python 依赖，并启用 `.githooks/`：推送分支前检查分支名前缀、Node 版本和依赖与锁文件是否一致，再运行版本号检查、gen:check、lint、typecheck（跳过用 `git push --no-verify`）；测试在 CI 里跑 |
| `pnpm gen` | 从 `proto/` 生成 TS 代码，从 `packages/schema` 导出 JSON Schema、路由清单和 API 客户端的类型（`pnpm gen:check` 检查这些生成物没有过期） |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` | 三种语言的 lint、类型检查、测试；lint 还检查 GitHub Actions 工作流（`pnpm lint:actions`，actionlint，需要 docker 或本机的 actionlint）、仓库里的 shell 脚本（`pnpm lint:shell`：shellcheck，用同一个镜像，没有 docker 时用本机的 shellcheck；另查变量后面紧跟汉字的写法）、没人用的文件和依赖（`pnpm lint:knip`：knip，配置和放行写法在 `knip.jsonc`），以及手工抄在几处的版本号是否一致（`pnpm lint:versions`：Node 主版本、CI 的 Playwright 镜像标签与 `@playwright/test`、Python 版本、PostgreSQL 镜像，不一致时报出是哪两处）。Agent 只能在 Linux 上编译，在 macOS 上 `lint:rust` 只检查 Agent 的库和可执行文件，测试代码由 CI 或 `pnpm linux` 检查；控制面里依赖真实 Agent 的测试文件在 macOS 上自动跳过（跑完时有提示），用 `pnpm linux pnpm --filter @sfly/server test` 运行 |
| `pnpm linux <命令>` | 在与 CI 相同工具链的 Linux 容器里运行命令（需要 docker），例如 `pnpm linux pnpm test:rust`。在 macOS 上跑 Agent 的测试和只有 Linux 能跑的检查用它；同步、依赖、PostgreSQL 与镜像源的说明见 `scripts/linux/run.sh`。卷 `sfly-linux` 里每个工作区一份副本（0.7 GB 起，编译之后几个 GB）：工作区删掉之后留下的副本每次运行前自动清（也可以 `pnpm linux --prune [--dry-run]` 手动清，`--clean` 只清当前工作区自己的）；一个工作区的编译结果超过 4 GB（`SFLY_LINUX_TARGET_LIMIT_MB`）时先删增量编译的缓存、还超就整个删，uv 缓存超过 1 GB（`SFLY_LINUX_UV_CACHE_LIMIT_MB`）时让 uv 清掉不再被引用的部分。`pnpm linux` 里 cargo 的调试信息只留行号表（`CARGO_PROFILE_DEV_DEBUG`、`CARGO_PROFILE_TEST_DEBUG` 默认 `line-tables-only`，`scripts/linux/cargo-env.sh`）：从头构建的编译结果小一半多、快几倍，panic 的回溯里文件和行号还在，只是调试器看不到变量的类型信息；CI 和直接跑 cargo 不受影响，宿主上设了这两个变量就用设的（要完整的调试信息设成 `true`）。**升级后第一次 `pnpm linux` 会把这个工作区已有的 `target` 整个重编一次**（调试信息是编译指纹的一部分），几分钟。同步只写内容变了的文件，写过的文件修改时间是现在、没变的不动（`scripts/linux/sync-copy.sh`）：cargo 按修改时间判断要不要重编，所以在容器里改过源码再还原、或宿主上换了一份修改时间更早的内容，下一次运行都会重编，不再沿用改过的二进制 |
| `pnpm heavy [--pg] <命令>` | 重型命令（完整测试、`pnpm test:e2e*`、`pnpm linux` 整套、`pnpm perf`）在本机同一把 flock 锁上排队、前台运行，并把 `TMPDIR`、`CARGO_TARGET_DIR` 指向按工作区区分的短目录（Unix socket 路径不能超过 108 字节）。多个工作区同时跑时用它。`--pg` 为这次运行单独起一个 PostgreSQL 容器并设置 `DATABASE_URL`，结束时删掉，避免共用的库超过连接上限；`pnpm heavy --clean` 删掉短目录和这个工作区没人在用的 PostgreSQL 容器（还有 heavy 在跑时保留短目录和它的容器）。同名、位置不同的两个检出会共用短目录和容器标签，目录名要不同。macOS 的 flock 用 `brew install flock` 安装，CI 上不加锁；锁文件和目录用 `SFLY_HEAVY_LOCK`、`SFLY_HEAVY_TMP_ROOT` 改，见 `scripts/heavy.sh`。`--pg` 的容器连它的匿名数据卷一起删（`docker rm -f -v`）；#525 修好之前的版本每跑一次留下一个没有容器引用的卷（50 到 80 MB），升级后清一次：先 `docker volume ls -qf dangling=true` 看一眼，再 `docker volume prune`（Docker 23 及以上只删匿名卷；更老的版本还会删没有容器在用的命名卷，例如 `pnpm linux` 的 `sfly-linux`，那时改用 `docker volume ls -qf dangling=true \| grep -E '^[0-9a-f]{64}$' \| xargs docker volume rm`）。没有容器引用的匿名卷里也包括本机别的项目留下的，不需要的再删 |
| `pnpm proto:breaking` | buf breaking 检查 |
| `pnpm check` | CI 执行的全部检查（GitHub Actions：push 到 `main` 和 `dev`、PR（含草稿），以及手动触发；CI 里按语言拆成并行的 job） |
| `pnpm test:e2e` | 构建 API 客户端和前端并运行 Playwright 端到端测试（`apps/web/e2e`；视觉回归只在设了 `SFLY_VISUAL=1` 时跑（`pnpm test:e2e:docker` 和 CI 的 e2e job 设了它），直接在本机运行时跳过；首次需 `pnpm --filter @sfly/web exec playwright install chromium`） |
| `pnpm test:e2e:docker` | 在 Playwright 官方镜像中运行（与 CI 相同，视觉基线以它为准；加 `--update-snapshots` 更新基线） |
| `pnpm test:e2e:stress <spec:行号>` | 复现 e2e 偶发失败：限制在 2 个 CPU 上重复运行（默认 40 次），修复后用同一命令确认失败降到 0；Linux 用 `taskset`，macOS 在 Playwright 镜像里用 `docker --cpus=2`。CI 上失败的用例用 `pnpm ci:failures` 查 |
| `pnpm test:e2e:changed [基准 [Playwright 参数…]]` | 把相比基准（默认是 `origin/dev`、`origin/main` 里离当前提交更近的那个）新增或改动的 e2e spec 重复运行 2–5 次，基准后面的参数交给 Playwright（CI 分片时传 `--shard=i/4`）；CI 在 PR 上自动运行。`bash scripts/e2e-changed.sh --list` 只列出选中的 spec |
| `pnpm test:stress [-n 次数] <命令>` | 复现其他测试的偶发失败：限制在 2 个 CPU 上把同一条测试命令重复运行（默认 30 次），失败那几次的输出留在临时目录。例如 `pnpm test:stress cargo test --locked -p sfly-agent --test retention` |
| `pnpm ci:failures <运行 ID>` | 只看 CI 一次运行里失败的测试（vitest、Playwright、pytest、cargo test 的失败块和断言差异），不用翻完整日志。运行 ID 在 `gh pr checks <PR>` 给出的链接里（`.../actions/runs/<运行 ID>/job/...`） |
| `pnpm --filter @sfly/server dev` / `pnpm --filter @sfly/web dev` | 启动控制面 / 前端开发服务器（端口 3000，`/api` 代理到控制面） |
| `pnpm bundle:server` | 构建前端、SDK wheel 和 API 客户端安装包，把控制面打成单文件，连同用户文档（`docs/guide`）和 `out/agent/` 里两个架构的 Agent 组装到 `out/server/`（镜像的构建上下文，ADR 0010、0011；先 `pnpm pack:agents`） |
| `pnpm test:bundle` / `pnpm test:image` | 用打包后的控制面的 install.sh 安装 Agent 并跑通一条链，上一个 Release 的 Agent 在它上面跑完任务后自更新 / 构建镜像并检查健康检查、页面、API 和两个架构的 Agent（都需要先 `pnpm bundle:server`；后者需要 docker 和 psql） |
| `pnpm fetch:previous-agent [--simulate [版本]]` | 从 GitHub Release 下载上一个发布版本的 Agent 到 `out/previous-agent/`，给 `test:bundle` 的跨版本自更新测试用（需要 `gh` 已登录）；`--simulate` 用当前打包的 Agent 扮演上一版本，本地验证自更新的全流程（见 `docs/agents/branching-and-release.md`） |
| `pnpm fetch:legacy-agent` | 下载 v0.5.0 的 Agent 和 SDK 到 `out/legacy-agent/`，给 `test:bundle` 的过渡窗口测试用（`bundle-legacy-agent-drain.test.ts`：0.5.0 的 Agent 在升级后的控制面上排空任务时装包、传产物、下载产物；需要 `gh` 已登录，下载的是 Linux 二进制，这项测试只在 Linux 上跑） |
| `pnpm pack:agent <target>` / `pnpm pack:agents` | 构建并打包 musl 静态链接的 Agent（`x86_64-unknown-linux-musl` / `aarch64-unknown-linux-musl`；在别的架构上用 rust-lld 交叉编译，不运行产物）到 `out/agent/`；后者打包两个架构 |
| `pnpm perf [--only <项>]` / `pnpm perf:soak [--duration 1h]` | 本地性能测试（不进 CI，docs/ARCHITECTURE.md §7.6）：构建 release Agent 与打包后的控制面，用本机 PostgreSQL 跑负载测试与基准测试（约 10 分钟），报告写到仓库之外的本机结果目录（默认 `~/.local/share/sfly/perf/<时间>/report.md`），并与本机上一次、仓库里最近一个版本的发版报告（`docs/perf/<版本>/`）对比。`pnpm perf:soak` 是长时负载测试（默认 1 小时，报告在结果目录的 `soak/` 下，中途 Ctrl-C 也会写报告）。加 `--release` 时通过后把报告存进 `docs/perf/<当前版本>/`。发版前与改动关键路径的 PR 必跑，见 `docs/agents/branching-and-release.md` |
| `pnpm release:version show \| check \| set X.Y.Z` | 查看 / 校验 / 修改版本号（Agent、SDK、API 客户端、控制面、助手服务共用一个版本号） |

## 发布

推送 `vX.Y.Z` tag 后由 GitHub Actions（`.github/workflows/release.yml`，ADR 0010）发布：

1. 在 `release/X.Y.Z` 分支上运行 `pnpm release:version set X.Y.Z`，开 PR；在这个分支上运行 `pnpm perf --release`，把存进 `docs/perf/X.Y.Z/` 的报告提交进 PR，描述里贴结论与变化（不通过不发版）。合入 `main`，等 `main` 上的 CI 通过。
2. `git tag vX.Y.Z <main 上的提交> && git push origin vX.Y.Z`。
3. 工作流检查 tag 与版本号一致、`docs/perf/X.Y.Z/report.json` 已提交（没跑性能测试就发不出）、提交在 `main` 上且 CI 已通过，然后构建并发布：
   - 镜像 `ghcr.io/x7yue/sfly-server:X.Y.Z`（另有 `X.Y`、`latest` 标签，linux/amd64 与 linux/arm64）；助手镜像 `ghcr.io/x7yue/sfly-assistant:X.Y.Z` 和工作台镜像 `ghcr.io/x7yue/sfly-workbench:X.Y.Z`（可选，compose 的 `assistant` profile 用，标签和架构同上）
   - Release 附件：Agent `sfly-agent-X.Y.Z-{x86_64,aarch64}-unknown-linux-musl.tar.gz`、离线镜像 `sfly-server-X.Y.Z-linux-{amd64,arm64}.tar.gz`、`sfly-assistant-X.Y.Z-linux-{amd64,arm64}.tar.gz`、`sfly-workbench-X.Y.Z-linux-{amd64,arm64}.tar.gz`、SDK `sfly-X.Y.Z-py3-none-any.whl`、`SHA256SUMS`

助手镜像由 `pnpm bundle:assistant` 的产物构建（`apps/assistant/Dockerfile`，只复制文件，没有 RUN），工作台镜像由 `deploy/workbench/` 构建（要 apt 装工具，arm64 部分在工作流里用 QEMU 构建）。工作台镜像里没有 Agent：Agent、uv、sfly 命令行来自控制面，所以它的内容不随版本变，只是每个版本都打同版本的标签，部署的人用同一个 `SFLY_VERSION`。三个镜像在 CI 的 `package` 里各有一条冒烟检查：`pnpm test:image`（控制面）、`pnpm test:image:assistant`（助手：`/health` 返回版本）、`pnpm test:image:workbench`（工作台连上控制面、装好 Agent、在线），再加 `pnpm test:compose`（用 `deploy/docker-compose.yml` 本身起 `--profile assistant`：三个服务都在、工作台在线、假的模型端点做完一个会话、删掉工作台容器再建不重装）。要在不通外网的网络里验证整套（照评测集的 `./aeval.sh up --offline --isolated`，镜像站只用缓存），手动运行 `pnpm heavy pnpm test:offline-stack`（第一次加 `--record` 联网录一遍缓存）；它会在本机占用几分钟的 CPU 和内存，不进 CI。

只支持 `X.Y.Z`，不支持预发布版本（见 ADR 0010）。不使用 Actions Artifacts；失败时直接重新运行工作流，草稿 Release 会被复用。
CI 用上一个 Release 的 Agent 验证它能在当前控制面上跑完任务并自更新，含义与失败时的处理见 `docs/agents/branching-and-release.md`「跨版本自更新测试」。

标准节点包 `sfly-std`（`std/`，ADR 0017）版本号独立，推送 `std-vX.Y.Z` tag 后由 `.github/workflows/std-release.yml` 发布：
Release 附件 `sfly-std-X.Y.Z.sflypkg` 与 `SHA256SUMS`，部署者下载后以平台管理员的身份发布到控制面的公共项目（开发文档「标准节点」页）。步骤见 `docs/agents/branching-and-release.md`「发布 sfly-std」。

## 部署与运维

控制面以 Docker 镜像部署（`deploy/docker-compose.yml`，数据库用已有的 PostgreSQL）。部署步骤、钥匙文件 `secrets.key` 和两个管理命令、环境变量的取值和启动检查、反向代理、登录与反向代理、不用 Docker 运行、升级：见用户文档「部署控制面」（[docs/guide/deploy.md](./docs/guide/deploy.md)）。

助手和工作台（可选，compose 的 `assistant` profile）：开助手的步骤、登记工作台、工作台容器、第二个项目的工作台、离线部署、助手容器的内存、助手的模型，见用户文档「部署助手和工作台」（[docs/guide/deploy-assistant.md](./docs/guide/deploy-assistant.md)）。

- 镜像（ADR 0012）：控制面统一配置 PyPI 镜像 `SFLY_PYPI_MIRROR` 和 GitHub Release 镜像 `SFLY_GITHUB_RELEASE_MIRROR`，在握手时下发给所有 Agent：Agent 从 GitHub Release 镜像安装 uv、下载 Python，从 PyPI 镜像安装节点包依赖。两项都没有默认值，不配置时 Agent 用 uv 的官方来源。内网用中科大镜像时：

  ```sh
  SFLY_PYPI_MIRROR=https://mirrors.ustc.edu.cn/pypi/simple
  SFLY_GITHUB_RELEASE_MIRROR=https://mirrors.ustc.edu.cn/github-release
  ```

  单台机器可以在本机覆盖（Agent 的 `--index-url`、`--github-release-mirror`、`--python-install-mirror`，即 `agent.env` 的 `SFLY_INDEX_URL`、`SFLY_GITHUB_RELEASE_MIRROR`、`SFLY_PYTHON_INSTALL_MIRROR`），install.sh 和 `sfly init` 读取同样的配置，见用户文档「安装 Agent」的「单台机器覆盖镜像」。

  install.sh 和 Agent 用 curl、wget 下载时带 User-Agent `sfly-agent/<版本>`（镜像站会封禁它们的部分默认 User-Agent，[ustclug/discussions#479](https://github.com/ustclug/discussions/issues/479)），本机可以用 `SFLY_USER_AGENT`（Agent 的 `--user-agent`）换成自己机构的标识，见用户文档「安装 Agent」的「下载用的 User-Agent」。

- 飞书通知（ADR 0020）：控制面直接访问飞书机器人的 Webhook 地址（不写死飞书域名），这是控制面第一次主动对外发 HTTP 请求，所以**控制面所在的机器要能直接访问飞书**（不支持代理；官方飞书是 `open.feishu.cn` 的 443 端口，私有部署的飞书按登记的地址）。Agent 不需要出网。
  - 飞书群里的机器人开启了 IP 白名单时，填**控制面**访问飞书的出口 IP，不是 Agent 的 IP。sfly 不支持签名校验，机器人只能用关键词或 IP 白名单。
  - 在「飞书机器人」页登记机器人后，点「发送测试消息」立即验证；失败时页面用中文写出原因和下一步。
  - 消息先存在数据库里，控制面重启后接着投递。发不出去时（网络错误、超时、飞书限流或服务不可用）退避重试，从入队算起 10 分钟还没送达就放弃；每个机器人每秒最多发 5 条、每分钟最多 100 条，积压超过 1000 条时丢弃最旧的。「飞书机器人」页显示每个机器人最近一次投递的时间和结果，以及积压的条数，据此发现某个群发不出去。
  - 运行通知卡片上的「查看运行」按钮用 `SFLY_PUBLIC_URL` 拼出链接（`<SFLY_PUBLIC_URL>/runs/<运行 ID>`），所以要让用户在群里点得开，就把 `SFLY_PUBLIC_URL` 配成浏览器能访问的控制面地址；没有配置时卡片不显示按钮。
  - Webhook 地址相当于一个凭据：数据库里明文保存，界面和日志里只露出开头和结尾。能新增、替换、删除机器人、让它往群里发测试消息的是项目里有编辑权限的人（ADR 0029）。
- 跨域（ADR 0022）：用户自建的页面托管在别的来源，浏览器调用控制面前先预检。控制面默认允许所有来源（不带凭据）；设置 `SFLY_CORS_ORIGINS`（逗号分隔的来源，例如 `https://dash.example.com,http://localhost:5173`）后只允许名单里的来源，名单外的页面被浏览器拦下。不带令牌的请求一律 401（#494），所以「允许所有来源」只让带着令牌的自建页面调得通（令牌在页面自己手里，别的网页拿不到；控制台的登录 Cookie 只认同源的请求）；想限定哪些页面能用就收窄成名单。控制台自己的页面同源，命令行和 Agent 不经浏览器，都不受影响。自建页面托管在公网、控制面在内网时 Chrome 另有限制（页面要是 HTTPS，用户要允许访问本地网络），见用户文档「用 API 客户端做自己的页面」。

Agent：从 Release 附件下载对应架构的 `sfly-agent-X.Y.Z-<arch>-unknown-linux-musl.tar.gz`，静态链接，不依赖 glibc 版本（已在 CentOS 7 上验证）。机器上不需要预装 uv 或 Python。启动参数见 `sfly-agent --help`（`--server`、`--name`、`--token`、`--slots`、`--venv`、`--uv`、`--index-url`、`--github-release-mirror`、`--python-install-mirror`、`--user-agent`、`--python` 等，均可用 `SFLY_*` 环境变量设置）。

- Agent 的文件都在 `SFLY_HOME`（默认 `~/.sfly`）下：共享 venv 默认 `$SFLY_HOME/venv`，任务工作目录默认 `$SFLY_HOME/work`，`sfly dev` 用的本地 socket 默认 `$SFLY_HOME/work/agent.sock`，从哪个目录启动都一样。
- 启动时读取 `$SFLY_HOME/agent.env`：每行一个 `KEY=VALUE`，键是参数对应的环境变量名（如 `SFLY_SERVER`、`SFLY_AGENT_NAME`、`SFLY_TOKEN`），`#` 开头的行是注释；命令行参数和环境变量优先于它。`sfly publish` 在没有 `--server` 和 `SFLY_SERVER` 时使用其中的 `SFLY_CONTROL_PLANE_URL`（控制面 HTTP 地址）。
- `--token`（`SFLY_TOKEN`，写在 `agent.env` 里）是 **Agent 凭据**（`sfly_agt_` 开头，管理员为这台 Agent 签发；过渡期里控制面还接受共享注册令牌）：放进 Hello，下载节点包归档和上传产物时带 `Authorization: Bearer`（只对控制面下发的地址带，重定向到别的主机时不带）。控制面派发任务时下发的**任务凭据**只放进执行器的环境变量 `SFLY_TASK_TOKEN`（不写日志和任务目录）。被控制面拒绝（凭据无效或被吊销、名字和凭据不一致、Agent 被停用……）时 Agent 不退出，按 30 秒起翻倍、5 分钟封顶的等待重试（每次取算出来的时长的一半到全部，不按同一个节奏一起重试），原因只在第一次和变了的时候打一行到标准错误，管理员改好之后自己连上，不需要重启；被拒绝期间手上的任务照常跑完，所以吊销、停用一台 Agent 不会停下它手上正在跑的任务，要停下那台机器上的工作得停掉 Agent 服务。凭据经环境变量 `SFLY_TOKEN` 交给 Agent 时，Agent 起的所有子进程（执行器、`exec.run` 的命令和它留下的后台进程、装依赖的进程、准备环境的进程……）的环境里都没有它：起进程只有一个出口（`agent/src/subprocess.rs`），有测试守着；例外只有启动 Agent 自己的新版本（多一层防护，不是隔离：节点和 Agent 同一个系统用户，读得到 `agent.env`）。
- 连上控制面、收到 Welcome（带控制面配置的镜像）之后准备运行环境：
  - uv：没有 `--uv` 时使用 `$SFLY_HOME/bin/uv`，不存在时用 GitHub Release 镜像上 `astral-sh/uv/LatestRelease/uv-installer.sh` 安装到 `$SFLY_HOME/bin`（不修改 PATH；安装脚本需要 curl 或 wget，下载时带 `--user-agent` 的 User-Agent）。指定了 `--uv` 时 Agent 不管理 uv。
  - 共享 venv 不存在时用 `uv venv --python 3.13` 创建，Python 从 GitHub Release 镜像的 `astral-sh/python-build-standalone/` 下载；之后不主动升级 Python。`--python` 可以指定别的版本或解释器。
  - 环境准备失败（没有可用的 uv、安装 uv 失败、创建 venv 失败）时 Agent 以退出码 78 退出，标准错误打印失败的命令、完整输出和镜像地址（标明来自控制面还是本机覆盖），请把它报告给平台管理员。
- 随后若 venv 里的 SDK 运行时版本与 Agent 自身版本不一致，Agent 从控制面下载同版本的 wheel，校验 sha256 后用 `uv pip install` 安装；版本一致时不重装。控制面没有对应版本的 wheel 时保留现状并在日志里告警。
- 节点包依赖从控制面下发的 PyPI 镜像安装；Agent 上的 `--index-url` 优先。本机的 `--github-release-mirror`、`--python-install-mirror` 同样优先于下发的 GitHub Release 镜像和由它推导的 Python 下载镜像。

## 约定

- 主分支：`main`，受保护，只能经 PR 以 squash 方式合入；`dev` 是路线图的集成分支，规则相同，路线图的 PR 以它为目标；分支命名、PR、`dev` 与发版规范见 [docs/agents/branching-and-release.md](./docs/agents/branching-and-release.md)
- 提交信息使用祈使句，简洁说明改动意图
