---
name: verify-task-dispatch
description: 用 TLA+ 模型检查器 TLC 穷举检查 sfly 控制面与 Agent 之间的任务派发协议：派发、TaskStarted、结果与 Ack、心跳续约、租约过期以 agent_lost 重试并强制取消旧尝试、断线重连时 Hello/Welcome 的继续或放弃。改动 apps/server/src/engine/dispatch-protocol.ts 的派发、结果、心跳、租约、重连逻辑，engine.ts 的重试与 #step，agent/src/ 下 handshake.rs、main_loop.rs、serve.rs、runtime.rs、ledger.rs，或者 proto/sfly/agent/v1/agent.proto 的这些消息时使用：确认同一个节点的两次尝试不会同时在 Agent 上执行、槽位不会被超用、一个节点不会接受两次成功。
---

# 验证任务派发协议

## 承诺

控制面重新执行一个节点时（重试一个新尝试），Agent 上这个节点较早的尝试要么已经结束，要么已经被告知停止。被打破时同一个节点的代码在同一台 Agent 上同时跑两份，副作用做两遍，旧的那份一直跑到自己结束（最长一个节点超时）；Agent 实际执行的任务数也会超过槽位。

模型检查的是这几条（`scripts/verify-dispatch/model/TaskDispatch.tla` 末尾）：

| 不变式 | 白话 |
|---|---|
| `NoUnstoppedDuplicate` | 较新的尝试已经启动执行器时，较早的尝试要么已结束，要么已被告知停止（`Ledger::cancel`；Welcome 放弃的是 `Ledger::abandon`） |
| `SlotBound` | 没被告知停止的任务（安装中和执行中都算）不超过 Agent 的槽位 |
| `AssignOnlyWhenReady` | 只派发给已准备好环境、进入收发循环的 Agent（#219）：租约不算进准备环境的时间 |
| `AtMostOneSuccess` | 一个节点最多一次尝试被记为 `success` |
| `SuccessWasRun` | 被记为 `success` 的尝试确实在 Agent 上执行成功了 |
| `ReleasedLeftHand` | 控制面记为已离开 Agent 之手的尝试（#505，`apps/server/src/engine/released.ts`）不在 Agent 上安装或执行：它之后不会再产生上报，运行的加密副本可以删 |
| `NoLeaseExpiryWhilePreparing` | Agent 重连后准备环境期间（已发 Welcome、还没收到之后的第一次心跳）不因租约过期判丢（#1020）：准备多久不受心跳时序约束 |
| `DroppedResultNotResent` | Agent 丢掉、不再重发的结果（收到 Nack，或重发次数到了上限，`Ledger::nack` / `Ledger::resend`）不会再次送到控制面（#1231）：活锁有界，任务由控制面判 `agent_lost` 后按 `retries` 重跑 |

## 什么时候跑

先看改动是不是碰了模型管的那几段（换成你正在核对的基线提交）：

```sh
git diff --stat 879c61104a1a2821eee26732081c74031745b610 -- \
  apps/server/src/engine/engine.ts apps/server/src/engine/dispatch-protocol.ts \
  apps/server/src/engine/failures.ts apps/server/src/engine/step.ts \
  apps/server/src/engine/foreign-agent-tasks.ts apps/server/src/engine/released.ts \
  apps/server/src/engine/nack.ts apps/server/src/engine/result-rejection.ts \
  apps/server/src/agents/agent-hub.ts apps/server/src/agents/agent-auth.ts \
  apps/server/src/agents/dispatch-gate.ts \
  apps/server/src/gateway/agent-gateway.ts apps/server/src/gateway/session-keepalive.ts \
  packages/schema/src/http/runs.ts \
  agent/src/lib.rs agent/src/handshake.rs agent/src/main_loop.rs agent/src/serve.rs \
  agent/src/runtime.rs agent/src/ledger.rs agent/src/executor.rs agent/src/artifacts.rs \
  proto/sfly/agent/v1/agent.proto
```

- **没有输出**：不用跑。
- **改动落在下面覆盖表里的函数上**：按表重新核对模型，然后跑 `pnpm verify:dispatch`。
- **只改了这些文件里的其它部分**（日志、指标、安装、UI 字段、注释）：模型不用改，仍跑一次 `pnpm verify:dispatch` 确认没被顺手改坏。

