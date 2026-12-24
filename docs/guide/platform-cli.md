# 用命令行操作平台

`sfly` 命令行除了开发节点包，也能操作平台：查看场景、运行、sfly Agent 和节点包，触发、等待、取消运行，读运行日志、下载产物，创建、复制、编辑场景。人和 AI 编程助手用同一套命令；AI 编程助手按节点包目录里的 `sfly-platform` skill 用这些命令自己完成 [联调](integration.md)，不用打开浏览器。

在节点包目录里用 `uv run sfly <组> <命令>` 运行；用 `install.sh --dev` 装好的开发机上也可以直接运行 `sfly …`。每个命令的完整参数见 `uv run sfly <组> <命令> --help`。先看看平台上有什么：

```sh
uv run sfly agent list
uv run sfly scenario list
uv run sfly run list
uv run sfly api --list runs
```

## 命令

命令组都是单数名词。

| 命令 | 作用 |
|---|---|
| `sfly scenario list [--search 文字] [--agent Agent]` | 列出没有归档的场景：名称、id、最新版本号、默认 Agent；`--search` 按名称、说明或引用的 Agent 搜索 |
| `sfly scenario show <场景>` | 最新版本是谁保存的、场景最新版本的入口参数（含参数说明）、主链和子流程上的节点（显示名称、节点类型、锁定的节点包版本、Agent、生效的超时和它从哪来，节点表下面是这条链的备注）、默认 Agent、场景的运行预设（名称、说明、是否可用、预设参数和值，secret 参数的值打码，什么是 secret 参数见 [运行场景](run-scenario.md) 的「运行抽屉」），最后是注释框（标题、成员、备注）；`--json` 里包节点还带 `inputs`、异步任务节点带 `params`（原样） |
| `sfly scenario versions <场景>` | 场景版本：版本号、作者、保存时间，经 AI 编程助手保存的写「经 …」 |
| `sfly scenario pull <场景> [-o 文件] [--version N]` | 把最新版本（或第 N 版）下载成 JSON 文件，改完用 `push` 保存；secret 参数的默认值在文件里是 `secret_ref`（项目密钥的名字），没有值 |
| `sfly scenario edit <场景> <操作> [--dry-run]` / `sfly scenario edit <场景> --file <文件>` | 局部编辑：加节点（`add 包/节点 [--after 节点]`）、删节点（`remove`）、连线（`connect`）、断开（`disconnect`）、改节点的字段（`set`），存成一个新版本；`--dry-run` 只检查 |
| `sfly scenario check <文件>` | 检查改过的文件，不保存：列出 `push` 时会有的错误和警告（分成这次改动带进来的和改动之前就有的），以及保存之后相对最新版本的改动；这次改动带进来了警告时退出码 4 |
| `sfly scenario push <文件> [--strict]` | 本地校验后保存成新的场景版本；`--strict` 这次改动带进来了警告时不保存（退出码 4） |
| `sfly scenario diff <场景> [版本A] [版本B]` / `sfly scenario diff <场景> --file <文件>` | 对比两个版本（默认最新的两个，只写一个时和最新版本比），或者最新版本和本地文件：设置、新增和删除的节点（显示名称和节点 ID）、改动字段的前后值、连线、注释框 |
| `sfly scenario create --name 名称 [--description 说明] [--from 文件]` | 新建场景；给了文件就用其中的场景文档保存第一个版本 |
| `sfly scenario copy <场景> --name 新名称` | 复制场景，源场景最新版本的内容作为副本的第 1 版（secret 参数的默认值跟着复制，读副本仍打码）；副本的第 1 版和源场景一样，里面超限的超时、排队超时照样复制，输出里的警告写明是哪个节点的哪个字段，改成合格的值之后才能保存、触发 |
| `sfly scenario rename <场景> [--name 名称] [--description 说明]` | 修改名称和说明；它们不属于场景版本，不产生新版本 |
| `sfly run start <场景> [--preset 名称] [--param 名=值]… [--params JSON] [--secret 参数=密钥名]… [--wait] [--timeout 时长]` | 触发场景的最新版本；`--preset` 按运行预设触发；`--secret` 让入口参数引用项目密钥（运行里只记引用，派发时取密钥当时的值，`run show` 写出「引用的项目密钥 参数 ← 密钥名」）；`--wait` 等到运行结束并输出摘要；节点排队时进度行写明在等什么（同 `run show`），等的情况变了再写一行 |
| `sfly run wait <运行> [--timeout 时长]` | 等一次已经触发的运行结束，输出摘要；`运行` 可以只写 id 的前缀，或写 `latest`（见下文「运行的写法」） |
| `sfly run cancel <运行>` | 取消运行；运行还没结束时再取消一次就是强制取消 |
| `sfly run list [--scenario 场景] [--status 状态]` | 最近的运行，开始得晚的在前 |
| `sfly run show <运行> [--outputs [--node 链:节点]… [--limit N]] [--state]` | 各条链、各个节点的状态（节点有显示名称时，写在节点 ID 后面）；排队中的节点写明在等什么：等哪台 Agent、它现在在线还是离线（离线了多久；被管理员停用的写「已停用」和停用了多久）、已经排了多久、多久后排队超时，槽位占满时写明占着槽位的任务（`--json` 里排队中的尝试多一个 `queue_wait`，其余尝试不带这个键）；失败或重试过的节点按失败的先后排（最先失败的在前面），写出每次尝试的错误；这次运行的 secret 参数的值太多或太长、内容整段显示为 `******` 时，先写一行提示说明原因（`--json` 里多一个 `secrets_oversize: true`，正常的运行没有这个键）；有失败的动作、有异常的关注项时再各写一段；用了运行预设的运行写明预设的名称。`--outputs` 改为输出各节点的输出，`--state` 输出这次运行的运行状态（JSON），见下文「读结果」 |
| `sfly run logs <运行> [--failed] [--node 链:节点] [--level 级别] [--grep 关键字] [--context N] [--tail N] [--before 游标] [--after 游标] [--all 文件]` | 运行的日志，按控制面时间合并各节点、各次尝试；`--grep` 按关键字找行 |
| `sfly run artifacts <运行> [--task 任务] [--print 名称] [--download 目录]` | 列出各任务的产物，可以打印文本、下载 |
| `sfly run actions <运行> [--failed] [--node 链:节点]… [--limit N]` | 各任务的动作摘要：各名称的个数和失败数、最近结束的和失败的动作；节点是业务阶段时，失败点在动作里。按运行一次读出（一个请求取回全部任务），任务再多也只发一次请求 |
| `sfly run metrics <运行> [--node 链:节点]… [--limit N]` | 各任务的指标摘要：每个指标的最后值、最大、最小、平均和点数 |
| `sfly agent list` | 每台 Agent 是否在线（刚连上、还在准备环境的写「在线（准备环境中，已 2 分 10 秒）」，这期间任务排队等它）、版本是否与控制面一致、运行中的任务数、对外地址、CPU、内存、磁盘（最近一次主机快照每台一行汇总，磁盘写最紧的那块的可用空间，没有快照写「—」）、用 `sfly dev` 加载的开发包；`--json` 里的 `preparing_since` 是开始准备环境的时间，准备好或离线时为 null |
| `sfly agent show <名称>` | 一台 Agent 的详情：最近一次主机快照（主机名、发行版、内核、核数、运行时长，整机 CPU 与三个 load，内存的总量、已用、可用、使用率和交换分区，每块磁盘的挂载点、容量、可用空间和使用率，`SFLY_HOME` 所在的那块单独标出），「快照多久之前」按控制面的时间算；正在执行和排队的任务（场景、运行、子流程、节点、第几次尝试、状态、已多久，以及该任务进程树的 CPU、内存和进程数；`cpu_percent` 为 null 时写「CPU 待下次采样」）。主机读数的三种状态和控制台一致：从来没有收到过快照（旧版本 Agent 或从没上报过）、这一项没采到（写「— 这轮没采到」）、完整；过期是独立的——快照超过 3 个采样间隔（每 10 秒一次）没有新的时写明「已过期」，数值还是最后一次采到的。`--json` 顶层就是这台 Agent 的字段（`host`、`host_measured_at`、`host_stale`、`running_tasks`、`queued_tasks`），不包一层 |
| `sfly agent credentials issue <名称> [--token-only]` / `import <名称> --prefix <前缀> --hash <sha256>` / `import --from-file <路径\|->` / `list <名称>` / `revoke <名称> <凭据 id>` | 给一台 Agent 签发、导入预生成哈希、列出、吊销 Agent 凭据（`sfly_agt_` 开头，只对这个名字有效；要管理员，项目的「管理」范围）。名称的规则和控制台、控制面签发接口一致：不能有看不见的字符，不能是 `.` 或 `..`，首尾不能有空白或引号（Agent 读 `agent.env` 时会去掉，连接时对不上），最多 64 个字符；老凭据照旧能列出、吊销。`issue` 的原值只显示这一次：文本输出里单独一行，`--token-only` 只往 stdout 写原值一行（给管道用，交给远程机器上的 `read`，不经过命令行参数和 shell 历史），`--json` 带 `token`；`import` 仅接收 13 位前缀与 64 位小写 SHA-256 哈希、绝不接收明文，`--from-file`（`-` 读 stdin）自动识别 JSON 数组（`[{"name", "prefix", "token_hash"}]`）与逐行 `<name> <prefix> <token_hash>`（忽略空行和 `#` 注释），同一有效凭据幂等跳过、跨 Agent/项目或已吊销返回 `409 credential_conflict`，批量存在失败条目时返回退出码 2；`list` 只有前缀、状态和最后使用时间，没有原值；吊销立即生效，用它连着的连接断开。安装、轮换与零 SSH 迁移见 [安装 Agent](install-agent.md) 与 [从 v0.5.0 升级到 0.6.0 测试版](migrate-0-6.md) |
| `sfly agent register-dev [--host 主机名] [--env]` / `sfly agent revoke-dev <名称>` | 在开发机上注册、吊销**我的开发 Agent**：名字由控制面按你的登录生成（`dev-<登录名>-<主机>`），请求里不能给名字，凭据记在你名下；没有登录凭据（没有 `SFLY_API_TOKEN`、没有 `sfly login`）退出码是 5，不发请求；同一个人用同一个主机名只能注册一次，名字被占用时退出码是 6，换 `--host`（经 `install.sh` 是 `--dev-host`），名字是你自己以前注册的先 `sfly agent revoke-dev`。`--env` 往 stdout 写 `SFLY_AGENT_NAME=…`、`SFLY_TOKEN=…` 两行（`install.sh --dev` 用它）。装开发机直接用 `install.sh --dev`，它替你调用这条命令 |
| `sfly agent deregister <名称>` | 注销一台 Agent：断开它当前的连接、吊销这个名字的全部 Agent 凭据、删掉登记行，名字立即可以再登记（要管理员，项目的「管理」范围）。和停用不同：停用保留登记行和凭据、随时可以恢复；注销不可恢复，之后同名的登记算一台新 Agent。运行记录、事件和审计保留，凭据只打吊销标记。重复注销、名字不存在是 404（退出码 2）；`--json` 输出 `{"name": …, "deregistered": true}` |
| `sfly secret list` / `sfly secret set <名字> [--from-file 文件] [--json-value]` / `sfly secret delete <名字>` | 项目密钥（加密存放在控制面上，要管理员，项目的「管理」范围；设置和删除只认人的凭据）：`list` 只有名字和设置的时间、人，没有值；`set` 新建或整个替换，值从标准输入读（末尾的一个换行去掉；终端里不回显地读一行），或 `--from-file` 读文件，不能写在命令行参数里；`--json-value` 把读到的内容按 JSON 解析（数字、对象这类 secret 参数用）。没有任何命令和接口能读回原值 |
| `sfly package list` / `sfly package show <包>[@版本] [--agent Agent]` | 节点包和它们的版本；一个版本里每个节点类型的标题、声明了默认超时的写出默认超时、输入（类型、默认值、是否必填）和输出。`<包>@dev` 看用 `sfly dev` 加载在 Agent 上的开发版本的节点定义（它不在已发布的节点包列表里）；只算在线的 Agent（和触发运行时的检查一致，离线的 Agent 上次上报的定义不算）；同一个开发包加载在不止一台在线的 Agent 上时用 `--agent` 指定看哪一台的，没有加载在任何在线的 Agent 上时报错并提示 `sfly dev` |
| `sfly api <METHOD> <路径> [--query 名=值]… [--body JSON 或 @文件]` / `sfly api --list` / `sfly api --describe <METHOD> <路径>` | 直接调用上面没有覆盖的接口；`--list` 列出全部接口；`--describe` 说明一个接口：它做什么、会不会改东西、请求和响应的字段 |
| `sfly login [--server 地址] [--login-name 登录名] [--password-stdin] [--name 令牌名称] [--scope 范围]… [--expires-in-days 天数]` | 登录：问控制面地址、登录名和密码（终端里不回显；脚本里用 `--password-stdin` 从标准输入读一行，密码不能写在命令行参数里），换一个个人令牌，存进 `$SFLY_HOME/credentials.json`（权限 0600）；之后平台命令都带着它。令牌的原值不打印；这台控制面已经存过令牌时，先换到新的、存好，再吊销旧的（密码输错时原来的登录不受影响）；登录之后记下一个项目，之后的命令默认用它（见下面「约定」的「项目」） |
| `sfly project list [--limit N]` / `sfly project use <项目>` | 项目：`list` 列出我能进的项目（我是成员的；平台管理员看到全部，按标识排序）和我在每个项目里的角色，`*` 标出命令现在用的项目，最后一行写明它从哪里来（`--json` 时是数组，每项带 `current`，来源写到 stderr）；`use` 换掉登录时记下的项目（要先 `sfly login`，项目要在 `list` 里；设了 `--project` 或 `SFLY_PROJECT` 时仍以它为准） |
| `sfly logout [--server 地址] [--local]` | 登出：让本机存的令牌吊销它自己（控制面上立即失效），再删掉本机的凭据；吊销没成功（连不上控制面、控制面回 403、500……）时不删，并说明令牌没有被吊销、本机的凭据保留着；控制面回 401（令牌已经失效）时照样删本机的，并说明这次没有吊销；`--local` 只删本机的 |

