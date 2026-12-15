# 本地调试

本地调试在开发机上直接执行节点，不经过控制面和 sfly Agent，几秒钟就能验证节点逻辑。单元测试（`sfly.testing`）和 `sfly debug` 都用和 Agent 相同的执行器：参数校验、输出限制、日志、指标、产物和取消的行为都和在 Agent 上一致，本地通过的节点在 Agent 上也能跑。

下面的命令都在节点包目录（`sfly init` 创建的目录）里运行。

## 检查与单元测试

```sh
uv run ruff format
uv run ruff check
uv run pytest
```

单元测试用 `sfly.testing.run_node` 执行节点，拿到输出、日志、进度、指标、产物、`ctx.notify` 要发的通知和 `ctx.action`、`ctx.mark` 记录的动作与标记，也能模拟取消，写法见 [开发节点（SDK 参考）](sdk-reference.md) 的「sfly.testing」一节和示例节点包里的 `tests/test_example.py`。每个节点至少测一条成功路径和一条失败路径。

## `sfly debug`

用真实的参数执行一个节点：

```sh
uv run sfly debug countdown --params '{"name": "世界"}'
```

- 第一个参数是节点名（`@node` 的 `name`，默认是函数名）；`--params` 是输入，一个 JSON 对象，按类型注解校验。输入很大时（例如汇总节点要读的一份运行状态）写成文件：`--params @input.json`（`@-` 读标准输入）。一次真实运行的状态用 `sfly run show <运行> --state` 取到，放进输入文件里，见 [开发节点（SDK 参考）](sdk-reference.md) 的「运行状态」类型的输入。
- 日志实时打印到标准错误（时间、级别、来源、消息）。`ctx.notify` 不真的发送，同样实时打印一行：要发给哪个飞书机器人、请求体是什么。`ctx.action`、`ctx.mark` 记录的动作和标记也和日志一起按写入的先后打印（不按事件里的时间戳排；同一批读到的行，时间戳不保证不减，相邻几行的时间可能略有倒退）：每个动作开始一行、结束一行（结果和耗时），每个标记一行。
- 结束后在标准输出打印输出值（`输出：` 后面的 JSON）、指标汇总表（每个序列一行：次数、最后值、最小值、最大值；带标签的指标在指标名后面跟标签值，例如 `conn{host=a,port=80}`）和运行目录。
- 每次运行一个新目录 `.sfly/runs/<时间>-<节点>/`：产物在 `artifacts/` 下，还有标准输出、标准错误的副本（`stdout.log`、`stderr.log`）。日志、进度和指标经命名管道 `events.fifo` 实时读取，不另存文件。`.sfly/` 已被 git 忽略。

失败路径也要跑一次。节点抛出异常时，traceback（从节点代码开始，没有执行器的帧）作为标准错误的日志打在前面；最后打印 `节点失败：`、失败原因、一行 `出错位置：模块.函数 第 N 行`（节点代码里抛出的那一行，不用翻堆栈）和「堆栈见上面的日志（标准错误）」，traceback 不再打第二遍，退出码 1：

```sh
uv run sfly debug countdown --params '{"name": "世界", "steps": 0}'
```

| 退出码 | 含义 |
|---|---|
| 0 | 成功 |
| 1 | 节点失败（抛出异常、输出不合法） |
| 2 | 参数不合法（包括输入里有节点没有声明的名字）或找不到节点，节点没有执行 |
| 130 | 按 Ctrl-C 取消 |

### `--json`

给脚本和 AI 编程助手用：加上 `--json`，标准输出只有一行 JSON，日志、进度和提示仍写到标准错误。一次给出整次运行的结果：

```json
{"status": "failed", "run_dir": ".sfly/runs/2026-12-15-10-00-00-countdown", "outputs": null, "outputs_file": null, "error": {"kind": "node_error", "type": "RuntimeError", "message": "倒计时失败：steps 为 0", "location": "example.countdown 第 12 行", "traceback": "…", "traceback_truncated": false, "traceback_file": null}, "metrics": [{"name": "orders", "labels": {"conn": "a"}, "kind": "counter", "count": 3, "last": 3, "min": 0, "max": 3}], "actions": {"count": 3, "marks": 0, "failed": 1, "failed_actions": [{"id": 4, "name": "下单", "reason": "拒单：余额不足", "duration_ms": 12}]}, "artifacts": [{"name": "report", "size": 120, "path": ".sfly/runs/2026-12-15-10-00-00-countdown/artifacts/report"}], "logs": {"count": 8, "stdout": ".sfly/runs/2026-12-15-10-00-00-countdown/stdout.log", "stderr": ".sfly/runs/2026-12-15-10-00-00-countdown/stderr.log"}}
```

- `status` 是 `success`、`failed` 或 `cancelled`；失败和被取消时 `error` 给出错误的 `kind`、异常的 `type`、`message`、出错位置 `location` 和完整堆栈 `traceback`，成功时为 null。被取消（退出码 130）也是结果文档，不是错误文档。
- 节点的输出不超过 64 KiB 时内联在 `outputs`；更大的不内联：`outputs` 为 null，`outputs_file` 给出完整结果的路径、大小和读法（输出值在那个文件的 `outputs` 键下）。失败堆栈超过 64 KiB 时同样不内联：`traceback` 为 null、`traceback_truncated` 为 true，`traceback_file` 指向完整的堆栈（`stderr.log`）。
- 指标每个序列（指标名加标签）一行：`count` 是上报次数，`last`、`min`、`max` 是最后值、最小值、最大值；不是有限数（NaN、无穷）时给 null。动作给数量 `count`、标记数 `marks`、失败数 `failed`，以及有明细的失败动作的 `id`、名称、原因和耗时；明细有上限（每种名称 5 万个、合计 10 万个），超过以后只计数，`failed_actions` 可能比 `failed` 短，但 `count`、`marks`、`failed` 仍是准确的总数。
- 产物给名称、大小和路径；日志给条数和 `stdout.log`、`stderr.log` 的位置。
- 退出码和文本时相同（见上表）。还没开始执行就结束的情况（参数不合法、找不到节点、扫描节点包失败）标准输出是错误文档 `{"error": {"code": …, "message": …, "next": …}}`，`code` 是 `invalid_arguments` 或 `scan_failed`，`next` 给出可以执行的命令。

## 取消

运行中按 Ctrl-C，按平台的取消流程取消：节点里抛出 `sfly.Cancelled`，`finally` 里的清理代码照常执行，宽限期（默认 10 秒，`--grace` 修改）过后强制杀掉进程树；再按一次 Ctrl-C 立即杀掉。节点结束后结果已经确定，打印结果期间的 Ctrl-C 会被忽略，退出码按结果给出。用一个跑得久的参数验证清理代码：

```sh
uv run sfly debug countdown --params '{"name": "世界", "steps": 100, "interval": 1}'
```

看到 `开始倒计时` 后按 Ctrl-C：日志里接着出现 `倒计时结束`（写在示例节点的 `finally` 里）和一行 INFO `任务被终止（SIGTERM），执行到 … 第 N 行`，最后打印 `已取消：`，退出码 130。被取消不是节点出错，日志里没有 ERROR 级的堆栈；这和在 Agent 上被取消、超时、被停止子流程节点停止时一样。

本地调试通过后，到本机 Agent 上 [联调](integration.md)。
