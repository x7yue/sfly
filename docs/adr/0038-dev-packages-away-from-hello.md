# 开发包清单不再放在 Hello 里（#1215）

## Context

Agent 连接控制面的第一条消息（Hello）里带着以开发模式（`sfly dev`）加载的节点包清单：包名、源码目录和整份元信息。这些字段从 #19 起就在 Hello 里，之后 InstallStatus 也会带上它们（`sfly dev` 加载、卸载时实时上报）。

Hello 有一条独有的、比其它消息都小的上限：握手那一条消息最多 1 MiB（`AGENT_HANDSHAKE_MAX_BYTES`，#724），而且它已经是部署能设的最大值（`agent-gateway.ts:171` 的 `1024 * 1024`）。握手之后的消息上限是 80 MiB（`AGENT_MESSAGE_MAX_BYTES`，#717）。也就是说，链路上最小的那条上限，挂着一个常规消息里最大的非必需负载：开发包清单只是这台机器上本地开发时的状态，和连接、认证、任务续约都无关；元信息是节点包的完整声明（每个节点的输入、输出、默认图表），一台机器上跑几个开发包，几十 KiB 到几百 KiB 很常见，再加上 Hello 里同时还有已安装节点包、能力、运行中任务。

两套配额也不匹配：网关对单个字段的名额（`field-quota.ts` 的 `AGGREGATE_LIMITS`）给整份开发包清单 4096 项、文字 8 MiB、解析 8 MiB（`PACKAGE_TEXT_BUDGET`、`PACKAGE_PARSE_BUDGET`），单独看都在 Hello 的 1 MiB 之内，合起来却对不上：一份按字段名额完全合法的 Hello，可以远远超过握手那一条的上限。超了只能拒绝这次握手，Agent 连不上，连它已经装在共享 venv 里的包也没法上报（Hello 是唯一入口）。而且这些限都在握手链路上，任何一项放宽都要同时看这两套数字。

## Decision

**Agent 不再在 Hello 里填开发包清单，改为在 Welcome 之后单独发一条 `DevPackages`。**

- **协议**：`Welcome` 加一个布尔 `report_dev_packages = 14`（`Welcome` 原用 1..13，14 空着）；`AgentMessage.oneof body` 加 `DevPackages dev_packages = 12`（原用 1..11，12 空着），消息体是 `repeated DevPackage packages`，整份替换控制面存着的清单。空列表表示「确实没有加载任何开发包」，与「没有上报过」不同。
- **谁决定发不发**：只有 Welcome 里给过 `report_dev_packages` 的连接才发。旧控制面不带这个字段（false），新 Agent 连旧控制面时就不发 `DevPackages`，天然兼容。Agent 要记住本次连接里控制面给过这个位；之后名单变了（例如重新运行 `sfly dev`）才重报，不是每条心跳都发。
- **三态**：库里的开发包清单有三种状态——**缺键（从未收到过任何一次上报，未知）**、**`[]`（收到过上报，确实没有）**、**非空（收到过，是这份清单）**。未知不等于「没有加载」：未知的在线 Agent 在派发前的 `dev_package_not_loaded` 检查里和离线的一样放行（不拦），界面上显示为未知；已知为空才拦。这个三态写进 API 的 `AgentView.dev_packages`（`null` 表示未知）。
- **跨连接存活**：开发包清单存在 Agent 记录上，不在连接上；断开不改它，不因为断线改回未知。新鲜度靠三件事：每条连接 Welcome 都会重新请求一次；`.dev/` 变了会重报；控制面在收到上报时记下 `dev_packages_reported_at`（`agents.info` 里的时间戳），界面写「快照是多久前的」。区分「上报中断」用「在线但时间戳超过若干个采集周期」，与断线无关。
- **配额两侧都留着**：`field-quota.ts` 里 `Hello.dev_packages` 的名额不删——旧 Agent 还在填，删了就是旧 Agent 的数据裸奔进库；`DevPackages.packages` 加一条同额度的名额（4096 项、`keepFirst`），`storable.ts` 两路走同一套清洗（`DevPackage` 的名字、来源、元信息）。
- **发布顺序**：第一个 PR 只做协议和控制面读侧的三态（旧 Agent 走 Hello 的路径不变、行为零变化），先验证三态没有把 `dev_package_not_loaded` 弄成误拦；第二个 PR 才让 Agent 停填 Hello 并加 `DevPackages` 消息。先上协议、后改 Agent，旧 Agent 在任何阶段都照常工作。
- **判定哪条 Agent 用新方案**（第二个 PR）：`agent_version === 控制面版本`（ADR 0014 的同一个前提：版本不一致就不派新任务）。判据要落在网关把 Hello 转成存储形式的那一步：今天那里恒定给 `dev_packages: []`，所以 `AgentHub.attach` 里「Hello 没带这个字段」的分支走不到，三态里的「未知」只落在早先写下的旧记录上。第二个 PR 让新 Agent 停填 Hello 时，这一步必须按版本条件地不写这个键，否则新 Agent 每次重连都会把清单写成 `[]`，「已知没有」和「从未上报」就再也分不开，跨连接存活也就不成立了。