## 跑

```sh
pnpm verify:dispatch           # 三个配置 + 变异体，大部分是 SlowDelivery；墙钟随状态数和机器负载变化
pnpm verify:dispatch:mutants   # 只跑变异体，约 5 秒；确认每条性质仍然能失败
```

- 缺 Java 21 时脚本用 mise 装 Temurin 21；缺 tla2tools 时下载 1.8.0 到 `~/.cache/sfly-formal/` 并校验 sha256，都不改仓库。缺 mise / curl 或想用已有的 Java，脚本会打印具体怎么补（`SFLY_JAVA=/path/to/java`）。
- 完整输出和反例按时间写到 `~/.local/state/sfly-formal/<时间>/`；`SFLY_FORMAL_OUT` 可指定位置。
- 三个配置是同一个模型、不同的时序假设：

| 配置 | 假设 | 期望（状态数） |
|---|---|---|
| `scripts/verify-dispatch/model/Safe.cfg` | 心跳不迟到，投递及时 | 无违例，约 208 万 |
| `scripts/verify-dispatch/model/LateHeartbeats.cfg` | 连接正常时租约也可能过期 | 无违例，约 2181 万 |
| `scripts/verify-dispatch/model/SlowDelivery.cfg` | 消息可能晚于两个心跳周期才被处理 | 无违例，约 3060 万 |

两个时序假设的定义在 `scripts/verify-dispatch/model/TaskDispatch.tla` 开头：`LateHeartbeats = FALSE` 是「心跳总能在 30 秒租约内被控制面处理」，`PromptDelivery = TRUE` 是「两边都在一个心跳间隔（10 秒）内处理完对方的消息，上一条心跳没被处理时不会发下一条」。判断一条反例是不是真问题时按这两条对照。

## 读结果

- `ok`：和记录一致。
- `DIFF`：结果变了，反例文件在输出里。按反例逐步对照覆盖表里的代码，判断是哪一种：
  - **真问题**：每一步在代码里都能发生，且没有违背上面的时序假设。如实记录，附上用代码术语讲的步骤，不要改模型让它通过，也不要擅自改产品代码。
  - **建模错误**：某一步在代码里不可能发生（比如两个动作在代码里在同一个事务里）。修正模型，在动作注释里写明代码依据，再跑一遍 `pnpm verify:dispatch`。
  - **发现被修好了**（期望违例的配置变成 `pass`）：确认修复已映射进模型，把 `check.sh` 里的期望改成 `pass`。
- `ERROR`：工具或模型语法出错。缺 Java 或 jar 时 `tlc.sh` 已经写了怎么补；否则先看日志最后几行。

TLC 的原始输出是 `Error: Invariant X is violated.` 加一串 `State 1 … State N`，每个状态前写着动作名（如 `<Dispatch(1) …>`），对照覆盖表翻译成代码里的步骤。要把反例讲成白话步骤，请用户运行 pstack 的 `/statechart`（只能由用户手动启动）。

## 覆盖表：模型动作 → 代码