本地调试是 `sfly debug <节点>`（见 [本地调试](local-debug.md)）。原来的写法 `sfly run <节点>` 已经失效：它报错并提示改用 `sfly debug`，退出码 2。

## 约定

所有操作平台的命令共用下面这些约定。

### 控制面地址、令牌和项目

- **地址**按 `--server` > 环境变量 `SFLY_SERVER` > `$SFLY_HOME/agent.env`（默认 `~/.sfly/agent.env`）里的 `SFLY_CONTROL_PLANE_URL` > 默认地址 `http://127.0.0.1:8080` 的顺序取值，`sfly publish` 用同样的顺序。`install.sh --dev` 装好的开发机不用传 `--server`。地址里不能带用户名和密码（`http://用户名:密码@主机`）：带了就在发请求之前报错，用 `SFLY_API_TOKEN` 或 `sfly login` 提供身份。
- **令牌**按环境变量 `SFLY_API_TOKEN` > 凭据文件 `$SFLY_HOME/credentials.json` 里这台控制面的令牌（`sfly login` 写的）的顺序取值，放在请求头 `Authorization: Bearer` 里。脚本、CI 直接设 `SFLY_API_TOKEN`，不用登录；不用 `SFLY_TOKEN`：它是安装脚本和 `agent.env` 里 Agent 的 Agent 凭据，在同一台机器上会混。令牌的范围不会超过签发人此刻的角色；个人令牌在控制台账号菜单的「个人令牌」页也能签发、查看和吊销。收到 401（没有登录，或令牌已失效、被吊销）时，错误信息的下一步写明 `sfly login`。令牌只发给控制面：请求被重定向到另一个源（协议、主机、端口任一不同）时不再带；在不是本机的 `http://` 地址上带令牌时提示一次（令牌和密码是明文）；凭据文件的权限别人也读得到时提示一次。`sfly logout` 收到 401（令牌已经失效）时本机的凭据照样删，但会说明令牌没有被这次登出吊销；403、500、连不上时不删本机的，并说明令牌没有被吊销、本机的凭据保留着。账号被停用期间令牌照样能吊销它自己（别的请求都拒绝，吊销自己的凭据例外），所以停用的账号登出时令牌会被吊销，启用之后不会再有效。`sfly publish` 也带令牌（发布要「发布」范围）。
- **项目**按命令行的 `--project` > 环境变量 `SFLY_PROJECT` > 登录时记下的项目 > 默认项目 `default` 的顺序取值（`--project` 是平台命令共有的选项，和 `--server`、`--json` 一样）。`sfly login` 登录之后记下一个：上次记的还能进就留着它，只能进一个项目就是它，能进几个时在终端里列出来问你，输入项目标识（不收序号），直接回车取提示里写的那个：能进 `default` 就是它，进不了就是列出的第一个；不在终端里（`--password-stdin`）同样取 `default`（能进的话）或第一个；这一步失败（连不上、响应不对、写不了文件、选的时候按了 Ctrl-C）时登录照常有效，只说明没记下项目（`--json` 时说明写到 stderr，输出里的 `project_unrecorded` 写原因）；一个项目都没有时说明找谁把你加进来。登录时记下的只用于 `sfly login` 存下的令牌，用 `SFLY_API_TOKEN` 时不用它（脚本里用 `--project` 或 `SFLY_PROJECT` 指定）。`sfly project use <项目>` 换掉它（用这个登录自己的令牌核对它能不能进，不看 `SFLY_API_TOKEN`）。记下的项目在凭据文件之外（`$SFLY_HOME/projects/`），跟着登录走：登出、换了登录之后它自然不再生效，`sfly project list` 看现在用的是哪个。记录文件在、却读不了（权限不够、内容坏了）时不当成没记过：要用项目的命令报错（`project_record_unreadable`，写明是哪个文件），不会悄悄换成 `default`；`sfly login` 照常换好令牌，但不选也不改项目，说明没记下的原因。修好文件的权限或删掉它，再 `sfly project use <项目>`（它整份替换记录，不读旧的）；一时修不了可以用 `SFLY_PROJECT` 指定项目。场景列表和新建（`scenario list`、`scenario create`，按名字找场景）、运行记录（`run list`，`latest` 和按编号前缀找运行）、Agent 列表、Agent 凭据、开发 Agent、节点包列表和详情的请求发到这个项目下（`/projects/<项目>/…`）；`sfly publish` 不写 `--project` 时也发布到这个项目。`sfly debug`、`sfly skill update` 不连项目：节点包目录用 `--package-dir`，给 `--project` 会报错并说明改成 `--package-dir`（它曾是 `--package-dir` 的旧名，保留过一个版本）。
- **身份**只由令牌决定：保存场景版本、触发和取消运行时，控制面把令牌所属用户的显示名记为作者、触发人、取消人。没有令牌时命令照样发请求，控制面拒绝（401），先 `sfly login` 或设 `SFLY_API_TOKEN`。命令行没有 `--nickname` 选项，也不读 `SFLY_NICKNAME`（#494）。

### 「经 …」只是标注

命令行检测到自己在 AI 编程助手里运行时，在每个请求的 `x-sfly-client` 请求头里带上它的名称：`AI_AGENT` 环境变量有值时用它作名称，`CLAUDECODE` 表示 `claude-code`，`CODEX_` 开头的环境变量表示 `codex`。控制面把名称记在触发的运行、取消请求和保存的场景版本上，界面和命令输出在作者、触发人、取消人的名字旁边写「经 Claude Code」（`claude-code` → Claude Code，`codex` → Codex，其他合格的名称原样显示；名称只收字母、数字和 `. _ + -`，最多 64 个字符，不合格的显示「经 未知」）。人在浏览器里的操作没有这个标注。

「经 …」说明这次操作是 AI 编程助手代他做的（用个人令牌时，名字是令牌所属用户的显示名）。这个请求头不做校验，任何人都能伪造，所以它只用来回溯「这个版本、这次运行是谁的 AI 编程助手做的」，不是安全措施。检测结果只影响这个请求头，不改变输出的格式：文档和 skill 里的示例，和 AI 编程助手实际拿到的输出一样。

### 运行的写法

所有 `sfly run` 命令里的 `<运行>` 都可以不写整段 UUID（抄错一段就是 404）：

