---
name: verify-sfly
description: 像用户一样驱动真实的 sfly 来证明改动有效。启动一套独立环境：独立 PostgreSQL 库、从源码运行并托管刚构建前端的控制面、一个真实 Rust Agent，再用 agent-browser 操作 Web 控制台（场景编排画布、运行抽屉、运行记录、Agent 管理、节点包管理），用 sfly CLI 发布节点包。改了前端、控制面、Agent 或 SDK，需要在真实应用里拿到证据而不是只跑测试时使用。只能在 Linux 上运行。
---

# 验证 sfly

sfly 的主界面是浏览器里的 Web 控制台，由控制面在同一个 HTTP 端口上托管：页面在 `/`，API 和 SSE 在 `/api/*`。节点包用 CLI `sfly publish` 发布，节点在真实 Agent 上执行，Agent 用 gRPC 连到控制面。

e2e 测试（`apps/web/e2e`）用的是假 Agent 和手动时钟。这套环境走全真路径：全部是真实进程，用真实时间，节点包也真实安装。

**只能在 Linux 上运行**：`up` 要编译并启动真实的 Agent（Agent 只能在 Linux 上编译），脚本还用了 macOS 上没有的 `setsid` 和 `ss`。在 macOS 上用仓库的 Linux 容器，启动、体检、清理必须在同一次 `pnpm linux` 里做完（容器在命令结束时退出）：

```sh
pnpm linux bash -c 'pnpm verify:app:up && pnpm verify:app:doctor; pnpm verify:app:down'
```

这条只用于确认「起得来」：容器随命令退出删除，`$RUN/evidence/` 里的日志、截图和 state 一起没了。要留下证据，在 Linux 机器上跑完整流程。

## 命令

| 命令 | 作用 |
|---|---|
| `pnpm verify:app:up [--no-build]` | 构建并启动一套独立环境，打印 `RUN=` |
| `pnpm verify:app:doctor [运行目录]` | 只读体检，退出码 0 表示可以驱动 |
| `pnpm verify:app:publish-stub [运行目录] [项目目录]` | 用 `sfly publish` 发布节点包（默认 `testdata/stub-package`），带命令行登录 |
| `pnpm verify:app:down [运行目录]` | 清理，保留证据 |

缺前置（PostgreSQL、`uv`、`psql` 等）时命令直接说明缺什么、怎么装；Linux 之外的机器会给出上面那条单次运行的写法。不要在没有说明的情况下猜环境为什么起不来。

## 启动

```sh
pnpm verify:app:up            # 先重新构建前端、SDK wheel 和 debug 版 Agent（增量构建，几秒到一分钟）
pnpm verify:app:up --no-build # 确定构建产物已是当前代码时才用
```

`up` 做这些事：
1. 在 `DATABASE_URL` 指向的服务器上建一个空库 `sfly_verify_<随机>`（默认 `postgres://sfly:sfly@127.0.0.1:5432/sfly`）。
2. 用 `pnpm --filter @sfly/server start` 从源码启动控制面，只监听 127.0.0.1，HTTP 和 gRPC 都用随机空闲端口，数据目录独立，启动时自动迁移。初始管理员 `verify_admin` 的密码每次随机生成。
3. 用管理员登录：Cookie 存到 `$COOKIES`，`sfly` 命令行的登录存到 `$CLI_HOME`，再给 `verify-agent` 签发 Agent 凭据。控制面对不带凭据的请求一律 401（系统接口除外）。
4. 启动 `$CARGO_TARGET_DIR/debug/sfly-agent`（默认 `target/debug`），名字 `verify-agent`，4 个槽位，独立 `SFLY_HOME`、venv、工作目录，从控制面下载同版本 SDK 运行时。

就绪标准：控制面日志打出监听地址、`/api/health` 返回 `"database":"ok"`、Agent 输出 `{"event":"welcome"}`。成功时最后一行打印 `RUN=<运行目录>`，`~/.local/state/sfly-verify/current` 指向它。运行目录的根默认是 `~/.local/state/sfly-verify`，用 `SFLY_VERIFY_ROOT` 改（up、doctor、down、publish-stub 都读它）。后续命令从这里读环境：

```sh
source ~/.local/state/sfly-verify/current/state.env   # HTTP_URL GRPC_URL DB AGENT_NAME BROWSER_SESSION RUN ADMIN_LOGIN ADMIN_PASSWORD COOKIES CLI_HOME …
```

可以同时开好几套，互不干扰。不要操作开发者自己的实例（8080 / 50051 / 3000 端口），也不要操作 `~/.sfly`。

种子数据：发布桩节点包 `sfly-stub@0.1.0`（`testdata/stub-package`，节点有回显 `echo`、失败 `fail`、等待 `sleep`、多路日志 `chatter`、产物 `artifacts` 等），走用户的发布路径：