| 模型里的动作 | 代码 |
|---|---|
| `Dispatch` | `dispatch-protocol.ts` `DispatchProtocol.dispatch`（只派给 `AgentConnection.ready` 的连接）、`#prepareAssign`（派发即设租约）；连接能不能接新任务、空闲槽位在 `agents/dispatch-gate.ts` `connectionBlock`、`freeSlots`；派什么由 `#assignContent`、`assign-content.ts` 回答，准备内容出错时任务以 `config_error` 失败、不重试 |
| `CPRecv` 的 started / result / hb | `dispatch-protocol.ts` `onMessage`（result 在同一步里 `released.ts` `Releases.acked`，hb 在 `Releases.heartbeat`）、`#started`、`#applyResult`（经 `#resultTask` 只接受在 Agent 手上、尝试序号一致的任务）、`#heartbeat`、`renewHeld`、`MissedHeartbeats`、`agentLost`；hb 经 `agents/agent-hub.ts` `AgentConnection.heartbeat` 把连接记为 `ready`，第一次时 `#step` 提交后为这台 Agent 派发 |
| `CPNack` | `dispatch-protocol.ts` `onMessage` result 分支的兜底 catch：结果写不进数据库、`#rejectResult` 以失败记下也写不进去时，`result-rejection.ts` `classifyResultError` 判为永久（结果本身不合规）才由 `nack.ts` `sendNack` 回 Nack（#1231）。判为暂时的（数据库暂时不可用、租约刚过期但可重试）照常抛出、关流，Agent 重连后重发，就是 `Disconnect` |
| `CPDropNonResult` | `dispatch-protocol.ts` `onMessage`：started 和心跳没有处理时流不关闭、Agent 不重发；结果没有处理时流关闭、Agent 重发，是 `Disconnect` |
| `FailAll` | `engine.ts` `#failTask` 的重试分支（`dispatch-protocol.ts` 经 `ChainDriver.failTask` 调它）；`failures.ts` `shouldRetry` |
| `LeaseExpire` | `dispatch-protocol.ts` `expireTasks`（准备环境中的连接手上的任务跳过，#1020）、`agentLost`；`engine.ts` `#step`（提交后先跑 `afterCommit`，再发取消 `DispatchProtocol.sendCancel`，再派发）；`step.ts`；`agent-hub.ts` `connection`（只返回已推送 Welcome 的连接，即 `CPConnected`） |
| `CPOnline` | `dispatch-protocol.ts` `onOnline`（`released.ts` `Releases.hello`：放弃的记 `abandoned_at`，派发过、Hello 里没列出的记 `released_at`；dispositions、`renewHeld` 不带 suspects、`#heartbeats.reset`）；Welcome 里和调度无关的部分来自 `agents/agent-environment.ts`，不在模型里；这时还没推送 Welcome，`agentLost` 记下的取消不发出 |
| `Disconnect` | `agent-hub.ts` `detach`；来源：Agent 一侧断线；`attach` 顶掉同名旧连接（`old?.close()`）；停用 Agent、吊销凭据（`setDisabled`、`closeByCredentials`）；控制面保活探测失败的会话销毁（`gateway/session-keepalive.ts`）；`gateway/agent-gateway.ts` 接收循环看到连接已关、或消息超过上限时退出。重连是新的 `AgentConnection`，`ready` 清除 |
| `OnAgent` | `packages/schema/src/http/runs.ts` `ON_AGENT_STATUSES` |
| `AgentConnect` | `agent/src/main_loop.rs` `run()` 循环、`agent/src/ledger.rs` `Ledger::hello`（持一次锁把待发的结果收为待 Ack、列出 `State::on_hand`） |
| `AgentWelcome` | `main_loop.rs` `run()` 里准备环境之后处理 `welcome.dispositions` 的 ABANDON（`Ledger::abandon`）；`serve.rs` `serve()` 开头重发待 Ack 的结果（`Ledger::resend`，每发一条给次数加一，到了 `MAX_RESULT_SENDS` 的从台账删掉、不再重发，`serve()` 为它打 `result send limit:` 日志，#1231）、立即发一次心跳（`Ledger::held`） |
| `AgentRecv` | `serve.rs` `serve()` 的 Assign（`Ledger::accept`）、Cancel（`Ledger::cancel`；另有不来自协议的调用方：超时收尾时 `run_task` 的 `wind_down`，#656，不算进 `stopSig`）、Ack（`Runtime::acked` → `Ledger::ack`）、Nack（`Ledger::nack`：只对待 Ack 的结果生效，从台账删掉、之后不再重发，打 `result rejected:` 日志；#1231）分支。旧 Agent 没见过 Nack 这类新消息时按未知消息丢弃，不崩（`serve.rs` 的未知消息测试） |
| `AgentStart` | `runtime.rs` `Runtime::run_task` → `start_task` → `Ledger::started`；`agent/src/executor.rs` 发 `TaskStarted` |
| `AgentFinish` | `runtime.rs` `Runtime::run_task`：执行器结束后经 `agent/src/artifacts.rs` `Uploader::finish`、`upload_all` 上传产物并定下最终结果（只会把成功换成不成功），末尾 `Ledger::finish`（执行中换成结果待发；被放弃的任务的结果在这里丢弃）、`Ledger::cancel`。被告知停止的尝试也可能报成功（取消在执行器退出之后、开始上传之前到） |
| `AgentSendResult` / `AgentHeartbeat` | `serve.rs` `serve()` 的 `ledger.next_result`（`Ledger::next_result`）与 `heartbeat.tick` 分支（`Ledger::held`） |
| `AgentReplaceResult` | `main_loop.rs` `run()` 里 `serve()` 因消息超过上限（`resource_exhausted`）结束后、重连之前调 `Ledger::replace_results_over`（#723）：待发或待 Ack 里整条超过上限的结果换成 `node_error` 失败。模型里没有大小，断线后任何一条成功的结果都可能被换成失败；反过来是错的，变异体 `replace-fail-to-success` 守着 |
| 消息定义 | `proto/sfly/agent/v1/agent.proto` 的 Hello、Welcome、TaskAction、AssignTask、CancelTask、TaskResult、Heartbeat、Ack、Nack |