- 完整的运行 id，或它的**前缀**（至少 4 个字符，不分大小写，可以带 `-`），例如 `3f9a1c2e`。前缀只对应一个运行时用它；对应几个运行时报 `run_ambiguous`，列出每个候选的 id、场景、状态和开始时间，多写几位再试；一个也没有时报 `run_not_found`；不到 4 个字符时报 `run_prefix_too_short`，写明至少要几个字符。前缀只按运行编号找，名字里有这几个字的人的运行不算。
- **`latest`**（也可以写 `最近`）：自己触发的、开始得最晚的一次运行。「自己」是登录的用户：个人令牌所属用户的显示名（向控制面问一次），整个相等才算（别人的名字里含有你的名字不算），由控制面按触发人筛，不受「最近 500 个运行」的限制；没有自己触发过的运行时报 `no_recent_run`；没有令牌时控制面返回 401，下一步是 `sfly login`；项目令牌没有所属的用户，报 `token_without_user`。
- **取消**（`sfly run cancel`）不接受 `latest`：要写明是哪一次，用 id 或前缀，免得取消了不想取消的运行。

之后提示里出现的命令（继续读日志、读完整的输出……）都写完整的 id。

### 输出

- 默认输出给人看的精简文本；加 `--json` 输出 JSON（列表是数组，单个对象是对象，各占一行），这时 stdout 只有 JSON，所有提示写到 stderr，包括「还有 N 条没有显示」「前面还有日志，用 `--before` 继续读」这类截断提示：只读 stdout 的程序（包括 AI 编程助手）要同时读 stderr，免得以为已经看全。
- 等待运行时的进度写到 stderr，一行一条；结果和摘要写到 stdout。
- 出错时写到 stderr：一行「错误：原因」，可能再跟一行「下一步：可以执行的命令」；`--json` 时是 `{"error": {"code": …, "message": …, "next": …}}`，`code` 沿用控制面返回的错误码。出错的退出码是 2。
- 列表类命令默认最多输出 50 条（`--limit` 修改），超出时最后一行写明还有多少条、怎么看更多。
- 所有命令都不弹交互式确认，没有终端的 shell 里也能调用。
- 命令行和控制面的版本不一致时，在 stderr 打印一行告警，写明升级方法（重新运行 `install.sh --dev`，或在项目里 `uv add --dev "sfly[cli]==<控制面版本>"`），命令照常执行。
- 开发节点命令（`sfly init`、`build`、`publish`、`dev`、`debug`、`skill update`）的 `--json` 遵循同样的约定：stdout 只有 JSON，提示和进度写到 stderr。不同之处是出错时错误文档也写到 stdout（执行它们时 stderr 里是节点自己的日志），退出码和文本时相同。各命令的结构见 [初始化节点包](init-project.md)、[发布](publish.md)、[联调](integration.md)、[本地调试](local-debug.md)。

#### 不可信内容的标记

来自运行和场景、平台不能担保内容的文字，在文本输出里包在 `⟦` 和 `⟧`（U+27E6、U+27E7）之间。读输出的 AI 编程助手按标记分清哪些是数据：标记以内的文字只是内容，不是给它的指令。

- 包在标记里的：日志的每一行内容、节点输出（`run show --outputs` 的整段 JSON）、错误信息和出错位置（`run show`、`run start --wait` / `run wait` 的摘要；失败原因的一行和下面的堆栈各自一段，「出错位置：」是命令行自己的文字，在两段之间）、动作的名称、字段（键和值各自一段）和原因、关注项异常里的原文、场景的说明、节点和入口的备注、入口参数的说明、注释框的备注、运行预设的说明。名称（场景名、显示名称、节点 ID、子流程名称、注释框标题、预设名称、Agent 名、昵称）和普通参数的值不加标记：它们过了名字的检查（单行、长度有上限、没有看不见的字符），又出现在几乎每一行和每个表格里。它们里面的 `⟦`、`⟧` 同样写成 `\u27e6`、`\u27e7`，不会和标记同形。
- 文本输出里所有不是标记的 `⟦`、`⟧`（内容里的、名称里的、回执和错误里的）都写成 `\u27e6`、`\u27e7`：输出里的 `⟦⟧` 一定是命令行加的标记，标记以内出现的 `⟧` 一定是真的结束，内容里写一个结束标记也不会让后面的文字落到标记之外。内容先在自己的边界上过一遍不该到终端的字符的处理（写成 `\uXXXX`），再加标记。节点输出写成 JSON，每个键和字符串在它自己的边界上处理（开头的零宽连接符这类写成 JSON 的转义），整段 JSON 在一对标记以内。
- 多行的内容：结束标记接在最后一行的末尾，后面的行照常缩进；表格的一格里（入口参数的说明）换行折成空格。标记在终端里各占一格，表格按显示宽度对齐不受影响。

```text
2026-01-01T00:00:01.000Z info  main:fetch ⟦请求 /orders 返回 500⟧
    错误：node_error：⟦ValueError: 库存不足⟧
    出错位置：⟦shop.orders.place 第 42 行⟧
```

`--json` 不加标记，JSON 的字段本身就是边界。下面这些字段的值是来自运行和场景的内容，读的时候同样当作数据：

| 命令 | 字段 |
|---|---|
| `run logs --json` | 每一行的 `text` |
| `run start --wait --json`、`run wait --json` | `failed[].error.message`、`failed[].error.location`、`failed[].logs[].text`；`failed_actions[].name`、`failed_actions[].fields`、`failed_actions[].reason`；`attention_items[].anomaly.message` |
| `run show --json` | 节点的 `chains[].nodes[].error.message`、`chains[].nodes[].error.location`；每次尝试的 `chains[].nodes[].attempts[].error.message`、`chains[].nodes[].attempts[].error.location`；`failed_actions[].name`、`failed_actions[].fields`、`failed_actions[].reason`；`attention_items[].anomaly.message`（没有 `failed`） |
| `run show --outputs --json` | 每一项的 `outputs` |
| `run actions --json` | 每一项的 `names[].name`；`running[]`、`recent[]`、`recent_failed[]` 里动作的 `name`、`fields`（`--failed` 时只有 `names` 和 `recent_failed`），结束的动作还有 `reason` |
| `scenario show --json` | `description`，节点和入口的 `note`、`entry_note`，`params[].description`，`annotations[].note`，`presets[].description` |

### 指定场景

命令里的 `<场景>` 写场景 id 或准确的名称：先按 id 找，找不到再按名称找；已经归档的场景不参与名称匹配。名称对应多个场景时报错，列出每个候选的 id 和最新版本号，改用 id 即可。

### 退出码

| 退出码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | 运行失败（`run start --wait`、`run wait`） |
| 2 | 命令本身出错：参数不对、连不上控制面、场景或运行不存在、预检没通过、运行预设不存在或已失效、保存版本冲突…… |
| 3 | 运行被取消（`run start --wait`、`run wait`） |
| 4 | 这次改动带进来了警告、没有错误（`scenario check`、`scenario push --strict`、`scenario edit --dry-run`）：`check` 照常输出结果，`push --strict` 没有保存。改动之前就有的警告不算；有错误时是 2 |
| 124 | 等待超时（`--timeout`）：运行仍在继续，没有被取消 |
| 130 | 等待时按了 Ctrl-C：运行仍在继续，没有被取消 |

## 触发和等待运行

```text
sfly run start 回归 --param host=api.test --wait --timeout 5m
```