```sh
pnpm verify:app:publish-stub                       # 输出写到 evidence/publish-stub-package.txt
pnpm verify:app:publish-stub "" testdata/short-package
```

## 体检

不确定环境是否可用时先跑，只读：`pnpm verify:app:doctor [运行目录]`。

它检查：两个进程组都还活着；HTTP 端口确实是这套环境的控制面在监听；健康检查通过；`verify-agent` 在线，且 Agent 版本和控制面版本都等于工作区 `apps/server/package.json` 的版本（不一致的 Agent 不会被派任务）。有一项失败就不要继续，先 `down` 再重新 `up`。

## 驱动

浏览器用 agent-browser，每套环境用自己的会话：

```sh
S="--session $BROWSER_SESSION"
agent-browser $S set viewport 1440 900
agent-browser $S open "$HTTP_URL/orchestrations"
agent-browser $S snapshot -i -c                        # 可交互元素和 @ref
agent-browser $S find role button click --name "新建场景"
agent-browser $S fill @e42 "验证回显"                   # @ref 来自最近一次 snapshot
agent-browser $S select @e70 "verify-agent"
agent-browser $S screenshot "$RUN/evidence/<序号>-<步骤>.png"
```

- 用 ARIA 角色和中文可访问名称定位，这些名称和 e2e 用例共用，比较稳定。每条用户路径的具体选择器见 `features/`。
- 首次打开会跳到登录页：`find label "登录名" fill "$ADMIN_LOGIN"`、`find label "密码" fill "$ADMIN_PASSWORD"`，再点 `button "登录"`。`open` 返回时表单可能还没渲染，先 `snapshot -i -c` 看到输入框再填。
- `find` 只支持 `click`、`fill`、`check`、`hover`、`text`。下拉框先 `snapshot` 取 `@ref`，再 `select @eN "<选项文字>"`。
- `@ref` 在页面变化后失效，要重新 `snapshot`。
- 有些状态只在抽屉或弹出层里，`snapshot -c` 的文字里不一定有。等运行结束时轮询 API，再截图作为界面证据：

```sh
curl -s -b "$COOKIES" "$HTTP_URL/api/projects/default/runs" | python3 -c 'import json,sys; print([(r["id"],r["status"]) for r in json.load(sys.stdin)["runs"]])'
curl -s -b "$COOKIES" "$HTTP_URL/api/runs/<运行ID>"            # 各链、各节点的 status 和 outputs
curl -s -b "$COOKIES" "$HTTP_URL/api/projects/default/agents"  # 在线状态、agent_version、installed_packages
```

不带 `-b "$COOKIES"` 是 401。这里只读；写数据要走用户路径。命令行用 `SFLY_HOME="$CLI_HOME" uv run sfly … --server "$HTTP_URL"`。

## 证据

证据都放在 `$RUN/evidence/`，清理后保留：
- `logs/server.log`：控制面日志；`logs/agent.jsonl`：Agent 事件流；`logs/agent.stderr.log`：Agent 日志。
- 截图：每个关键操作前后各一张，按 `<序号>-<步骤>.png` 命名。
- 副作用的只读第二视角，比如 `curl -s -b "$COOKIES" … > $RUN/evidence/run.json`、`agents.json`。

证明的标准：
- 走真实的用户路径：在页面上点按钮，发布节点包用 `sfly publish`。不要直接调 API 写数据来代替用户操作。API 只用来读取，作为第二视角。
- 同时证明操作本身和操作后的状态。例如「触发运行」要拍到抽屉里的「成功」，还要用 `/api/runs/<id>` 看到节点的 `outputs`。
- 证明副作用：Agent 的 `installed_packages` 里出现节点包；任务日志和产物出现在运行监控详情里；场景版本号增加。
- 不 mock：控制面、Agent 和数据库都是真实的。节点包依赖走 uv 的真实来源，没有网络时会以 `env_error` 失败，这本身是如实的结果。

## 清理

`pnpm verify:app:down [运行目录]`。它只杀 `state.env` 里记录的两个进程组，不按进程名杀；关闭这套环境的浏览器会话，删除 `sfly_verify_*` 库、数据目录、Agent 目录（venv、任务工作目录）和登录，保留 `evidence/` 和 `state.env`。重复运行安全。每次失败的尝试之后也跑一次，免得留下占着端口的进程。

## 功能地图

`features/README.md` 是索引，每个功能一个文件，写的是用户路径和判定通过的标准。一个功能有多个入口时，证明只走其中一个不算完整。开发文档页和 `/llms.txt` 没有脚本化路径：它由 `apps/web/e2e/docs.spec.ts` 和 `apps/server/test/user-docs.test.ts` 覆盖，需要人工看时按 README 的通用方法打开 `/docs`。