Agent 一侧「手上的任务」只有一个定义：`Ledger::held`（台账里的全部，不论阶段），模型里是 `Hand` 和 `HandStarted`；Hello 和每次心跳都按它列出，每个任务的 `started` 是真实的值。`started` 的准确度只由 `agent/src/ledger/tests.rs` 的单元测试守着，没有性质覆盖。

## 有意改动协议时

1. 改代码的同时修改模型里对应的动作（看覆盖表），动作注释里写上新的代码位置。
2. 新增的行为如果能破坏上面的承诺，就往 `mutants.sh` 加一个变异体：模型里对应检查的那一行原文、改坏后的样子、期望抓到它的不变式。
3. 跑 `pnpm verify:dispatch`，退出码 0（或者把新的发现记进来）。
4. 读完 diff、确认模型描述的就是新提交上的代码之后，才把覆盖表开头的基线提交换成新提交号。只跑通检查、没核对代码，不要移动它。

## 范围

模型是单个 Agent、单个包节点、`retries = 2`（3 次尝试）、1 个槽位、每个方向最多 3 条在途消息，断线和重连次数不限。下面这些不在模型里，出现反例时先确认是不是掉进了这些缝隙：

- 多个节点或多个运行共享槽位。只有一个节点时同一时刻最多一个尝试在排队，`dispatch` 里按 `slots` 计数这处没被验证；`SlotBound` 守的是「Hello 要上报安装中的任务」和「放弃的任务要杀掉」。
- 运行取消、停止子流程节点（`docs/SEMANTICS.md §4.1`）、立即更新（以 `agent_lost` 结束手上的任务）、自更新排空、版本不一致时不派发。`agent_lost` 的强制取消在模型里，但不区分优雅取消和强制取消。
- `apps/server/src/gateway/probe-timing.ts`（#730 的保活探测时机）：保活探测只是又一个 `Disconnect` 来源，不碰任务和租约，改它不用动模型。探测的间隔和超时在 `session-keepalive.ts`（`KEEPALIVE_INTERVAL_MS`、`KEEPALIVE_TIMEOUT_MS`）。
- 控制面重启（`extendForRecovery`、`foreign-agent-tasks.ts` `failForeignAgentTasks`）、多个控制面连接同一个 Agent。
- 失败类型的区别与结果拒收：模型里所有失败都按 `retries` 重试；`env_error`、`config_error`（含派发内容准备出错、排队超时写得不合格）不重试，只会让重试更少。结果写不进数据库时按 `node_error` 失败（#207）也没建模。哪些数据库错误算永久、哪些算暂时（`result-rejection.ts` `classifyResultError`、`nack.ts` `sendNack`）不在模型里：`CPNack` 只表达永久那一支的效果（结果被拒、Agent 丢掉它、之后交给 `agent_lost` 重跑），暂时那一支是 `Disconnect` 加 `AgentWelcome` 的 `giveUp`。重发次数也不数（`MAX_RESULT_SENDS = 10` 在 `ledger.rs`），`giveUp` 取「要重发的结果」的任意子集作为上界，`giveUp = {}` 就是这次都没到上限。
- 认身份（Agent 凭据、停用、任务凭据、连接的项目；#848 起不再接受共享令牌和不带凭据的连接）、最低支持版本、Hello 不带时钟读数：只决定这次 Hello 连不连得上，不碰任务和租约，等价于一次没发生的 `AgentConnect`。被拒绝后 Agent 不退出、退避重连，台账留在内存里，就是 `Disconnect` 之后的状态。
- 能力端口的票据（#504）、`PeerKeys`：只用于 Agent 间调用，不回 Ack、不续租约、不改任务状态。
- 结果内容的上界（#728）、产物上传失败、上传期间到的取消：只会把成功变成不成功，`AgentFinish` 已经包含。
- 同名新连接顶掉旧连接时，旧连接上已经读出、在等引擎锁的消息可能在新连接 `onOnline` 之后才处理。模型清空在途消息，没有表达这种跨连接迟到；逐条推过不破坏前五条性质，`ReleasedLeftHand` 由代码里 `hub.connection(name) === conn` 的判断保证。
- 「结果已交出、还没发出」的任务被 Hello 或心跳漏报（#132）：只会多一次 `agent_lost`、多重试一次。漏报安装或执行中的任务不一样，`SlotBound` 会抓到（变异体 `hello-omits-installing`）。
- 动作摘要、日志、TaskStarted 走遥测通道：不回 Ack、不续租约、不改任务状态。