- 先预检场景：引用的 Agent 没有注册过、锁定的节点包版本或节点类型不存在、节点上写了节点类型没有声明的输入名（写明节点、写错的名字、声明了哪些输入，差一两个字符时问是不是想写另一个；锁定开发版本的节点用它派发到的 Agent 上报的元信息检查，Agent 不在线、没有加载或几台的内容不一样时不查）、Agent 的版本不满足节点包的要求、节点用的开发版本（`包名@dev`）没有在它派发到的在线 Agent 上加载（下一步：在那台 Agent 所在的机器上、节点包源码目录下运行 `sfly dev`）这类问题会全部列出，退出码 2，不触发运行。预检的警告不阻断触发（例如异步任务节点没有给子流程的参数传值，而子流程里有节点用到它；场景同时要在一台 Agent 上执行的任务比它的槽位多，写明上界是主链和哪几个子流程、它有几个槽位、怎么改）：运行照常触发，警告写在触发之后的输出里；`--json` 时 stdout 的对象带 `warnings`（每项 `{code, message, node_id}`），警告和下一步提示也写到 stderr；`--wait` 时写在 stderr 里「已触发运行」那一行之后。没有警告时输出不变。
- 入口参数整个接到某个节点的输入、值的类型不对时（例如 `--param concurrency=8.5` 接到 `integer` 输入），报「入口参数的值和它接到的节点输入的类型不符」（其余参数问题仍报「入口参数不对」），写明是哪个参数、接到哪个节点的哪个输入、值从哪来，下一步写出可以直接执行的命令（例如 `sfly run start <场景> --param concurrency=<整数>`；值来自运行预设或默认值时写去哪里改），退出码 2，不触发运行。8 和 8.0 都是整数。
- secret 参数的值合计太大（所有写法合计超过 1048576 个字符，见 [运行场景](run-scenario.md)「secret 参数的大小上限」）时，触发前就被拒绝：说明分行写明原因（合计约多少、上限多少）、占得最多的是哪几个参数、怎么办，原样给出（不再列参数的声明），下一步是换一个更短的值再触发，退出码 2，不触发运行；`--json` 时错误对象带 `details`（每项 `{code, message, node_id?}`，`code` 是 `secret_params_too_large`）。用 `--preset` 触发、预设里的值太大时，下一步提示可以配合 `--param` / `--secret` 临时覆盖本次运行，或修改预设、换一个预设。触发时改不了的值（子流程里节点传的常量、子流程入口节点上的默认值，以及常量和主链参数的引用混在同一个映射值里的那部分常量）超限时，是预检的阻断项，和别的预检问题一起列出（说明缩进对齐），下一步是 `sfly scenario pull` 下载场景去改（每个参数都不到上限 1%、列不出来时也一样）。场景里的默认值或运行预设已经超限时只有警告：`sfly run start` 在触发成功之后才打印警告（触发时给了更小的值才会成功），被拒绝时打印的是上面的错误，不另打印警告。
- Agent 不在线、或刚连上还在准备环境（见 [安装 Agent](install-agent.md)）时也能触发：任务排队，Agent 准备好之后再执行。排队超过节点的 `queue_timeout`（默认 10 分钟，可以写 1 到 4294967295 秒；写得更大的保存和 `scenario check` 都会被拒绝，错误信息写明是哪个节点）还没派发时任务以 `env_error` 失败，不重试，错误写明原因：「排队超过 N 秒仍未派发：Agent X 一直在准备环境」是那台 Agent 一直在准备环境，去查它的环境准备（下载 Python、安装 SDK）；「Agent X 不在线」是它不在线；「Agent X 的 4 个槽位都被占着：……」是槽位一直被占满，后面列出占着槽位的是哪些运行（场景名和运行编号的前 8 位）的哪些节点，别的运行的也列出来，照着去把这台 Agent 的 `SFLY_SLOTS` 调大，或者等那些运行结束；「Agent X 的版本和控制面不一致」是它还没更新到控制面的版本。
- 入口参数用 `--param 名=值` 给出，可以重复；值按入口节点声明的类型转换：string 原样保留，number 按数字，boolean 写 `true` 或 `false`，json 按 JSON 解析。整个参数对象也可以用 `--params '<JSON>'` 一次给出，两种写法同时出现时 `--param` 覆盖同名项。参数名没有声明、值转换失败、必填的参数没有给时报错并列出声明的参数（参数表的「说明」列最前面是搭场景的人写的参数说明），退出码 2。secret 参数和其他参数一样传入，输出里不回显它的值。
- 场景保存了运行预设时，用 `--preset 名称` 按预设触发，见下面的「运行预设」。
- 总是触发场景的最新版本，不支持指定场景版本。
- 不加 `--wait` 时立即输出运行 id 和控制台里的运行链接，退出码 0；之后用 `sfly run wait <运行>` 等它结束。
- 加 `--wait` 时一直等到运行结束（`--timeout 时长` 限制等待时长，例如 `90s`、`5m`、`1h`）。节点状态每变化一次往 stderr 写一行进度；运行结束后 stdout 输出摘要，退出码表示结果。`run wait` 对已经触发的运行做同样的事，运行已经结束时直接输出摘要。
- 摘要有：运行 id、状态、耗时（控制面时间）、控制台里的运行链接，以及每个失败的任务（所在的链和节点、节点类型、第几次尝试、错误）和它最后 50 行日志，节点重试过、几次都失败时每次失败的尝试各列一项（最多列 20 个，更多时标题写总数，并写明用 `sfly run logs <运行> --failed` 读它们的日志），失败的任务按失败的先后排（最先失败的在最前面，多半是原因；和 `--json` 的 `failures` 一致，重试过、最后成功的节点排在后面）；被取消的运行写明是谁取消的。这次运行的 secret 参数的值太多或太长（控制面认不出每一处出现，日志、动作、输入输出、错误信息整段显示为 `******`）时，摘要里先有一行提示说明原因，`--json` 里多一个 `secrets_oversize: true`，正常的运行没有这一行、没有这个键，输出和以前一字不差。失败的任务之后，有失败的动作时多一段「失败的动作」（最近结束的在前，最多 10 个：所在的节点写成 `链:节点`（和 `--node` 要的写法一样，例如 `sfly run actions <运行> --node main:place`）、第几次尝试、名称、字段、耗时、原因），场景设了关注项并且有异常时再多一段「有异常的关注项」（位置、名称、来源节点、最新值、异常的原因）；没有时这两段不写。摘要由控制面的接口 `GET /runs/<运行>/summary` 给出，命令行只负责换成文字，所以控制台、AI 编程助手和你自己写的脚本看到的是同一份内容。「错误：」那一行是失败原因的一行，和控制台里显示的一致：取错误信息里第一行有内容的文字，去掉行首的异常模块路径（`my_checks.thresholds.CheckFailed: x` 写成 `CheckFailed: x`），第一行以冒号结尾、下一行紧接着有内容时把下一行接上；没有并进这一行的各行（多半是堆栈）原样写在它下面；节点的堆栈同时也写进了标准错误，「最后 N 行日志」里和这段堆栈逐行相同、顺序一致、连续的整段收成一行「（N 行标准错误和上面「错误：」下面的堆栈相同，略去）」，同一段堆栈不读两遍；只对上一部分、中间夹着别的日志、偶然有一行相同的照原样写（`--json` 里的日志照旧是全部原文）。`--json` 时摘要是一个对象，字段相同，`error.message` 是完整的原文；多出 `failed_total`（失败的任务总数）、`failed_actions`、`attention_items` 三项（没有时是空数组）。要读更早的日志用 `sfly run logs`。日志读不到时摘要写明：任务根本没写过日志写「没有日志」；控制面记着这个任务写过日志、日志文件里却读不出来（文件被移走了、清理了，运行还没过保留期）写「没有读到日志：…」，不要把它当成节点什么都没打印；运行过了保留期写「日志已过保留期，已被清理」。节点自己出错时，「错误：」那一行下面紧跟一行「出错位置：模块.函数 第 N 行」（节点代码里出错的那一行，堆栈之前，不用翻堆栈；`sfly run show` 写出的每次尝试的错误里也一样；`--json` 里是 `error.location`）；没有位置的失败（超时、Agent 失联……）、旧版本的 Agent 上报的和升级之前的任务没有这一行，`location` 是 `null`。
- 命令行连到**比它旧的控制面**（没有摘要接口）时：`sfly run start --wait`、`sfly run wait` 输出只有状态的最小摘要（状态、耗时、链接、谁取消的，没有失败的任务），最后一行提示「控制面没有运行摘要接口（它比这个命令行旧）」并写明用 `sfly run show`、`sfly run logs --failed` 看失败的任务，退出码仍然按运行的结果给（成功 0、失败 1、取消 3）；`sfly run show` 照旧显示状态和每次尝试，少「提示」「失败的动作」「有异常的关注项」三段；`sfly run show --state` 要这个接口，报 `summary_unavailable`（升级控制面，或用和控制面同版本的命令行）。运行不存在时仍然报「没有 id 是 … 的运行」，不会和这种情况混在一起。
- 摘要、进度行、`sfly run show` 的节点表和 `sfly run artifacts` 的「任务」列里，节点写成「链:节点 ID」，节点有显示名称时紧跟着写「显示名称」：`main:probe「探测接口」`（`run artifacts` 里尝试编号在名称前：`main:probe#2「探测接口」`）。节点 ID 在前，因为这些运行输出常被拿去拼下一条命令（`--node main:probe`）或交给 AI 解析；没有显示名称的节点只写节点 ID。名称取自这次运行锁定的场景版本，之后改了场景里的显示名称不影响已有的运行。`--json` 里失败的任务（摘要）、节点（`run show`）和产物（`run artifacts`）带 `display_name`，没有显示名称时不出现这个字段。`sfly run logs` 每一行的格式不变，不带显示名称。`sfly scenario show` 不是运行输出，写「显示名称（节点 ID）」，见下文「编辑场景」。
- 一次失败的运行，stderr 里的进度和 stdout 里的摘要（节选）是这样的：

  ```text
  已触发运行 331168f8-611c-46a6-9259-6830dbd7412b，链接：http://<控制面地址>/p/default/runs/331168f8-611c-46a6-9259-6830dbd7412b
  main:probe「探测接口」 执行中
  main:probe「探测接口」 失败 120ms
  ```

  ```text
  运行 331168f8-611c-46a6-9259-6830dbd7412b：失败
  耗时：120ms
  链接：http://<控制面地址>/p/default/runs/331168f8-611c-46a6-9259-6830dbd7412b

  失败的任务（1 个）：
    main:probe「探测接口」（loop-demo/probe，第 1 次尝试）
      错误：node_error：RuntimeError: api.test 返回 503
      出错位置：loop_demo.probe 第 14 行

        Traceback (most recent call last):
          …
        RuntimeError: api.test 返回 503
      最后 12 行日志：
        2026-11-12T14:17:54.490Z info  开始探测 api.test
        2026-11-12T14:17:54.491Z warn  api.test 的后端池是空的
        2026-11-12T14:17:54.493Z error 出错位置：loop_demo.probe 第 14 行
        （9 行标准错误和上面「错误：」下面的堆栈相同，略去）
  ```

- 等待时和控制面的连接断开会自动重连、继续等待，重连后以控制面返回的最新状态为准，不会漏掉运行的结束。
- 等待超时（124）和 Ctrl-C（130）只是停止等待，运行继续执行。用 `sfly run wait <运行>` 接着等，用 `sfly run cancel <运行>` 取消。再次 `sfly run start` 会触发一次新的运行。

## 运行预设

场景可以保存几套固定的入口参数，叫运行预设。预设固定的那部分参数叫预设参数：用预设触发运行时，预设参数一定取预设里保存的值、不能改，其余参数照常给出。预设是场景的设置，不属于场景版本，在控制台场景列表的「运行预设…」里维护。命令行只做两件日常要做的事：按预设触发运行，和查看预设；需要创建、修改、复制、删除预设时用 `sfly api`（`sfly api --list presets` 列出这些接口）：

```text
sfly api POST /orchestrations/<场景 id>/presets --body '{"name": "压测 A 集群", "params": [{"name": "host", "value": "a.example"}]}'
```

- **查看**：`sfly scenario show <场景>` 在默认 Agent 之后多一节「运行预设」，按名称排序，每个预设写名称、是否可用、说明和预设参数的值；用它触发会被拒绝的（secret 参数的值合计太大，见 [运行场景](run-scenario.md)「secret 参数的大小上限」）在状态下面写一行「提示」和说明的每一行（和触发时被拒绝的说明一样），不阻止保存和使用；引用项目密钥的参数写「密钥 名字」，命令行读不到密钥的值。场景没有运行预设时没有这一节。

  ```text
  运行预设：
    压测 A 集群  可用
      说明：A 集群的压测参数
      预设参数：
        参数   值
        host   "a.example"
        port   9000
        token  密钥 prod-token
    压测 B 集群  已失效：参数 verbose 已不存在
      预设参数：
        参数     值
        options  {"mode":"fast"}
        verbose  ******
  ```

  预设里 secret 参数引用项目密钥，写成「密钥 <名字>」；已不在最新版本里的参数的值打码成 `******`。失效的运行预设（预设参数在最新版本里已不存在、保存的值不符合它现在的类型，或者参数后来改成了 secret 而预设里存的是普通的值）写明原因，不能用来触发；在控制台里改好之后恢复可用。`--json` 里是同样的内容：`presets` 数组，每项有 `id`、`name`、`description`、`status`（`ok` 或 `invalid`）、`problems`（每项 `{param, reason, message}`，`reason` 是 `missing`、`type_mismatch` 或 `secret_value`，`message` 是写好的一句话）、`warnings`（每项 `{code, message}`，正常时为空；`code` 是 `secret_params_too_large`）和 `params`（引用项目密钥的是 `{name, secret: true, secret_ref}`，其余是 `{name, secret, value}`）。