## Considered Options

- **把 Hello 的上限调大**：握手那一条的上限已经是部署能设的最大值（1 MiB），而且它是唯一没有认证就能发到控制面的消息，放大它就是放大一个没有认证的连接能占用的内存。开发包清单是唯一让它撞线的东西，换个消息发最省。
- **只放宽开发包字段的名额**：两套配额不匹配的根源还在——字段名额管的是「这条消息里这个字段能有多大」，Hello 的上限管的是「这条消息能有多大」；只要清单还在 Hello 里，两者就要同时调、永远对不齐。
- **用能力（`Capability`，ADR 0019）当协议开关**：`Capability` 的语义是「其它 Agent 可以调用的操作」，不是「我认识哪种消息」；拿它当开关会让能力列表的语义变浑。
- **在 Hello 里加一个新布尔表示「我是新方案」**：正好是在要瘦身的那条消息上加东西，而且旧 Agent 永远不会填它，新 Agent 要一直带着一个只为了兼容的标志。
- **断开时把清单置回未知**：看着更「实时」，但会把设计反过来——清单本来就是跨连接存活的（`agent-hub.ts` 把 `installed_packages`、`dev_packages` 从 `ConnectionInfo` 里剔剩就是宣告这一点）。后果也现成：一台离线 Agent 的清单从已知变未知，保存场景时对它的校验直接消失，而它下次上线本来会自己报。
- **增量上报**：名单只会整份变（`sfly dev` 重跑），增量协议要多维护一套合并、去重和顺序规则，没有收益。

## Consequences

- 新 Agent 的 Hello 变小：1 MiB 的握手上限不再被开发包清单占用。旧 Agent 不受影响，控制面继续收 Hello 里的清单并按同一套名额清洗。
- 开发包清单的到达时间从「连接时」变成「连接后一小会」：Agent 收到 Welcome 才发，控制面的 Agent 列表在连接后的极短时间内可能还是上一次快照（或未知）。派发前的检查按未知放行，不会因此误拦；界面靠 `dev_packages_reported_at` 说明快照的年龄。
- `DevPackages` 是一条握手之后的消息，上限 80 MiB，和字段名额（文字 8 MiB、解析 8 MiB）自洽；不用再和 1 MiB 的握手上限对齐。
- 控制面的读侧要一直认三态：`agentDevNames`、`agentDevNodes` 回 `null` 表示未知，四个消费方（派发前检查、编辑时的候选、节点类型、指标页）各自把未知当「不知道」处理，不当「没有」。旧库里早于 #19 的 Agent 记录没有这个键，正好归入未知。
- 新控制面对旧 Agent、旧控制面对新 Agent 都照常工作：前者靠 Hello 路径，后者靠 Welcome 里没有 `report_dev_packages`、Agent 不发 `DevPackages`。

- 落地情况：这条决定已随两个 PR 合入（#1351 协议与读侧三态、#1355 Agent 改发 `DevPackages` 并让控制面按连接版本条件写）；现行实现说明见 `docs/ARCHITECTURE.md` 与 `docs/SEMANTICS.md`。