两个时序假设同时不成立（`LateHeartbeats = TRUE` 且 `PromptDelivery = FALSE`）没有放进 `check.sh`（#408 时穷举过一次，五条性质都成立；`ReleasedLeftHand` 是 #505 加的，没在这个组合下跑过）。失败路径不引入新的协议状态。

## 基线提交

**`879c61104a1a2821eee26732081c74031745b610`**

它比表里的文件名旧：此后的纯搬动没有移动它——#455 第 3 项把派发、租约从 `engine.ts`、`leases.ts` 搬到 `dispatch-protocol.ts`（函数体只把引擎内部调用换成经 `ChainDriver`），#844 把 `agent/src/lib.rs` 拆成 `handshake.rs`、`runtime.rs`、`main_loop.rs`、`serve.rs`（一行没改）。要和基线比对时，新文件里的同名函数对着基线提交上的 `engine.ts`、`leases.ts`、`lib.rs` 看。

之后核对过、没有移动基线的改动：#492、#638、#719、#436（认身份）、#449、#503（`#prepareAssign` 里多一次只读查询或同一个事务里失败，没有新消息和状态转移）、#505（加 `ReleasedLeftHand` 和三个变异体）、#723、#728（加 `AgentReplaceResult` 和 `replace-fail-to-success`）、#730（保活探测只是又一个 `Disconnect` 来源）、#1020（加 `NoLeaseExpiryWhilePreparing` 和 `lease-expires-while-preparing`）、#862（删除加密副本改到另起事务，只是时机）、#1231（加 `Nack` 消息、`CPNack`、`AgentRecv` 的 nack、`AgentWelcome` 的 giveUp、`DroppedResultNotResent` 和 `nack-keeps-result`、`giveup-keeps-result`）。每次都没有违例，当前 15 个变异体都被抓到。

扩大范围（比如加第二个节点覆盖 `dispatch` 的槽位计数）时状态数会大幅增长：改完确认 `pnpm verify:dispatch` 没有明显超过两分钟，否则缩小 `MaxAttempt` 或 `MaxInFlight`，并在「范围」里写清楚。

墙钟主要由状态数决定，机器负载也很吃时间。#1231 加了 `Nack`/`giveUp` 后状态数多了约四成（`Safe` 122 万 → 208 万、`SlowDelivery` 2170 万 → 3060 万）；同一台正开着别的任务的机器（load average 30 以上）上，基线 `SlowDelivery` 要 8 分 20 秒，新模型要 15 分钟，所以没有缩小 `MaxAttempt`/`MaxInFlight`——这两个直接决定 `retries = 2` 和每个方向多条在途消息的覆盖，缩小会削弱「同一次尝试不会被两次接受」这类性质。安静机器上按状态数换算仍然只是几分钟。