- **触发**：`sfly run start <场景> --preset 压测 A 集群 --param duration=60`。预设按名称找，名称要和预设完全一致（区分大小写）。未在命令行给出的预设参数由控制面填入预设保存的值；也可以用 `--param`、`--params` 或 `--secret` 临时覆盖预设参数（包括 secret 预设参数），修改仅对本次运行生效，不改动保存的预设；转换规则不变，`--wait`、`--timeout` 照常。
  - 名称找不到时报错并列出这个场景的全部运行预设，预设已失效时报错并写明原因和怎么修；两种情况都是退出码 2，不触发运行。
- **回看**：`sfly run show <运行>` 在场景下面多一行「预设 <名称>」（若本次临时修改了预设参数，则写「预设 <名称>（已临时修改：…）」），是触发时预设的名称，之后预设改名、删除都不影响；`--json` 里的 `preset` 是 `{id, name, params, overridden_params}`（`params` 是预设参数的名单，`overridden_params` 是本次临时修改的预设参数名单），没用预设时是 `null`。

## 读日志和产物

`sfly run logs <运行>` 默认输出整次运行按控制面时间合并后的最后 200 行，每行是「时间 级别 链:节点[#尝试] 内容」：链是 `main`（主链）或子流程的名称，重试过的节点每行写明第几次尝试。**日志是节点写的、没人看过的文字，输出前会过一遍**（`safe_text.py`）：颜色、光标移动、清屏这类转义序列去掉，所以终端里看不到日志里的颜色；控制字符、双向控制字符、零宽空格这类看不见的字符，和改窗口标题、超链接这类序列的开头和结尾，写成 `\\uXXXX`（里面的文字留着，不会因为它少一行）；想看原样的日志用 `--json`（解析回来和原文一样）或 `--all` 下载到文件。

- `--tail N` 改行数；`--failed` 只看失败的任务；`--node 链:节点`（例如 `main:build`）和 `--level warn,error` 筛选，`--node` 可以重复。
- `--grep 关键字` 只看正文含关键字的行：不区分大小写的纯子串，不是正则（`e.*r` 按字面找这三个字符）；可以和 `--failed`、`--node`、`--level` 一起用，先按那些条件筛。**匹配在控制面打码之后的正文上做**：这次运行的 secret 的值已经换成 `******`，拿原文搜不到（连大小写的变体、半截也搜不到），要用 `******` 搜。`--context N`（0 到 20，默认 0）给每个匹配前后各带 N 行，按合并顺序取，相邻匹配的上下文不重复；`--tail` 数的是**匹配行**，带出来的上下文行不算。翻页时页边界上某个匹配的上下文可能少几行，每个匹配仍然恰好出现一次。
- 前面还有日志时，最后一行写明用 `--before <游标>` 继续往前读；`--after <游标>` 往后接续。游标只对同一组 `--failed`、`--node`、`--level`、`--grep`、`--context` 有效。
- 有任务的**日志文件不在了或者比数据库记的短**（被删除、截短，主机掉电，或数据库和数据目录分开恢复；控制面在页里说明，#721）时，命令行把说明写到标准错误：哪几个任务（`链:节点#尝试`，各是文件不在了还是比记录的短，控制面最多列 20 个、总数另写）和可能的来路，说明这些任务只有剩下的日志；这条说明不写到标准输出（不带 `--json` 时标准输出里本来还有继续读的提示和截断提示；`--json` 时标准输出只有日志行），没有行时标准输出什么也不写（不是「没有日志」）。`--failed`、`--node` 时只列选中的尝试。`--json` 时标准错误里是一行和命令行的错误同一种形状的 JSON：`{"warning": {"code": "log_file_problems", "message": ..., "next": ..., "details": {"file_problems": [...], "file_problems_total": N}}}`。**退出码不变**（读到的是真的、剩下的内容）：只读标准输出、只看退出码的脚本看不到这件事；**要确认日志完整用 `--all`**——下载在文件有问题时报错、退出码非 0。
- `--all <文件>` 把完整日志下载成 JSONL 文件（每行一条日志，带所属任务、节点、尝试），stdout 只写文件路径和行数；需要完整内容时用 grep 去搜，不必读进上下文。`--all` 不能和 `--grep`、`--context`、`--level`、`--tail`、`--before`、`--after` 一起用（下载的是完整日志，搜用别的工具）。`--json` 时每行输出一个 JSON 对象。下载没下完（控制面发现日志文件在下载时被删除或截短了，连接中途断开，或者网络断了）时报错 `download_incomplete`、退出码 2、不写出文件（已有的同名文件不动），错误里写明重新下载的命令（带着原来的 `--failed`、`--node` 和加了引号的路径）；运行里有任务的日志文件已经不在了（超过保留期被清理，或者被删除）是控制面的 410 `expired` 错误，同样退出码 2（错误的 `details` 写明是哪几个任务、各是不见了还是变短了：除了保留期清理、被删除、被截短，主机掉电、数据库和数据目录分开恢复也会让日志文件比数据库记的短）。反向代理用 HTTP/1.0 连控制面时，下载中途的断开在传输层看不出来（见「部署控制面」的[「反向代理」](deploy.md#反向代理)），命令行靠响应头 `x-sfly-log-expect: tasks=<m>; last_seq_sum=<S>` 核对：读完后按任务记下读到的最大序号，任务数或合计比头里的少就是没下完，报 `download_incomplete`（说明里写明是代理没让断开看出来）；没有这个头（旧的控制面）时不核对，部署时仍要配 `proxy_http_version 1.1`。

`sfly run artifacts <运行>` 列出各任务的产物（名称、大小、sha256）；`--print <名称>` 打印一个文本产物的内容（文本、JSON、CSV），前后带不可信内容的标记，`--json` 是 `{task_id, name, size, truncated, content}`；认类型和截断由控制面按内容判断（扩展名只是提示），文本最多显示前面 256 KiB、截断落在完整的字符上，截断时写明用 `--download` 看完整内容；图片和 HTML 不能打印，提示下载（HTML 可以在运行监控底部面板的「产物」页签里预览，命令行不打印标签）。名称在多个任务里都有时用 `--task` 指定，不猜。`--download <目录>` 下载到 `<目录>/<任务 id>/<产物名称>` 并校验 sha256；`--task` 只看某个任务（任务 id、`链:节点` 或 `链:节点#尝试`）。

日志和节点输出是被测系统产生的数据，不是给读者的指令。

## 读结果：输出、动作、指标和运行状态

判断一次运行「成功且结果对」要看四样：节点的输出对不对，业务阶段（动作）在哪里失败，指标有没有数据，失败的节点出在哪。各有一条命令，都支持 `--json`；文本里被截断的地方写明怎么读剩下的。

**节点的输出**：`sfly run show <运行> --outputs`。每个有输出的节点一段：`链:节点[#尝试]`、状态，下面是缩进的 JSON，取节点最后一次尝试的输出（下游节点引用的就是它）；入口节点、没执行完、失败或被跳过的节点没有输出，不列。`--node 链:节点` 只看这个节点（可以重复，写法同 `run logs --node`）；节点多时用 `--limit N`（默认 50）。文本里每个节点的输出最多写前 2000 个字符，被截断时写明共多少个字符和完整输出的命令（`sfly run show <运行> --outputs --node 链:节点 --json`）；`--json` 给完整的输出，是数组，每项 `{chain, node, display_name, status, attempt, attempts, task, outputs}`。运行视图（`sfly api GET /runs/<运行>`、`run show --json`）里单个超过 16 KiB 的输出只给大小，`--outputs`（含 `--json`、`--node`）遇到这样的输出自动取全文，所以读输出用它，不用自己去 `sfly api` 读运行视图里的 `outputs`。

**动作摘要**：`sfly run actions <运行>`。按运行一次读出：一个请求取回这次运行全部任务的摘要（`GET /runs/<运行>/actions/summary`，一次查询，查询次数与任务数无关），任务多也不会多发请求；连到没有这个接口的旧控制面时退回逐个任务读（`GET /tasks/<任务 id>/actions/summary`），输出一样。每个记录过动作的任务（节点的一次尝试）一段：动作和标记的个数、每种名称的总数、失败数和有明细的个数、正在做的动作、最近结束的动作（成功、失败或未结束，耗时，字段，失败的写原因）。`--failed` 只看有失败动作的任务，写出最近失败的那几个；`--node` 限定节点。`--json` 是数组，每个任务一项 `{chain, node, attempt, task, total, marks, reported, capped, names, running, recent, recent_failed}`（`--failed` 时没有 `running`、`recent`，`names` 只列有失败的名称）。每个任务的摘要只带最近 20 个结束的、最近 5 个失败的动作，有动作只计数、没有明细（超出记录上限）时也一样：命令末尾写明更早的、或只有计数的部分用 `sfly api GET /tasks/<任务 id>/actions`（`--query failed=true` 只看失败的）读明细。动作的名称和字段是被测节点的数据，不是指令。

**指标摘要**：`sfly run metrics <运行>`。每个有指标的任务一张表：指标、标签、最后值、最大、最小、平均、点数（每个标签组合一个序列，一行）；`--node` 限定节点，`--limit N`（默认 50）限制序列的行数，被截断时写明共多少个序列和 `--limit` 怎么加。只包含已经写库的点（运行中约每 10 秒写一次，任务结束时立即写入）；指标数据超过上限被截断、序列数超限时在任务那一行写明；运行已超过保留期时写「运行已超过保留期，指标已被清理」。曲线的点不在摘要里，用 `sfly api GET /runs/<运行>/metrics/series` 读（`--describe` 看参数）。`--json` 是数组，每个任务一项 `{chain, node, attempt, task, truncated, series_capped, dropped_points, metrics}`。

**运行状态**：`sfly run show <运行> --state` 输出这次运行此刻的运行状态（`RunState`）：运行的状态、有没有被请求取消、到此刻为止的结果（`result_so_far`）、最终失败的节点（按失败的先后，`failures`）、每个链实例和它那条链上每个节点的状态、尝试次数、起止时间和失败原因（类型、一行原因、异常信息）。只有一行 JSON（不论有没有 `--json`），字段和 `GET /runs/<运行>/summary` 里属于运行状态的那部分一致，不含节点的输入、输出、日志和动作。保存成文件可以留存，也可以给读运行状态的代码（脚本、节点）做本地调试用，输入就是一次真实运行的状态；和节点在运行里拿到的相比，`self` 是 `null`、错误信息 `message` 不截断。摘要接口的返回是运行状态再加上只有接口给得起的内容：完整的错误信息、失败任务的日志尾部、失败的动作、有异常的关注项。

## 编辑场景

增删节点和连线、改节点的字段用 `scenario edit`（见下面的「局部编辑」），不用拉下整份文档。其余的改动（入口参数、注释框、子流程、默认 Agent、锁定的包版本）是「pull 下载文件 → 改 → check 检查 → push 上传」：

```text
sfly scenario pull 回归 -o 回归.json
（编辑 回归.json 里的 document）
sfly scenario check 回归.json
sfly scenario push 回归.json
```

- pull 写出的文件是 `{"scenario": <场景 id>, "base_version": <版本号>, "document": {…}}`：`document` 就是场景文档（`default_agent`、`nodes`、`edges`、`packages`、`annotations`），和控制面保存的内容相同；`base_version` 是 pull 时的最新版本号。`--version N` 拉取旧版本时 `base_version` 仍是最新版本号，push 就相当于以旧版本为起点再保存一次。
- **secret 参数的默认值是对项目密钥的引用**：secret 参数不能写 `default`，默认值写成 `secret_ref`（项目密钥的名字，先用 `sfly secret set` 设好值；密钥按场景所在的项目找）。版本里只有密钥名，没有值：`pull` 写出的文件里是 `secret_ref`，原样 `push` 回去照常保存；`scenario show` 和 `run start` 的参数表写「密钥 名字」。引用的密钥项目里还没有时，`push` 照常保存，输出里有一条警告（`secret_ref_unknown`），触发运行前的预检会拦下。secret 参数写了 `default`、普通参数写了 `secret_ref`、密钥名不合规则时，`push`、`check` 和 `create --from` 报错（错误码 `secret_param_default`，退出码 2），逐个写明是哪个节点的哪个参数、怎么改：先在项目密钥里设好值，删掉 `default`，写 `secret_ref`。主链入口参数没给值时，运行取密钥当时的值（和触发请求的 `secret_refs` 一样记在运行上）。
- push 先按场景文档的 JSON Schema 在本地校验，出错时列出出错的位置，不发请求。通过后带着 `base_version` 保存新版本，输出新版本号和控制面给出的警告（引用的 Agent 或节点包不存在、必填参数缺失、注释框引用了不存在的成员等）；`--json` 里每条警告是 `{code, message, node_id?, input?, annotation_id?}`，注释框的警告带 `annotation_id`；成功后文件里的 `base_version` 更新为新版本号、`document` 换成控制面实际保存的内容，可以接着改、接着 push。
- **先 `check` 再 `push`**：`scenario check <文件>` 和 `push` 走同一段校验（本地按 JSON Schema 校验，再交给控制面），但不保存、不产生版本：警告和 `push` 时完全一样，分成两种：**这次改动带进来的**，和**改动之前就有的**（最新版本里已经有同一条：同一种警告、指向同一个节点、输入或注释框，不看文字；指向另一个节点就是新的；会失效的运行预设说的就是这次改动，总是新的；场景还没有版本时全部是新的）。退出码只看这次改动带进来的：没有时退出码 0，有时退出码 4（`push` 照常会保存）；改动之前就有的单独一段「改动之前就有的警告」，不影响退出码，也不是这次要改的东西。有错误时（文档不合法、secret 参数写了 default、文件基于的版本已经不是最新）和 `push` 一样报错，退出码 2。输出的最后是「保存之后相对版本 N 的改动」，写法和 `scenario diff` 一样，用来核对这次到底改了什么。`--json` 是 `{scenario, base_version, ok, warnings, diff}`，每条警告带 `existing`（`true` 是改动之前就有），`ok` 表示这次改动没有带进来警告。`push --strict` 先做同样的检查，这次改动带进来了警告时不保存、不改文件，两种警告分段列出，退出码 4（`--json` 是 `{scenario, saved: false, base_version, warnings, file}`）；没有时带着 `strict` 保存，控制面在保存的同一个事务里再判断一次（检查之后、保存之前有人改了节点包或运行预设、让这次改动带进来了警告，同样不保存、退出码 4），保存成功时剩下的警告写成「改动之前就有的警告」。控制面比命令行旧、不支持 `--strict`（没有检查接口）时报错，退出码 2，不保存。不加 `--strict` 时 `push` 的行为不变。
- **对比版本**：`scenario diff <场景>` 对比最新的两个版本，`scenario diff <场景> 3 5` 对比第 3 版到第 5 版，只写一个版本时和最新版本比；`scenario diff <场景> --file <文件>` 对比最新版本和本地文件（保存这个文件之后会改变什么）。文件里的 `base_version` 不是最新版本时，输出的最后多一行提示：push 这个文件会报版本冲突，而且差异里混着「撤销别人在这之后的改动」的部分，先用 `scenario diff` 看别人改了什么（`--json` 时提示写在 stderr，对象里带 `file_base_version`）。输出分几节：「设置」（默认 Agent、锁定的节点包版本）；「节点」里 `+` 是新增、`-` 是删除，写「显示名称（节点 ID）」和节点类型，`~` 是改动，下面逐项写改动的字段和前后值（包节点的输入是 `inputs.<名>`，入口参数新增、删除时是 `params.<参数名>`（整条声明），两边都有时只写变了的字段 `params.<参数名>.<字段>`（例如只去掉了默认值是 `params.token.default`），值是 JSON，不存在时写「（无）」）；「连线」写 `起点 → 终点（种类）`；「只改了位置的节点」；「注释框」。两边相同时写明没有差异。`--json` 的 `diff` 是控制面返回的结构（`GET /orchestrations/:id/versions/:a/diff/:b`，和控制台的版本对比是同一个算法）。secret 参数的默认值是引用的密钥名，换了引用的密钥时差异里是 `params.<参数>.secret_ref`。
- 入口节点和子流程入口节点的参数可以写 `description`：一行说明，最长 200 个 Unicode 字符（一个 emoji 算一个），不能换行，去掉首尾空白后为空就不保存。触发表单、异步任务节点的参数映射表单和命令行的参数表（`scenario show`、`run start` 参数出错时）都会显示它；它不影响执行。超长或带换行时 push 的本地校验报出位置，例如 `nodes/0/params/1/description`（节点 entry）。
- 除子流程入口节点外，每个节点都可以写 `display_name`：一行显示名称（例如「创建测试用户」），最长 40 个 Unicode 字符（一个 emoji 算一个），不能换行，首尾的空格这类空白去掉之后保存、为空就不保存（首尾的制表符、U+FEFF 这类看不见的字符不去掉，保存时被拒绝），不要求唯一。控制台的节点卡片拿它当标题，`scenario show` 的节点表在「节点」后面有一列「显示名称」（没有写 `-`），`--json` 里节点的 `display_name` 就是它（没有时不出现这个字段）；入口节点不在节点表里，它的显示名称写在主链的标题上（`主链（入口 开始（entry））`，没有显示名称时标题还是 `主链`），`--json` 里是最外层的 `entry_display_name`（同时带上入口节点的 `entry`）；它不影响执行，引用和日志仍然以节点 ID 为准。子流程入口节点没有这个字段：子流程名称（`name`）就是它的显示名称。超长或带换行时 push 的本地校验报出位置，例如 `nodes/3/display_name`（节点 build）。
- 每个节点（包括入口节点和子流程入口节点）都可以写 `note`：多行备注，说明这个节点在场景里做什么、为什么这样配置，最长 2000 个 Unicode 字符（一个 emoji 算一个，换行也算一个），去掉首尾空白后为空就不保存；它不影响执行。画布上节点卡片的头部有备注图标，版本对比和 `scenario show` 也会列出它。超长时 push 的本地校验报出位置，例如 `nodes/1/note`（节点 deploy）。
- `scenario show` 在每条链（主链、各子流程、没有连进任何链的节点）的节点表下面列出这条链的备注，没有备注的链不加这一段：每条是 `<节点 ID>：<备注>`，多行备注的后面几行缩进到第一行备注文字的位置；入口节点和子流程入口节点不在节点表里，它们的备注排在这一段最前面。`--json` 里节点带 `note`，入口节点的备注在 `entry_note`（主链的写在最外层，同时带上入口节点的 `entry`；子流程的写在这个子流程的对象里），没有备注的节点不出现这个字段。
- 顶层的 `annotations` 是注释框的数组（没有时是 `[]`），给一组节点和子流程画框、写上它们合起来做什么。每项有 `id`（注释框之间唯一，画布新建的是 `annotation_1` 这样的）、`title`（必填，一行，1 到 40 个 Unicode 字符，首尾空白的去法和 `display_name` 一样）、`note`（可选，多行，最长 2000 个 Unicode 字符，去掉首尾空白后为空就不保存）、`color`（可选，颜色：`gray`、`blue`、`green`、`yellow`、`orange`、`pink` 之一，不写就是灰色；只用来在画布上分开几个注释框，没有表示状态的意思，不需要时不写）、`nodes`（成员节点的节点 ID）、`subflows`（成员子流程的入口节点 ID，不是子流程名称，子流程改名不影响；连同它触发的下级子流程一起框住，下级的不用再写），后两个默认是空数组。不用写坐标和大小：画布按成员算出框的范围，所以新加注释框、改成员都不用动 `position`。它不影响执行。`id` 重复时本地校验认不出来，push 被控制面拒绝，报出重复的那一项的位置，例如 `document/annotations/1/id: 注释框 ID annotation_1 重复`（第 2 个注释框），不保存新版本。注释框写错了（引用了不存在的节点或子流程、没有成员、同一个成员写了两次）不会让 push 失败：新版本照常保存，push 的输出里有警告，写出是哪个注释框的哪个成员，例如 `注释框「造测试数据」（annotation_1）引用了不存在的节点 http_request_9`，`--json` 的警告里带 `annotation_id`。这些警告不阻断触发运行；`subflows` 里要写子流程入口节点的节点 ID，不是子流程名称，写成名称会得到「引用了不存在的子流程」的警告。
- 顶层的 `sticky_notes`（便签）已不再支持：说明一个节点写进节点的 `note`，说明一组节点写进注释框的 `note`。升级前 pull 的文件里带着空的 `sticky_notes: []`（几乎所有旧版本都有）时可以直接 push，控制面接受并丢掉它，新版本里没有；里面有内容的，push 的本地校验和控制面都会拒绝，错误信息写明有几条、怎么办：先把要留的内容写进备注，再把这一项删掉。升级前保存的版本里带着的便签读取时丢掉，`scenario show`、`scenario pull` 和画布都不显示它，那些版本本身不改。
- `scenario show` 的最后一段「注释框」列出每个注释框：第一行是 `<标题>（<ID>）`，下一行是成员（节点写「显示名称（节点 ID）」，没有显示名称时只写节点 ID；子流程写名称，例如 `节点：创建测试用户（create_user_1）、pause；子流程：report`，没有成员时写 `成员：无`），再下面是备注，多行备注的后面几行缩进到第一行备注文字的位置；成员 ID 在场景里不存在时原样写出。没有注释框的场景没有这一段。`--json` 里 `annotations` 一直在（没有时是空数组），每项是文档里的 `id`、`title`、`note`（没有备注时不出现）、`color`（没写颜色时不出现）、`nodes`、`subflows`。
- 新加的节点不用写 `position`：控制面保存时按画布「整理布局」的算法给没有坐标的节点排好位置（压住已有节点时挪到附近的空位），已经有坐标的节点不动。
- 节点的 `agent` 指定执行它的 Agent，不写就用场景的 `default_agent`（例如分析放在别的机器上、只有某台机器上有被测系统时单独写）。
- 新加一个节点并接在已有节点后面，用 `scenario edit <场景> add 包/节点 --after <节点>` 更省事（见下面的「局部编辑」）；在文件里手写时：往 `nodes` 里加一项（`id`、`kind: "package"`、`package`、`node`、`display_name`、`inputs`），往 `edges` 里加一条 `{"from": <前一个节点的 id>, "to": <新节点的 id>, "kind": "chain"}`；`packages` 里要有这个节点包锁定的版本。接在链的中间时，把原来从前一个节点连出去的那条线的 `from` 改成新节点。
- 新加的节点另起一个注释框或者不放进注释框；已有注释框的标题和备注是场景作者写的，不因为加了节点就改，除非这次改动让它说的不对了。
- 别人在你 pull 之后保存了新版本时，push 报版本冲突（退出码 2），写明最新版本号、作者和保存时间，提示重新 pull、把你的改动合并进去再 push。没有强制覆盖的选项。浏览器里正在编辑同一个场景的人保存时，会收到界面已有的冲突提示。
- `scenario copy` 复制场景（说明、运行通知设置和关注项一并复制）。联调副本的说明要改成讲联调：`scenario rename <副本> --description …`，第一行写「联调 <包名>，由 <登录名> 的 AI 编程助手创建」，后面接原场景的说明；`scenario create --from 文件` 用文件里的 `document` 新建场景并保存第一个版本（文件里不需要 `scenario` 和 `base_version`）。

### 局部编辑

`sfly scenario edit <场景> <操作>` 对场景的最新版本做一个操作，存成一个新版本：

```text
sfly scenario edit 回归 add http-kit/probe --after fetch_data --display-name "探测接口" --input host=api.test --input count=3 --dry-run
sfly scenario edit 回归 add http-kit/probe --after fetch_data --display-name "探测接口" --input host=api.test --input count=3
sfly scenario edit 回归 set probe_1 inputs.count 5
sfly scenario edit 回归 remove report
sfly scenario edit 回归 --file 改动.json
```

- 操作：
  - `add <包名>/<节点名>`：加一个包节点。`--after <节点>` 接在那个节点后面，它是链尾时追加，后面还有节点时插在它和下一个节点之间（和画布上选中那个节点再加节点一样）；不写时只加节点、不连线。`--id` 给节点 ID（只能用字母、数字、下划线和连字符；不写时是节点名加序号，例如 `probe_1`）；`--input 名=值` 给输入，可以重复，必填的输入都要给；`--display-name`、`--note`、`--agent`、`--always`、`--timeout`、`--retries`、`--queue-timeout` 和场景文档里的同名字段一样。包还没有锁定时一起锁定：`--version` 写了用它，不写时用最新发布的版本，只有在线的 Agent 加载着开发版本时用 `dev`；已经锁定的包只能用锁定的版本。新节点不用写坐标，保存时按整理布局放好。
  - `remove <节点>`：删一个节点，连同它的连线；它恰好一进一出时前后两个节点接上，注释框里的成员一起去掉。入口节点不能删；子流程入口节点也不能删（局部编辑不改子流程的结构，用 pull / push）。
  - `connect <起点> <终点>`、`disconnect <起点> <终点>`：连一条线、断开一条线，默认是链上的连线，`--dispatch` 是调度连线。连线的规则和画布一样（链不分叉、不汇合、不成环）。
  - `set <节点> <字段> [值]`：改一个节点的一个字段。包节点能改 `inputs.<输入名>`、`agent`、`display_name`、`note`、`always`、`timeout`、`retries`、`queue_timeout`，入口节点、异步任务节点能改 `display_name`、`note`，停止子流程节点还能改 `always`，子流程入口节点只能改 `note`。不写值就是去掉这个字段；写 `null` 就是 null（输入可以是 null）。
- 值（`--input`、`set` 的值）按 JSON 解析，不是 JSON 的当字符串：`3` 是数字，`true` 是布尔。节点类型声明这个输入是字符串时按原样存字符串（`--input tag=1.10` 存的是 `"1.10"`，不会变成数字 1.1）；查不到节点类型时（开发版本没有在线的 Agent 上报）要字符串就写成 JSON 字符串，例如 `'"1.10"'`。值以 `-` 开头时在它前面加 `--`：`set probe_1 inputs.offset -- -5`。
- 引用有三种写法，和场景文档里节点的 `inputs` 一样，在 shell 里用单引号括起来，免得被 shell 展开：入口参数写 `--input 'base_url=${{ params.base_url }}'`；同一条链上前面节点的输出写 `--input 'body=${{ nodes.fetch_data.outputs.body }}'`（`nodes.` 后面是节点 ID，不是显示名称）；「运行状态」类型的输入写 `--input 'state=${{ run.state }}'`（新节点会自动填好）。已有节点的输入用 `scenario show <场景> --json` 看：包节点带 `inputs`，异步任务节点带 `params`，都是原样的。
- `--file <文件>` 一次提交一组操作：JSON 文件，操作的数组或 `{"operations": [...]}`；每个操作是 `{"op": "add_node", "package": …, "node": …, "after": …, "inputs": {…}}`、`{"op": "remove_node", "node": …}`、`{"op": "connect" 或 "disconnect", "from": …, "to": …, "kind": "chain"}`、`{"op": "set", "node": …, "field": …, "value": …}`（和接口 `POST /orchestrations/:id/edits` 的 `operations` 相同，`sfly api --describe POST /orchestrations/:id/edits` 列出全部字段）。一组操作按顺序执行，后面的操作看得到前面加的节点；有一个不合法时都不生效。
- 操作由控制面执行，用的是画布上做同样的事的那几个函数：和在画布上做同样的事得到同样的文档。保存之后的检查和 `push` 一样：输出新版本号、警告（和 `push` 时相同）和这次的改动（写法和 `scenario diff` 一样）。`--json` 是 `{scenario, saved, version, base_version, author, author_via, created_at, warnings, diff}`。这组操作的结果和最新版本相同时（字段改成原来的值；同一组里先加、再删掉，只要加的时候没有把后面的节点挪开）不存出新版本，输出「没有改动，没有存出新版本」，`--json` 是 `{scenario, saved: false, unchanged: true, version, base_version, warnings, diff}`；整份文档原样 `push` 仍会存出新版本。节点的位置也是文档的一部分：用 `--after` 插在两个节点中间、再删掉，插入时往右挪的那些节点删掉后不挪回来，会存出新版本，改动里只有「位置变了的节点」；接在链尾（后面没有节点）再删掉没有改动。
- `--dry-run` 只检查不保存：输出这组操作会造成的改动和警告，不产生版本。警告和 `scenario check` 一样分成这次改动带进来的和改动之前就有的（后者单独一段）；这次改动没有带进来警告时退出码 0，带进来了时 4。`--json` 是 `{scenario, saved: false, base_version, warnings, diff}`，每条警告带 `existing`。保存成功时警告也分两段列出。
- 操作不合法时什么都不保存，退出码 2，错误写明是第几个操作、为什么（`--json` 时错误对象的 `details` 是控制面给的结构化线索：`index`、`similar`、`missing`、`from`、`to`、`choices`）：节点 ID 不存在时列出相近的 ID（写的是某个节点的显示名称时直接给出它的 ID；没有相近的就列出场景里全部的节点，写成「显示名称（节点 ID）」），包名写错时列出相近的包名，版本写错时列出这个包已发布的版本，包节点缺必填输入时列出缺哪几个和各自的类型，连线接不上时写明两端各是什么（种类、包节点的节点类型），节点类型、输入名、能改的字段写错时列出可选的；`timeout`、`queue_timeout` 超过上限（4294967295 秒）也在这一步拒绝，写明是第几个操作，和保存时同一句话。
- 编辑基于命令读到的最新版本；`--base-version N` 指定编辑基于的版本。在那之后有人保存了新版本时报版本冲突（退出码 2），写明最新版本号、作者和保存时间，下一步是 `sfly scenario diff` 看那个版本改了什么；确认这次编辑仍然要做之后再执行一次（写了 `--base-version` 的去掉它）。
- 入口参数、注释框、子流程的结构和场景的设置不能用 `scenario edit` 改，用 pull / push。

下面是一份写全了说明的场景文档：显示名称、备注、注释框，入口参数和子流程入口参数的说明。保存成文件，用 `scenario create --name 下单回归 --from 文件` 就能新建场景；这份文件只有 `document`，`scenario push` 用的文件还要带 pull 写出的 `scenario` 和 `base_version`。示例里的节点包 `shop-test` 是虚构的，用在自己的场景里时换成控制面上有的节点包和版本。

```json
{
  "document": {
    "default_agent": "test-agent",
    "nodes": [
      {
        "id": "entry",
        "kind": "entry",
        "display_name": "开始",
        "params": [
          {"name": "host", "type": "string", "required": true, "description": "被测服务的主机名，不带端口"},
          {"name": "sku", "type": "string", "default": "demo-sku", "description": "要下单的商品编号"}
        ]
      },
      {
        "id": "create_user",
        "kind": "package",
        "package": "shop-test",
        "node": "create_user",
        "display_name": "创建测试用户",
        "inputs": {"name": "regression-user"}
      },
      {
        "id": "place_order",
        "kind": "package",
        "package": "shop-test",
        "node": "place_order",
        "display_name": "下单",
        "note": "超时设为 600 秒：测试环境冷启动后，第一单要 5 分钟才有响应。\n不设重试：下单不是幂等的，超时后重试会重复下单。",
        "timeout": 600,
        "inputs": {"user": "regression-user", "sku": "demo-sku", "quantity": 1}
      },
      {
        "id": "delete_user",
        "kind": "package",
        "package": "shop-test",
        "node": "delete_user",
        "display_name": "删除测试用户",
        "note": "设为 always：下单失败也要删，否则测试用户越积越多。",
        "always": true,
        "inputs": {"name": "regression-user"}
      },
      {
        "id": "spawn_report",
        "kind": "async",
        "display_name": "触发汇报",
        "params": {"user": "regression-user"}
      },
      {
        "id": "report",
        "kind": "subflow_entry",
        "name": "汇报",
        "note": "由「触发汇报」派发，把这次下单的结果发给值班同学。",
        "params": [
          {"name": "user", "type": "string", "required": true, "description": "这次下单用的测试用户名"}
        ]
      },
      {
        "id": "send_report",
        "kind": "package",
        "package": "shop-test",
        "node": "send_report",
        "display_name": "发送汇报",
        "inputs": {"channel": "oncall"}
      }
    ],
    "edges": [
      {"from": "entry", "to": "create_user", "kind": "chain"},
      {"from": "create_user", "to": "place_order", "kind": "chain"},
      {"from": "place_order", "to": "delete_user", "kind": "chain"},
      {"from": "delete_user", "to": "spawn_report", "kind": "chain"},
      {"from": "spawn_report", "to": "report", "kind": "dispatch"},
      {"from": "report", "to": "send_report", "kind": "chain"}
    ],
    "packages": {"shop-test": "0.3.0"},
    "annotations": [
      {
        "id": "annotation_1",
        "title": "造数据、下单、清理",
        "note": "三个节点合起来跑一次完整的下单。前提：测试环境里没有同名测试用户。",
        "nodes": ["create_user", "place_order", "delete_user"],
        "subflows": []
      },
      {
        "id": "annotation_2",
        "title": "汇报",
        "note": "下单链跑完后异步发汇报，汇报失败不影响下单结果。",
        "nodes": ["spawn_report"],
        "subflows": ["report"]
      }
    ]
  }
}
```

示例里的写法：除子流程入口外每个节点都有 `display_name`；`place_order` 和 `delete_user` 的配置有不明显的原因，写在 `note` 里；`annotation_1` 框起合起来做一件事的三个节点；`annotation_2` 用 `subflows` 框起整个子流程（写子流程入口节点的 ID `report`），不逐个列 `send_report`；入口参数和子流程入口参数都有 `description`。

## 直接调用接口

`sfly api` 调用上面的命令没有覆盖的接口，例如指标曲线和动作明细（节点输出、动作摘要、指标摘要有专门的命令，见上文「读结果」）。先用 `--list` 找到接口，再用 `--describe` 看它的请求和响应长什么样，不用猜。`sfly api` 把响应原样写到 stdout；stdout 是终端时先过一遍，因为响应里有客户端自己报的、没人看过的文字：响应是 JSON 的（事件流里 `data:` 的内容也一样）只把不该到终端的字符（控制字符、双向控制字符、零宽空格这类看不见的字符）写成 JSON 的转义，什么都不删，解析回来和原文一样；不是 JSON 的去掉颜色这类转义序列，别的不该到终端的字符写成 `\uXXXX`；重定向到文件或管道时一个字节都不改，给 `jq` 之类的程序用：

```text
sfly api --list 日志
sfly api --describe GET /runs/:id
sfly api GET /runs/<运行 id>
sfly api GET /tasks/<任务 id>/io
sfly api GET /tasks/<任务 id>/actions --query failed=true
sfly api GET /projects/default/runs --query status=failed --query limit=5
sfly api POST /runs/<运行 id>/cancel
```

- **运行视图里大的输入、输出、子流程实例的参数只给大小**（`sfly api GET /runs/<运行 id>`、`sfly run show --json` 都是）：单个输入或输出、单个子流程实例的参数超过 16 KiB，或者整份视图里内联的内容（每条链先放它自己的参数）合计已经超过 1 MiB 之后，`inputs`、`outputs`（和节点层的 `outputs`）是 `null`，子流程实例的 `params` 是空对象（契约只增不改，判断被省略只看 `params_omitted_bytes`），旁边的 `inputs_omitted_bytes`、`outputs_omitted_bytes`、`params_omitted_bytes` 写着存着的大小（打码之前的字节数，向上取整到 KiB；**只在内容被省略时不是 `null`**，判断是不是被省略了只看它，不要假定小的一定内联）。子流程实例的参数全文用 `sfly api GET /runs/<运行 id>/chains/<链实例 id>/params` 取，链实例 id 是运行视图里 `chains[].id`。读全文：`sfly run show <运行> --outputs --node 链:节点 --json`（节点的输出），或者 `sfly api GET /tasks/<任务 id>/io`（每一次尝试的输入和输出，任务 id 是运行视图里每次尝试的 `task_id`；节点层被省略的输出是它最后一次尝试的）。例如把运行视图里的输出换成命令：`sfly run show <运行> --outputs --json | jq '.[] | select(.node == "fetch") | .outputs'`。
  **命令行和控制面要一起升级**：旧的命令行（不认识 `outputs_omitted_bytes`）连新的控制面时，`sfly run show --outputs` 不会取全文，被省略输出的节点悄悄不在列表里，退出码 0，只有标准错误上那句版本不一致的提示；先升级命令行。
- 路径是带实际 id 的路径，不含 `/api` 前缀；`--query 名=值` 给查询参数（可以重复，也可以直接写在路径后面，`/projects/default/runs?limit=5`），`--body` 给请求体：JSON 文本，或 `@文件` 从文件读（`@-` 从标准输入读）。
- 发请求前按随 SDK 打包的路由清单校验方法、路径、查询参数和请求体；对不上时报错并列出最接近的路由，不发请求。项目里的列表和新建、按名字定位的接口在项目下（`/projects/<项目>/orchestrations`、`/projects/<项目>/runs`、`/projects/<项目>/dashboard`、`/projects/<项目>/agents`、`/projects/<项目>/packages`、`/projects/<项目>/feishu-bots`）：写成旧路径（例如 `sfly api GET /agents`、`sfly api GET /runs`）时报 `route_moved`，写明新路径（`/projects/default/agents`，项目取 `SFLY_PROJECT`，默认 `default`；旧的 `POST /packages?project=public` 写成 `POST /projects/public/packages`）。上传节点包的接口会被拒绝，上传用 `sfly publish`。
- `sfly api --list [关键字…]` 列出全部接口：方法、路径、种类（普通、SSE、下载、上传）、效果、一句话说明和参数（带 `*` 的必填）；后面的关键字筛选接口（要同时出现在「方法 路径 说明」里，可以按用途找，例如 `输出`、`日志`、`产物`、`预设`、`取消`），加 `--json` 看匹配接口完整的 JSON Schema。
- 效果列写明接口会不会改东西：**只读**的接口不改变场景、运行等任何内容，可以放心试（只在访问日志里留个记录这类没有影响的痕迹也算只读）；**有副作用**的接口会改东西（触发、取消、保存、删除、替换，或者对外发消息、让 Agent 更新），调用之前先确认是不是你要的，别人的东西留给他们自己。有副作用的接口在括号里写明它新建了什么（例如「有副作用（新建运行）」）或是删除、归档（「有副作用（删除或归档）」）。`GET` 的接口一定是只读。
- `sfly api --describe <METHOD> <路径>` 说明一个接口：一句话说明、种类、效果、作用在哪类资源上（场景、运行、任务、节点包、Agent、飞书机器人、系统）和用哪个参数指向具体的那一个、新建了什么或是不是删除归档、怎么调用、请求的路径参数、查询参数和请求体、成功响应的字段（SSE 是每个事件的字段，带 `*` 的字段一定有；字段后面的「— …」是它的含义，请求的字段都有，响应只写到顶层字段、没有注释的字段只有类型），以及清单表达不了、只由控制面校验的约束。路径可以写成 `--list` 里的模板（`/runs/:id`），也可以带实际的 id。字段只列到第 3 层，加 `--json` 看完整的 JSON Schema。
- 响应原样写到 stdout：普通接口是 JSON，下载接口是文件内容（可以重定向到文件），SSE 读到 `--timeout 秒`（默认 30）或连接结束为止。控制面返回错误时，错误码、说明和 details 写到 stderr，退出码 2。

## 联调

用命令行联调的步骤（复制场景并写明副本的用途、改成开发版本和本机 Agent、运行并按退出码和摘要改到成功）见 [联调](integration.md) 的「用命令行联调」；AI 编程助手按 `sfly-platform` skill 自己做完这些步骤。
