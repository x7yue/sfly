# 开发节点（SDK 参考）

节点包里的每个节点都是一个用 `@node` 声明的 Python 函数。发布后，sfly Agent 每执行一个任务就启动一个新的 Python 进程，导入节点函数，把输入作为关键字参数传进去，把返回值作为输出。

本页是 `sfly` SDK 的完整参考，也随 SDK 打进 `sfly init` 生成的节点包目录（`.agents/skills/sfly-node-dev/reference.md`）。

## 节点包目录的结构

`sfly init` 生成的节点包目录已经符合下面的约定：

| 位置 | 内容 |
|---|---|
| `pyproject.toml` 的 `[project]` | `name`（节点包名：小写字母、数字、`-`、`_`，以字母或数字开头）、`version`、`requires-python`（默认 `>=3.10`）、`dependencies` |
| `src/<模块>/` | 节点代码；模块名是包名把 `-` 换成 `_`。也可以是 `<模块>/` 或 `<模块>.py` |
| `pyproject.toml` 的 `[tool.sfly]` | `requires-sdk`：节点包需要的 SDK 版本，例如 `>=0.0.4`；`requires-agent`：需要的 Agent 版本，用到 Agent 能力时声明（见下文） |
| `[dependency-groups] dev` | `sfly[cli]`（锁定为控制面版本）、pytest、ruff |
| `tests/` | 单元测试（`sfly.testing`） |

- `sfly build` 导入模块及其全部子模块，收集其中的 `@node`。节点名在一个节点包里不能重复。
- 依赖只写在 `[project].dependencies`（pyproject 没有声明 dependencies 时读 `requirements.txt`）。Agent 上所有节点包共用一个 venv，只写宽松的下限。
- `sfly` 不能写进 `[project].dependencies`：Agent 自带 SDK 运行时，`sfly build` 遇到它直接报错。
- Agent 上 SDK 运行时的版本就是 Agent 的版本。`requires-sdk` 声明节点包需要的 SDK 版本，`sfly build` 把它写进节点包元信息的 `requires_sdk`；没写时用构建时 SDK 的版本作为下限（`>=<版本>`），`sfly init` 生成的节点包写的是当时控制面的版本。格式是逗号分隔的比较符加数字版本号（`>=`、`>`、`<=`、`<`、`==`、`!=`、`~=`），例如 `>=0.0.4`。用到新版 SDK 才有的接口时调高它：派发到版本不满足的 Agent 时任务以 `env_error` 失败，错误信息写明需要的 SDK 版本和 Agent 的版本，提示升级 Agent。触发前检查比较的是控制面的版本（Agent 会先自更新到控制面的版本再执行任务），不满足时提示升级控制面。
- `requires-agent` 声明节点包需要的 Agent 版本，格式同 `requires-sdk`，`sfly build` 把它写进元信息的 `requires_agent`；没写时不检查。它同时约束节点所在的 Agent 和节点通过「Agent」类型的参数访问的 Agent，用到 Agent 能力（见下文「`ctx.agent()`：Agent 能力」）时声明（例如 `>=0.2.0`），见那一节的「版本」。从 SDK 0.2.0 起可用。

## `@node`

```python
from typing import Annotated, TypedDict

from sfly import Chart, Context, Doc, Metric, node


class CheckOutputs(TypedDict):
    status: Annotated[int, Doc("HTTP 状态码")]
    report: Annotated[str, Doc("检查结果的文字报告")]


@node(
    title="HTTP 检查",
    metrics=[
        Metric("latency_ms", unit="ms", description="从发出请求到收完响应的耗时"),
        Metric("requests", kind="counter", description="已发出的请求数"),
    ],
    charts=[Chart("延迟", type="line", metrics=["latency_ms"])],
    primary_metric="latency_ms",
)
def http_check(
    ctx: Context,
    url: Annotated[str, Doc("请求地址，带协议")],
    expect: Annotated[int, Doc("期望的状态码")] = 200,
) -> CheckOutputs:
    """请求一个地址，检查返回的状态码是否符合预期。

    只发一次 GET 请求，不跟随重定向。连接超时或状态码不符时失败，失败不会重试。
    """
    ...
```

`@node` 和 `@node(...)` 都可以用，装饰器不改变函数本身。只能用于模块顶层的函数。

| 参数 | 默认值 | 说明 |
|---|---|---|
| `name` | 函数名 | 节点名，场景和 `sfly debug` 用它引用节点 |
| `title` | 节点名 | 画布上显示的名称。写成说明用途的名称（例如「HTTP 检查」「重启服务并等待就绪」），不要照抄函数名或写缩写 |
| `outputs` | 从返回类型读取 | 输出键：键名列表，或 键名 → 类型注解 的字典 |
| `metrics` | 无 | 指标声明（`Metric`），最多 50 个 |
| `charts` | 无 | 图表声明（`Chart`），最多 20 张 |
| `primary_metric` | 无 | 主指标名，必须是已声明、不带标签键的指标，显示在紧凑位置 |
| `timeout` | 无 | 这个节点类型的默认超时（秒，正整数），见下面的「节点类型的默认超时」。从 SDK 0.6.0 起可用 |

### 节点类型的说明

函数的文档字符串就是节点类型的说明：`sfly build` 去掉缩进后整段写进元信息里这个节点类型的 `description`，会显示在画布上：

- 「添加节点」菜单和节点包管理页：在节点类型的标题下面显示第一段，帮人挑对节点；
- 检查器的「说明与指标」页：按纯文本显示全文，不渲染 Markdown，空行分隔的段落原样保留。

```python
@node(title="HTTP 检查")
def http_check(
    ctx: Context,
    url: Annotated[str, Doc("请求地址，带协议")],
    expect: Annotated[int, Doc("期望的状态码")] = 200,
) -> CheckOutputs:
    """请求一个地址，检查返回的状态码是否符合预期。

    只发一次 GET 请求，不跟随重定向。连接超时或状态码不符时失败，失败不会重试。
    """
```

- 按三部分写：第一段一句话说明这个节点做什么；然后写副作用：会创建什么资源，由哪个节点清理，这个节点要不要设成 always 节点，没有副作用时省略这一部分；最后写什么情况下失败。输入和输出的名字、类型画布上已经有，含义和单位写在各自的 `Doc` 里，不要在这里重复。
- 最长 4000 个 Unicode 字符（emoji 算一个），超过时 `sfly build` 报错并指出是哪个节点。没有文档字符串（或只有空白）时不写这个字段，也不报错；已发布的旧版本节点包没有说明，照旧显示。
- 控制面要先升级：节点类型的 `description` 是元信息新增的字段，旧版本的控制面严格检查元信息，会以「元信息校验失败」拒绝带文档字符串的节点包。用新版 SDK 构建、发布之前，先把控制面升级到同一个版本；Agent 把元信息当作 JSON 原样转发，不受影响。

### 节点类型的默认超时

一个阶段要跑多久，是节点类型的性质：写它的人知道它是「保持 12 小时」还是「发一次请求」，搭场景的人未必知道。在 `@node(timeout=秒)` 里声明，场景里就不用逐个节点去设：

```python
@node(title="保持连接", timeout=12 * 60 * 60)
def hold_connection(ctx: Context, host: str) -> dict:
    """保持到网关的连接 12 小时，期间每分钟发一次心跳。"""
    ...
```

- 一个节点实际用哪个超时，按这个顺序取第一个有的：**场景里这个节点写的超时 → 节点类型声明的 → 平台默认的 1 小时**。声明的是这个节点类型的上界，个别场景要缩短或延长时在节点上写超时，盖过它。
- 平台默认的 1 小时不变，是「作者什么都没说」时的兜底：卡死的节点 1 小时后被终止、释放槽位。声明了超时的节点卡死时，要等到声明的时间才会被终止，所以只给确实要跑那么久的节点类型声明，并写成它真正需要的上界。
- 超时是秒，1 到 4294967295 之间的整数（和场景里节点的超时同一个单位），不能是引用：时长取决于输入的节点，声明一个上界。`sfly build` 遇到别的值（0、负数、小数、字符串、`True`）报错并指出是哪个节点。
- 节点包锁定的是旧版本时，超时照旧：旧版本没有声明，就是场景里写的或平台默认的 1 小时；场景升级到声明了超时的版本后，没在节点上写超时的节点跟着新版本的声明走。开发版本（`sfly dev`）取节点所在 Agent 上报的声明。
- 在哪里看生效的超时：检查器的「执行」页（占位和说明写出生效的值和它从哪来）、`sfly scenario show`（节点表的「超时」列，例如 `43200（节点类型声明，秒）`、`3600（平台默认，秒）`，`--json` 里是 `timeout: {seconds, source}`）、`sfly package show`（节点类型下面的「默认超时」）。
- 用的是平台默认而超时的任务，错误信息在 Agent 报的那一行后面另起一行写：「节点和节点类型都没有设置超时，用的是平台默认的 1 小时；长时间运行的节点在 `@node(timeout=…)` 里声明，或在场景里给这个节点设超时。」节点或节点类型设了超时的不写这一句。
- 从 SDK 0.6.0 起可用。`sfly build` 默认把 `[tool.sfly]` 的 `requires-sdk` 写成构建它的 SDK 的版本，用了 `timeout` 的节点包因此要求 `>=0.6.0`：不要在 `requires-sdk` 里写比它低的版本。
- 控制面要先升级：节点类型的 `timeout` 是元信息新增的字段，旧版本的控制面严格检查元信息，会以「元信息校验失败」拒绝声明了 `timeout` 的节点包。用新版 SDK 构建、发布之前，先把控制面升级到同一个版本；没声明 `timeout` 的节点包的元信息和以前逐字相同，旧控制面照常接受。Agent 把元信息当作 JSON 原样转发，不受影响。

## 输入

函数的首个参数是任务上下文：注解为 `Context`，或名为 `ctx` 且没有注解。其余参数都是输入，按名称传入（不支持 `*args`、`**kwargs` 和仅位置参数）。`sfly build` 按类型注解生成输入的 JSON Schema，画布据此渲染参数表单。

| 注解 | 输入 |
|---|---|
| `str`、`int`、`float`、`bool` | 字符串、整数、数字、布尔值 |
| `Literal["a", "b"]`、`enum.Enum` 子类 | 取值之一（Enum 取成员的值） |
| `list[T]`、`Sequence[T]` | 数组 |
| `dict[str, T]`、`Mapping[str, T]` | 对象（键必须是 `str`） |
| TypedDict | 有固定键的对象（非 `total` 的键可选） |
| `T \| None`、`Optional[T]`、其他 `Union` | 任一成员 |
| `Annotated[T, ...]` | 同 `T`；例外是 `Doc`：它给这个输入写说明，见下文「输入的说明：`Doc`」 |
| `sfly.AgentName` | 「Agent」类型：Agent 名称（字符串），见下文 |
| `sfly.FeishuBot` | 「飞书机器人」类型：飞书机器人的名称（字符串），见下文 |
| 没有注解、`Any`、`object` | 任意 JSON 值，不校验 |

- 有默认值的参数是可选输入，默认值必须能序列化为 JSON；没有默认值的是必填输入。
- 派发任务前按 schema 校验：缺少必填输入、或声明了的输入类型不符时，任务以 `config_error` 失败，节点不会执行。
- 输入里有节点没有声明的名字（多半是参数名写错了）时，执行器在调用节点函数之前就拒绝，任务同样以 `config_error` 失败，信息里写出多出来的名字和这个节点声明的输入，例如 `节点 http_load 没有声明输入 duraton，它声明的输入有：url、duration、concurrency`。`config_error` 不按 `retries` 重试；`sfly debug`、`sfly.testing` 和在 Agent 上执行一样。有 `**kwargs` 的函数（`sfly build` 不接受这样的节点）什么名字都收。
- 场景里给节点写了没有声明的输入名，平台在更早的地方就指出来，不用等任务派发到 Agent 上：保存场景时给出警告（`input_not_declared`，仍然保存），触发前的预检阻断；警告写明节点、写错的名字、这个节点类型声明了哪些输入（按参数顺序），名字和某个声明的输入只差一两个字符（含大小写、相邻字符颠倒）时问「是不是想写 …」。`sfly build` 不接受 `**kwargs`，所以元信息里没有「接收任意输入」的节点，不会误报。锁定开发版本（`包名@dev`）的节点同样检查：用在线 Agent 上 `sfly dev` 加载时上报的元信息，只看节点派发到的 Agent：它不在线、没有加载，或者这个包的几个节点派发到的几台 Agent 上报的内容不一样时不检查（照常触发，运行时仍会拦）。节点参数改过之后要重新运行 `sfly dev`，平台才知道新的声明。
- 不支持的注解（例如自定义类）让 `sfly build` 报错。

### 输入的说明：`Doc`

```python
from typing import Annotated, TypedDict

from sfly import Context, Doc, node


class CheckOutputs(TypedDict):
    status: Annotated[int, Doc("HTTP 状态码")]


@node(title="HTTP 检查")
def http_check(
    ctx: Context,
    url: Annotated[str, Doc("请求地址，带协议")],
    expect: Annotated[int, Doc("期望的状态码")] = 200,
    verify_tls: Annotated[bool, Doc("是否校验服务端证书；自签名证书的测试环境设为 false")] = True,
) -> CheckOutputs:
    """请求一个地址，检查返回的状态码是否符合预期。

    只发一次 GET 请求，不跟随重定向。连接超时或状态码不符时失败，失败不会重试。
    """
    ...
```

用 `Annotated[类型, Doc("…")]` 给输入写说明。`sfly build` 把它写成这个输入 schema 的 `description`，画布的检查器在输入框下面显示完整的说明，节点包管理页悬停在输入的名字上也能看到，`sfly package show` 的「说明」列里也有。参数的标签仍然是参数名，说明是帮助文字。说明跟着参数走，改参数名不会丢。

- 写给搭场景的人看：这个输入是什么意思、单位是什么、怎么填。不要重复参数名和类型。
- 必须是非空字符串，首尾空白不保存，最多 500 个 Unicode 字符（不是字节）。可以换行，检查器里照样显示成多行。
- 写在参数注解的最外层，一个注解里只能有一个：可选参数写成 `Annotated[str | None, Doc("…")] = None`，不要写成 `Annotated[str, Doc("…")] | None` 或 `list[Annotated[str, Doc("…")]]`。`Annotated` 里的其他元数据照旧不起作用，`Doc` 是唯一的例外。
- 任务上下文 `ctx` 不是输入，不能写 `Doc`。
- 「Agent」类型和「飞书机器人」类型的输入也能写：`Annotated[AgentName, Doc("…")]`。
- 没写说明不报错、不警告：旧版本的节点包和没写说明的输入，在画布上照旧显示。
- `Doc` 写错时，`sfly build` 报错并指出节点和参数，例如 `节点 demo_checks.http_check 的参数 url：Doc 必须是非空字符串，收到 ''`。`sfly dev`、`sfly debug` 和 `sfly.testing.run_node` 用同一套扫描，结果一样。报错的情况：不是非空字符串、同一个注解里有两个、写在 `ctx` 上、写在 `list[...]`、`|` 等的里面、超过 500 个字符。

这个写法从 SDK 0.4.0 起可用。用到它的节点包把 `requires-sdk` 调到 `>=0.4.0`：节点运行时要从 `sfly` 导入 `Doc`，更旧的 Agent 上没有它，声明之后任务在派发前就以 `env_error` 失败并提示升级，不会运行到一半才报错。

### 「Agent」类型的输入

```python
from typing import Annotated, TypedDict

from sfly import AgentName, Context, Doc, node


class CleanOutputs(TypedDict):
    files: Annotated[list[str], Doc("清洗过的日志文件的路径")]


@node(title="清洗轮转日志")
def clean(
    ctx: Context,
    source: Annotated[AgentName, Doc("日志所在的 Agent")],
    backup: Annotated[AgentName | None, Doc("存放备份的 Agent，不填就不备份")] = None,
) -> CleanOutputs:
    """清洗另一台 Agent 上轮转出来的日志。"""
    logs = list(ctx.agent(source).files.list("/var/log/app", "app.log.*"))
    ctx.log.info("Agent %s 上有 %d 个轮转出来的日志", source, len(logs))
    ...
```

把输入参数标成 `AgentName`，表示节点会访问这台 Agent。`AgentName` 在运行时就是 `str`：节点收到的值是 Agent 名称。可以写成 `AgentName | None`（可选参数）；不能用在列表、字典或输出里，`sfly build` 会报错。一个节点最多声明 64 个 `AgentName` 输入：超过时 `sfly build` 报错，控制面也不接收这样的节点包。

这个类型从 SDK 0.2.0 起可用。用到它的节点包把 `requires-sdk` 调到 `>=0.2.0`：更旧的 Agent 上没有这个类型，声明之后任务在派发前就以 `env_error` 失败并提示升级，不会运行到一半才报错。

- `sfly build` 在输入 schema 里标记它：`{"type": "string", "x-sfly-type": "agent"}`。
- 画布的检查器里它是 Agent 下拉框，列出已注册的 Agent 及在线状态；也可以点右侧的 `{}`（插入引用）改为引用入口参数。
- 选的 Agent 必须已注册（不要求在线）：常量不是已注册的 Agent 时保存给出警告、触发前的预检阻断，并指出是哪个节点的哪个参数；引用入口参数时按触发时传入的实际值检查；值来自前面节点的输出时在派发时检查，没有注册过时任务以 `config_error` 失败。目标 Agent 不在线不阻断：节点运行时连不上它，访问它的那一步才会失败。
- 派发任务时，控制面把这些 Agent 的地址和端口随任务下发给节点所在的 Agent。节点用 `ctx.agent(名称)` 访问它们（见下文「`ctx.agent()`：Agent 能力」），不用自己处理地址。地址在派发时解析：Agent 重新注册换了地址后，之后派发的任务用新地址。
- 本地调试（`sfly debug`、`sfly.testing.run_node`）照常接受这种参数，值就是 Agent 名称，不检查它是否注册过；要访问它时把它映射到本地目录（见下文「本地调试、测试与联调」）。

### 「飞书机器人」类型的输入

```python
from typing import Annotated, TypedDict

from sfly import Context, Doc, FeishuBot, node


class StressOutputs(TypedDict):
    passed: Annotated[bool, Doc("压测是否达到目标 QPS")]


@node(title="压测接口")
def stress(
    ctx: Context,
    qps: Annotated[int, Doc("目标每秒请求数")],
    alert_bot: Annotated[FeishuBot | None, Doc("压测不达标时通知的飞书机器人")] = None,
) -> StressOutputs:
    """压测一个接口，不达标时通知飞书群。"""
    ...
```

把输入参数标成 `FeishuBot`，表示节点会通过这个飞书机器人发通知，不用把机器人的名称写死在代码里。`FeishuBot` 在运行时就是 `str`：节点收到的值是机器人的名称。可以写成 `FeishuBot | None`（可选参数）；不能用在列表、字典或输出里，`sfly build` 会报错。

这个类型从 SDK 0.3.0 起可用。用到它的节点包把 `requires-sdk` 调到 `>=0.3.0`：更旧的 Agent 上没有这个类型，声明之后任务在派发前就以 `env_error` 失败并提示升级，不会运行到一半才报错。

- `sfly build` 在输入 schema 里标记它：`{"type": "string", "x-sfly-type": "feishu_bot"}`。
- 画布的检查器里它是飞书机器人下拉框，列出「飞书机器人」页登记的机器人；也可以点右侧的 `{}`（插入引用）改为引用入口参数，触发时再决定发到哪个群。
- 选的机器人必须已登记：常量不是已登记的机器人时保存给出警告、触发前的预检阻断，并指出是哪个节点的哪个参数；引用入口参数时按触发时传入的实际值检查。值来自前面节点的输出时派发时不检查：机器人没有登记也照常派发，通知不会成为任务失败的原因。
- 派发任务时，控制面把任务通过这种参数引用的机器人名单（不重复）随任务下发。节点只能向名单里的机器人发通知（见下文「`ctx.notify`：飞书通知」）。
- 删除机器人之前，「飞书机器人」页列出引用它的场景，包含这种参数的常量值。
- 本地调试（`sfly debug`、`sfly.testing.run_node`）照常接受这种参数，值就是机器人名称，不检查它是否登记过。

### 「运行状态」类型的输入：`RunState`

汇总节点要知道前面的节点各自是成功、失败、被取消还是被跳过，失败的原因是什么：把输入参数标成 `RunState`，在场景里把它接到 `${{ run.state }}`，节点收到的就是这次运行**此刻**的状态，一个普通的字典。

```python
from sfly import Context, FeishuBot, RunState, feishu, node

RESULT = {"success": ("全部成功", "green"), "failed": ("有节点失败", "red"), "cancelled": ("已取消", "grey")}


@node(title="运行汇总")
def run_summary(ctx: Context, bot: FeishuBot, run: RunState) -> None:
    """按这次运行的结果给飞书群发一张卡片：失败的节点和失败原因，被取消时写取消的人。"""
    nodes = {n["node_id"]: n for chain in run["chains"] for n in chain["nodes"]}
    lines = [f"- 失败：{nodes[i]['display_name'] or i}：{nodes[i]['error']['headline']}" for i in run["failures"]]
    if run["cancel"]:
        lines.append(f"- 由 {run['cancel']['requested_by']} 取消")
    words, color = RESULT[run["result_so_far"]]
    ctx.notify(bot, message=feishu.card(f"{run['scenario']['name']}：{words}", "\n".join(lines) or "没有失败的节点", color))
```

场景里的写法（汇总节点放在链尾、总是执行，输入接 `${{ run.state }}`）：

```json
{ "id": "summary", "kind": "package", "package": "my-pkg", "node": "run_summary", "always": true,
  "inputs": { "bot": "${{ params.bot }}", "run": "${{ run.state }}" } }
```

`RunState` 是 `TypedDict`（类型检查器和编辑器认得每个键），运行时就是 `dict`，执行器不为它做任何转换。可以写成 `RunState | None`（可选参数）；不能用在列表、字典或输出里，`sfly build` 会报错。这个类型从 SDK 0.6.0 起可用，用到它的节点包把 `requires-sdk` 调到 `>=0.6.0`（没写时是构建时 SDK 的版本）。

- **引用写法**：只能整值引用 `${{ run.state }}`（不能引用它的字段，`${{ run.state.status }}` 保存时警告：运行状态只能整个引用，字段在节点里读），只能写在包节点的输入里；夹在文字里、写在异步任务节点的参数映射里都不行（参数映射在子流程创建时解析并按值复制，子流程里的节点拿到的会是一份过时的状态）。`sfly build` 在输入 schema 里标记 `RunState` 类型的输入（`{"type": "object", "x-sfly-type": "run_state"}`），用它检查：这种输入必填却没接、或写了别的值（字面值、别的引用）时，保存给出警告、触发前的预检阻断，警告里直接写出该填 `${{ run.state }}`；画布加这种节点时已经替你填好。接到不带标记的普通输入（例如 `json` 类型）上也允许。
- **什么时候的状态**：任务派发的那一刻，和解析别的引用在同一个事务里；重试时每次尝试各解析一次。节点执行期间它不变，解析出的值和别的输入一样记在这次尝试上，运行视图里看得到汇总节点当时拿到了什么。
- **内容**：每个链实例（主链，和已被触发的子流程实例）的状态，以及它那条链上每个节点的 `status`、`attempts`（尝试次数）、`started_at`、`ended_at`、`error`（`kind` 错误类型、`headline` 失败原因一行、`message` 异常信息不含堆栈、`message_truncated`、`location` 出错位置（`模块.函数 第 N 行`，见「出错位置」），没有时为 `None`）；运行级的 `status`（汇总节点自己还没结束，所以总是 `running`，不能用它判断结果）、`result_so_far`（到此刻为止的结果：已请求取消是 `cancelled`，否则有节点最终失败是 `failed`，否则 `success`）、`cancel`（取消请求：谁、什么时候）、`failures`（最终失败的节点的 ID，按失败的先后，第一项是第一个失败的节点）、`self`（汇总节点自己）。所有键总是存在，没有值时是 `None` 或空列表。不含节点的输入、输出、日志、动作和堆栈；要全文打开运行的链接或用 `sfly run show <运行>`、`sfly run logs <运行> --failed`。错误信息里 secret 参数的值已打码（secret 参数是入口节点上打开了「secret」开关的入口参数：值在界面和接口里显示成 `******`，日志、输出、错误信息里出现时打码，见 [运行场景](run-scenario.md) 的「运行抽屉」）。每个节点的状态怎么给（排在它前面的一定已结束，它自己是 `dispatched`，后面的是 `pending`，被跳过、被取消、被停止、超时各是什么）见 `docs/SEMANTICS.md §2.7`。
- **大小和出错**：错误信息有长度上限，整份有 256 KB 的上限：太大时从最后失败的节点起去掉错误信息（那几个节点的 `message_truncated` 为 `True`，顶层 `truncated` 为 `True`）；去掉全部错误信息之后仍然超过上限（运行里的节点特别多）时，这个节点不派发，任务以 `config_error` 失败，错误信息写明运行状态有多大、上限多少、有多少个节点，不会给你一份不全的数据。读运行状态出错时同样只是这个节点以 `config_error` 失败，不影响同一台 Agent 上别的任务。
- **secret 参数**：错误信息里的 secret 参数的值在派发那一刻按这次运行已有的 secret 参数打码；secret 参数由后建的子流程在你的节点派发之后才带进来时，你拿到的那份（`task.json`）里它不是 secret 值、没有打码，之后运行视图和运行摘要里读到的是掩码。
- **不改变调度**：引用它不让节点等任何东西。主链不等待的子流程，在汇总节点派发时可能还在进行，它之后的失败不在这份状态里；要让汇总看到某个子流程的最终结果，把汇总节点放在停止这个子流程的节点之后。
- **兜底**：汇总节点有执行不到的时候：强制取消、它自己失败或它的 Agent 掉线、主链结束之后才失败的子流程。这几种情况用场景的「运行通知」兜底（见 [飞书通知](feishu-notify.md)）。
- **单元测试和本地调试**：`sfly.testing.run_state(...)` 用简写造一份合法的状态（见下文「`sfly.testing`」）；一次真实运行的状态用 `sfly run show <运行> --state` 取下来，存成文件，放进输入里用 `sfly debug --params @文件` 喂给节点（见「`sfly debug`」）。本地调试照常接受这种参数，值就是你给的字典，不检查它是不是一次真实运行的状态。`sfly run show --state` 取到的和节点在运行里拿到的有两处不同：`self` 是 `null`（它不是哪个节点引用的，本地调试里要用 `self` 就自己填），错误信息 `message` 不截断（运行里节点拿到的最长 2000 个字符，整份有大小上限）。

## 输出

- 用 TypedDict 返回类型声明输出键和类型；或用 `@node(outputs=...)` 声明。
- 返回值必须是 dict，序列化为 JSON 后不超过 1 MB；返回 `None` 视为空对象。不满足时任务失败。
- 后续节点可以引用输出里的值；大块数据存成产物，输出里放产物引用。
- 输出里的 NUL 字符（`\x00`）保存时换成 U+FFFD（�），后续节点引用到的是替换后的值；错误信息、进度说明和指标标签也是这样（docs/SEMANTICS.md §2.5）。二进制内容存成产物。
- 输出里的数值按双精度数处理：节点写出什么数，下游节点引用到的、接口和命令行读到的就是同一个数，最后一位不会变，不需要为了对比先保留若干位小数。几种例外（docs/SEMANTICS.md §2.6）：绝对值超过 2^53 的整数按最接近的双精度数保存（`9007199254740993` 变成 `9007199254740992`），要精确的大整数输出字符串；超过 2^64 - 1 的整数，下游节点收到的是浮点数；`-0.0` 保存成 `0`，下游收到整数 `0`；整数值的小数（`3.0`）下游收到整数 `3`；`NaN`、`Infinity` 不是 JSON，任务以 `node_error` 失败，错误信息写明是哪个输出（嵌套的写成 `stats["items"][2]`）和怎么办：换成 `None`，或者换成字符串（`ctx.progress`、`ctx.notify` 的原始消息里有它们时，这一次上报被丢弃、通知不发送，各写一条 warn 日志）。

### 输出的说明：`Doc`

```python
from typing import Annotated, TypedDict

from sfly import Doc


class CheckOutputs(TypedDict):
    status: Annotated[int, Doc("HTTP 状态码")]
    body_file: Annotated[str | None, Doc("响应体保存的文件；响应没有正文时为 None")]
    elapsed_ms: float
```

输出字段也用 `Annotated[类型, Doc("…")]` 写说明，规则和输入的 `Doc` 一样（见上文「输入的说明：`Doc`」）：写在字段注解的最外层，一个注解里只能有一个，必须是非空字符串，首尾空白不保存，最多 500 个 Unicode 字符，没写不报错。`sfly build` 把它写成这个输出 schema 的 `description`。

搭场景的人在四个地方看到它：检查器「说明与指标」标签页里的「输出 | 说明」表、引用补全里这个输出的后面、节点包管理页悬停在输出的名字上，以及 `sfly package show` 输出表的「说明」列。没写说明的输出，这些地方照旧只显示名字和类型。

- 写给要引用这个输出的人看：它装的是什么、单位是什么、什么情况下是空。不要重复字段名和类型。
- `NotRequired[...]`、`Required[...]` 包在 `Annotated` 外面或里面都行：`NotRequired[Annotated[int, Doc("…")]]`。
- 用 `@node(outputs={...})` 声明输出时，字典的值也能这样写：`outputs={"rows": Annotated[int, Doc("写入的行数")]}`。键名列表的写法没有地方写说明。
- `Doc` 写错时 `sfly build` 报错并指出节点和输出，例如 `节点 demo_checks.http_check 的输出 status：Doc 必须是非空字符串，收到 ''`。`sfly dev`、`sfly debug` 用同一套扫描，结果一样（`sfly.testing.run_node` 只检查输入，不检查输出）。

和输入的 `Doc` 同一个版本（SDK 0.4.0）起可用，`requires-sdk` 的要求也一样。

## 失败

节点抛出的任何异常都让任务以 `node_error` 失败：错误消息形如 `ValueError: steps 必须大于 0，收到 0`，并附带 traceback。`node_error` 按场景里配置的重试次数重试，每次重试是一个新任务。消息里写清原因和相关参数值。

- **堆栈从节点代码开始**：执行器自己调用节点的那几帧（`sfly/runner.py`，导入节点模块时还有 Python 的导入机制）已经去掉，第一帧就是你的节点函数。只去开头连续的那几帧：异常是在 SDK 里抛出的（例如 `ctx.agent(...).files.download` 失败）时，节点代码之后的 SDK 帧保留，它们说明是哪一次调用失败；异常链（`raise ... from ...`、处理异常时又抛出的）的每一段都这样处理。
- **出错位置**：失败的错误里（运行视图和接口的 `error.location`、`sfly run show`、运行结束时的摘要、飞书运行通知的卡片、`sfly debug`、`sfly.testing` 的 `error.location`、节点收到的 `RunState` 里失败节点的 `error["location"]`）有一个 `location`，写成 `模块.函数 第 N 行`（和被终止时「执行到」那一行的写法一样），不用翻堆栈就知道改哪一行；日志里也先有一行 ERROR 级的 `出错位置：模块.函数 第 N 行`，`sfly run logs --failed` 看得到。位置是异常经过的栈里**最里面的一帧你自己的代码**（入口模块所在的包，和项目里的辅助模块）：异常从辅助模块里抛出，位置是辅助模块里那一行；异常从 SDK、Python 标准库、标准节点包 `sfly_std`（不管它装在 site-packages 里还是可编辑安装）或**第三方库**里抛出，位置是调用它的那一行节点代码（库里的位置你改不了，不是要找的地方；和被终止时不同，那里你自己的代码直接停在第三方库里写的是库里的位置）。被终止时和失败时认「节点自己的代码」用的是同一个判断（`runner.py` 的 `_is_node_code`）。有的帧没有文件（`exec` 出来的函数、冻结的 dataclass 被赋值时生成的方法），位置是调用它们的那一行节点代码；`asyncio.TaskGroup` 里的子任务抛出的异常组，位置是第一个子任务里出错的那一行（不是 `async with` 那一行）。导入节点模块时失败：导入错误，位置是写了那条 `import` 的一行；语法错误，位置是出错的模块和行（`mypkg.nodes 第 3 行`，包的 `__init__.py` 写成包名 `mypkg`），节点包装在 site-packages 里（Agent 上）和从源码目录运行（本地调试）一样。没有位置的：不是节点自己出错的失败（超时、Agent 失联、返回值不合格等）、取位置时出了错、旧版本的 Agent 或 SDK 上报的、升级之前的任务，`location` 是 `null`。

## `ctx.log`：日志

```python
ctx.log.info("检查 %s", url)            # 按 % 格式化参数，与标准库 logging 相同
ctx.log.warning("重试第 %d 次", n)       # 也可以写 ctx.log.warn
ctx.log("自定义级别", level="debug")
try:
    ...
except OSError:
    ctx.log.exception("连接失败")        # error 级别，附上当前异常的 traceback
    raise
```

- 级别：`debug`、`info`、`warn`（`warning` 等同 `warn`）、`error`。
- `print` 和子进程的输出也会进入日志：标准输出记为 info，标准错误记为 error，来源分别是 stdout / stderr；`ctx.log` 的来源是 sdk。
- 任务执行中途 Agent 机器的系统时间被改动（超过 2 秒）时，Agent 会往日志里写一行来源为 agent 的提示，写明跳变前后的时间；本地调试时没有这一行。
- 每行日志带两种时间：Agent 时间（执行任务的那台机器的系统时间，方便和被测系统自己的日志对照）和控制面时间。运行监控页的日志时间列默认显示 Agent 时间，可以切换成控制面时间；点一行在时间线上定位、框选时间范围筛选日志，用的都是控制面时间。下载的日志每行两种时间都有：`agent_time` 和 `time`（控制面时间）。同一个任务内，一行折算出的控制面时间比上一行早不到 2 秒时（断线重连后偶尔会早几毫秒，量级是一次网络往返）记成与上一行相同；早得更多说明折算出了错，保留折算出的时间。在运行监控页的时间线上没选中节点时，日志页签把多个节点的日志合并显示：图表工作区设置了节点筛选时是筛选出的节点，没有设置时是整次运行全部节点。日志按控制面时间排列（同一个任务内保持输出的先后顺序），每行标出来源节点：「子流程名 / 节点 ID #尝试序号」，主链上的节点省略子流程名，只有一次尝试的节点省略尝试序号；点来源节点名会选中这个节点，切到它的单节点日志。可以按日志级别筛选；向上滚动可以一直加载到运行开始。运行执行中时新输出实时出现，之后才开始的节点、重试和子流程也包括在内；某台 Agent 断线重连后补发的行按控制面时间插到它应在的位置，不会都堆在最下面。合并视图下的下载按钮把当前范围内整次运行的日志下载成一个合并好的 JSONL 文件（文件名 `run-<运行 ID>.log.jsonl`），行的顺序与合并视图相同，不受级别筛选影响，只包含点击下载那一刻已写入的内容。每行是一个 JSON 对象：`seq`（任务内的序号）、`time`（控制面时间）、`agent_time`（Agent 时间）、`source`、`level`、`text`，加上这一行的来源：`task_id`、`subflow`（子流程名，主链上的节点为 `null`）、`node_id`、`attempt`（第几次尝试，从 1 开始）。

## `ctx.progress`：进度

```python
ctx.progress(current, total=None, message="")
ctx.progress(3, 10, "第 3 批")
```

`current` 是当前值，`total` 是总数（未知时省略），`message` 是说明。可以频繁调用，Agent 按秒合并后上报。

`message` 是一行说明，最多显示 512 个字符：更长的由控制面截到前 511 个字符、末尾加「…」（先把 secret 值打码再截）；超过 4608 个字符时 SDK 在发出之前就截断，并写一条 warn 日志（只写一次）。要留详细内容用 `ctx.log`。

`current`、`total` 是 NaN、无穷（JSON 里没有这些值），或者大到转不成浮点数的整数（`10**400`）时，这一次上报被丢弃，任务日志里写一条 warn 日志（只写一次），和 `ctx.metric` 遇到非有限数值一样。

## `ctx.notify`：飞书通知

```python
from typing import Annotated, TypedDict

import sfly
from sfly import Context, Doc, FeishuBot, node


class StressOutputs(TypedDict):
    passed: Annotated[bool, Doc("压测是否达到目标 QPS")]


@node(title="压测接口")
def stress(
    ctx: Context,
    qps: Annotated[int, Doc("目标每秒请求数")],
    alert_bot: Annotated[FeishuBot, Doc("压测不达标时通知的飞书机器人")],
) -> StressOutputs:
    """压测一个接口，不达标时通知飞书群。"""
    p99 = 612.0  # 压测得到的延迟 99 分位（毫秒）；压测本身这里省略
    if p99 > 500:
        ctx.notify(alert_bot, f"p99 {p99} ms，超过 500 ms", at_all=True)
        ctx.notify(
            alert_bot,
            message=sfly.feishu.card("压测告警", f"**p99** {p99} ms，超过 500 ms", "red"),
        )
    ...
```

```python
ctx.notify(bot, text, *, at_all=False)   # 发文本
ctx.notify(bot, message=...)             # 发原始消息：完整的飞书请求体
sfly.feishu.card(title, markdown, color="blue")   # Markdown 卡片的请求体
```

`ctx.notify` 给飞书机器人 `bot` 发一条消息，调用后立即返回。`text` 和 `message` 二选一，三种格式（用法和消息大小见 [飞书通知](feishu-notify.md)）：

| 写法 | 发出的请求体 |
|---|---|
| `ctx.notify(bot, text)` | 文本：`{"msg_type": "text", "content": {"text": ...}}`。`at_all=True` 时在正文末尾加上「@所有人」；正文里自己写的 `<at user_id="ou_xxx">名字</at>` 原样发出。请求体超过组装上限（20 KB 扣掉签名余量，20401 字节）时截断正文，末尾加上「…（已截断）」，「@所有人」仍在最后 |
| `ctx.notify(bot, message=sfly.feishu.card(...))` | Markdown 卡片：标题加颜色，正文是 Markdown，见下面的 `sfly.feishu.card` |
| `ctx.notify(bot, message={...})` | 原始消息：你给的请求体，原样发出，不改写、不补字段。富文本（`post`）、自己设计的卡片、模板卡片都走这一种 |

- **投递失败永远不会抛出异常**：消息由控制面发出（ADR 0020），`ctx.notify` 只把它交给 Agent，不访问网络、不等结果。飞书不可达、返回错误、机器人已被删除时，节点照常执行，不会因为通知失败或变慢。只有调用的写法不对时抛出 `TypeError`：`bot` 不是字符串，`text` 和 `message` 同时给或都不给，`text` 不是字符串，`at_all` 不是布尔值，发原始消息时还给了 `at_all`（它只对文本有意义，要 @所有人就写在消息里）。
- `bot` 必须是通过「飞书机器人」类型的参数（`sfly.FeishuBot`，见上文）传给节点的机器人名称。其他名称（写死在代码里的、普通字符串参数传进来的）不发送，任务日志里写一条 warning，提示把它声明成 `FeishuBot` 参数；机器人没有登记时同样。
- **原始消息的校验**：只检查它是一个对象（JSON 对象，写成 `dict`）、`msg_type` 是 `text`、`post`、`image`、`share_chat`、`interactive` 之一、整个请求体不超过组装上限（20 KB 扣掉签名余量，20401 字节；紧凑 JSON 按 UTF-8 编码的字节数）。不合格的**不发送、不截断**（截断会弄坏结构），任务日志里写一条 warning 说明原因（来源是 system，例如「ctx.notify 的消息没有发送：原始消息的 msg_type 必须是 text、post、image、share_chat、interactive 之一」），`ctx.notify` 不抛异常。图片消息只能用自己已有的 `image_key`，平台不上传图片。
- 原始消息里有 NaN 或无穷（JSON 里没有这些值）时同样不发送：任务日志里写一条 warn 日志，写明在消息里的哪个位置（例如 `content["n"]`）。换成 `None` 或字符串再发。这一条是 SDK 在节点里检查的（带着它们的消息写不成事件管道里的一行，到不了控制面），所以日志的来源是 sdk，不是上一条那些校验的 system。
- **`sfly.feishu.card(title, markdown, color="blue")`** 返回 Markdown 卡片的请求体（`msg_type: interactive`，卡片 JSON 2.0：header 是标题加颜色，正文是一个 Markdown 元素），拿去给 `message=` 就能发。`color` 是 `blue`（默认）、`green`、`orange`、`red`、`grey` 之一。标题和正文照原样放进去，不做 Markdown 转义，空字符串也照常组装；请求体超过组装上限（20 KB 扣掉签名余量，20401 字节）时截断 Markdown 正文，末尾加上「…（已截断）」。控制面把组装好的卡片当原始消息原样发出，不改写。`title`、`markdown` 不是字符串抛出 `TypeError`，`color` 不是上面五种之一、或者标题长到连截断后的正文都放不下时抛出 `ValueError`：这些是写法上的错误，开发时就会看到。
- 投递结果写进这个任务的日志，来源是 system：送达是 info，失败（写明原因和下一步）或被丢弃是 warning。同一个机器人的消息按调用的先后串行发出、限速（ADR 0020）。
- Agent 和控制面断开期间，通知和日志一样在 Agent 上排队，重连后发出。
- 本地调试不真的发送：`sfly debug` 把要发给哪个机器人、请求体是什么打印出来；`sfly.testing.run_node` 的结果里有 `notifications`，原始消息和卡片的请求体都在里面（见下文）。和平台一样，不是通过「飞书机器人」参数传入的机器人、不合格的原始消息不记录，日志里写一条 warning。

这个接口（包括 `message=` 和 `sfly.feishu.card`）从 SDK 0.3.0 起可用。用到它的节点包把 `requires-sdk` 和 `requires-agent` 都调到 `>=0.3.0`：更旧的 Agent 上没有这个接口，也不会转发通知；声明之后任务在派发前就以 `env_error` 失败并提示升级，不会运行到一半才报错。

## `ctx.metric`：指标

```python
Metric(name, unit="", kind="gauge", description=None, labels=())
Chart(title, type="line", metrics=())
ctx.metric("latency_ms", 12.5)
ctx.metric("conn_latency_ms", 8.2, labels={"host": "db-1", "port": 5432})
```

- 指标要先在 `@node(metrics=...)` 里声明再上报。指标名是标识符（字母、数字、下划线，不以数字开头），不能重复。
- `description`：一句话写这个指标量的是什么、怎么统计（例如「每秒成交的笔数，只算成功的订单」），单位另有 `unit`，不用重复。它显示在节点包管理页「声明的指标」列的悬停提示里，以及检查器「说明与指标」页的指标列表里；没写不报错。
- `kind`：`gauge` 是瞬时值（例如延迟、队列长度），`counter` 是累计值（例如已发送的请求数，上报当前累计值）。
- `Chart.type`：`line`、`area`、`bar`、`stat`；`metrics` 列出至少一个已声明的指标。没有被任何图表引用的指标由平台生成默认图表：瞬时值画折线，累计值画数值卡，带标签的指标一律画折线。
- 图表的 `title` 是场景里**关注项**引用这张图表的键（见 [运行场景](run-scenario.md)）：场景作者把图表设为关注项以后，改了标题，已经设好的关注项就找不到这张图表，在场景里显示为失效、要重新挑。图表标题发布以后不要随意改。
- 平台生成的默认图表标题就是指标名，场景作者可以像声明的图表一样把它设为关注项。以后给这个指标声明了图表（该图表引用了它），场景里的节点换到这个节点包版本后，这个指标就不再是「没被任何图表引用的指标」，默认图表随之消失：之前引用这张默认图表的关注项会失效，保留在场景的关注项列表里、继续占 8 个名额，显示「这个版本的节点没有图表 X」，场景作者要重新挑图表。给指标声明图表时把图表标题写成指标名，之前引用默认图表的关注项就能继续用。
- `labels`：标签键，用来在一个节点里同时上报多个对象的同一个指标（例如每个连接、每个进程）。最多 3 个键，命名规则同指标名，不能重复；`sfly build` 检查这些规则。
- 上报时 `labels` 给出这个点的标签值。一个指标在一组确定的标签值下的全部点是一个**序列**，运行监控页的折线和面积图里每个序列画一条线，图例用标签值以「 · 」连接（按声明的标签键顺序），图表引用多个指标时前面再加上指标名。不带标签的指标仍然只有一个序列。平台不对多个序列求和或求平均，需要合计时另报一个不带标签的指标。
- 带标签的指标只能画在 `line`、`area` 图表里，同一张图表可以混用带标签和不带标签的指标（例如把「合计」和「各进程」画在一起）；`stat`（数值卡）和 `bar`（柱状图）不能引用带标签的指标，带标签的指标也不能作为 `primary_metric`，需要时另报一个不带标签的合计指标作为主指标。`sfly build` 和控制面发布时都检查这些约束。
- 在运行监控页上点图例项可以显示或隐藏对应的线；序列超过 10 个时，默认只显示当前时间范围内平均值最高的 10 个，其余在图例里置灰。悬停时提示列出每条显示中的线在那一刻的值，以及这个点的控制面时间和 Agent 时间（图表的横轴是控制面时间；Agent 时间是节点所在机器当时的时间，机器的时间被改过时两者不同）。
- 声明了标签键的指标，每个点都要给全这些键；没声明标签键的指标不能带标签。标签值是不超过 128 个字符的非空字符串，数字自动转成字符串。
- `ctx.metric` 可以随意频繁调用：Agent 按「序列 × 秒」合并，每秒最多上报一次（`gauge` 取这一秒最后一个值并带最小、最大值，`counter` 取这一秒结束时的值）。
- 以下点被丢弃，并写一条 warn 日志（每个指标名、每种原因只写一次）：未声明的指标名、非有限数值（NaN、无穷大，大到转不成浮点数的整数如 `10**400` 同样算）、缺少声明过的标签键、带了未声明的标签键、给没声明标签键的指标带标签、标签值为空或超过 128 个字符。
- **序列上限**：每个任务所有指标合计最多 1000 个序列，不带标签的指标各算 1 个（预先占好名额，总是能上报）。这个数固定，不能配置。超出后不再建立新序列：新序列的点被丢弃，每个指标写一条 warn 日志；已经有的序列照常上报。控制面也按同一上限兜底，被拒的点计入任务的丢弃数，运行监控页显示「序列超限」。本地调试（`sfly debug`、`sfly.testing`）的行为相同。标签值用来区分少量对象（进程、网卡、连接），不要用请求 ID、时间戳这类取值很多的值。序列上限和单任务约 50 MB 的点数上限互不影响。

## `ctx.action` 与 `ctx.mark`：动作和标记

```python
with ctx.action("下单", 订单=oid, 价格=price) as a:     # 块里做的事是一个动作
    ...
    a.note(回报="已成交")        # 动作进行中补充字段
    a.fail("拒单：余额不足")      # 记为失败，不抛异常

handle = ctx.action.start("保持", 时长="4h")   # 开始和结束不在同一段代码里
...
handle.end()                                  # 或 handle.fail("原因")，也可以 handle.note(...)

ctx.mark("收到第一笔成交", 订单=oid)           # 一个时刻
```

**动作**是节点做的一件有开始和结束的事，例如连网关、预热、保持 4 小时、每一笔下单。它带名称、开始和结束的时间、结果（成功、失败、未结束）和几个说明字段，可以嵌套，多个线程可以同时进行。**标记**只记一个时刻，没有持续时间，也没有结果。名称不用先声明。平台只记录和展示动作和标记，不从动作计算指标；失败的动作也不改变节点的状态（节点是否失败只看它有没有抛出异常）。从 SDK 0.4.0 起可用。`requires-sdk` 没写时是构建时 SDK 的版本，所以用到动作或标记的节点包不会被派到更旧的 Agent 上（旧 Agent 不认识它们，会把它们当成不认识的内容记进日志）；自己写了 `requires-sdk` 的，用到动作或标记时调到 `>=0.4.0`。

### 什么时候用动作、标记、日志、进度、指标

| 想记下来的 | 用 | 例子 |
|---|---|---|
| 一件有开始和结束的事：什么时候开始、花了多久、成没成功、为什么失败 | 动作 | 连网关、预热、保持 4 小时、一次下单 |
| 一个时刻 | 标记 | 收到第一笔成交 |
| 一段说明文字，按时间排在日志里 | 日志（`ctx.log`） | 检查 http://example.com 返回 200 |
| 总共做到哪了，只保留最新一条 | 进度（`ctx.progress`） | 第 3 批，共 10 批 |
| 多少、多快：随时间变化的数值，要画成曲线 | 指标（`ctx.metric`） | 每秒成交笔数、下单延迟 |

动作回答「是哪一件事」，指标回答「多少、多快」。平台不会把动作的耗时变成曲线、每秒次数或分位数；要看这些，由节点类型声明指标，节点自己上报。

### 写法

- `with ctx.action(名称, **字段) as a:`：进入时开始，离开时结束；`a.note(**字段)` 补充字段，`a.fail(原因)` 记为失败但不抛异常（动作在离开 `with` 时才结束，多次调用保留第一次的原因）。
- `ctx.action.start(名称, *, parent=None, **字段)` 返回句柄，之后调用 `end()`（成功）或 `fail(原因)` 结束，也可以 `note(**字段)`。回调、异步回报这类开始和结束不在同一段代码里的事用它。
- `ctx.mark(名称, *, parent=None, **字段)` 记一个时刻。
- 名称是不超过 64 个字符的非空字符串。字段是名称之外的说明，最多 8 个，值转成字符串后每个不超过 256 个字符；名称之外的内容（订单号、价格）都放进字段。名称、字段值、失败原因的长度上限由控制面执行：写得更长不会让节点失败，控制面先把 secret 值打码、再截到上限，所以 SDK 不在节点里截断（只在比上限多 4096 个字符处截断，是传输的保护）；本地调试（`sfly.testing`、`sfly debug`）记下的是和控制面一样截到上限之后的样子。控制面在原文上打码，并按原文的位置截：只取原文的前 N 个字符，跨在 N 上的 secret 值整个换成掩码；每种写法（控制面认值的几种写法，转义的写法可以比值本身长）的长度不超过 4096 个字符的 secret 值，不论落在哪里都认得出来，某种写法比 4096 个字符还长的值，跨在传输上限处时可能留下这种写法开头的一段。旧版本的 SDK 仍然在上限处截断（跨在截断处的 secret 值只剩前半截，控制面认不出来）：从 0.6.0 起才没有这个问题。Agent 上的 SDK 就是 Agent 的版本，Agent 跟着控制面自更新，把控制面升级到 0.6.0（不能自更新的 Agent 手动升级一次）之后，节点用的就是新的 SDK。字段的键同样最长 64 个字符（SDK 只在多 4096 个字符处截断，本地调试截到 64）。`note()` 补充的字段和开始时给的合计最多 8 个，同名的覆盖。
- 名称是位置参数，所以字段也可以叫 `name`；`start` 和 `mark` 的 `parent` 是父动作，不能当字段名。

### 结果

| 结果 | 什么时候 |
|---|---|
| 成功 | `with` 正常结束，或调用了 `end()` |
| 失败 | 调用了 `fail()`，或 `with` 里抛出了 `Cancelled` 以外的异常。原因写成 `<异常类型>: <消息>`（`fail()` 给的文字原样用），异常照常往外抛 |
| 未结束 | `with` 里抛出了 `Cancelled`（任务被取消），或任务结束时还没结束（节点进程被强制终止、`start()` 之后一直没有结束） |

动作不写进日志（本地 `sfly debug` 照样打印，见下文）。失败的动作不改变节点的状态，也不算关注项的异常（关注项的异常只看 WARN / ERROR 日志、无新数据、来源节点失败和重试）：要让人注意到，节点再打一条 WARN，或者让节点失败。

任务被取消不是业务失败，所以记为「未结束」；已经调用过 `fail()` 的动作，之后被取消仍然是失败。失败原因最多 4096 个字符，超过的由控制面截断。耗时按单调时钟计算，测试把 Agent 机器的系统时间改了也不受影响。

### 嵌套与并发

- 在一个动作里面开始的动作，自动成为它的子动作：同一个线程、同一个 asyncio 任务里，按 `with` 的嵌套关系（用 `contextvars` 实现）。新线程从最外层开始，不继承启动它的线程里的动作。
- `ctx.action.start()` 的句柄不会自动成为别人的父动作。要挂在它下面，或者要在新线程里把动作挂回原来的位置，用 `parent=`：`ctx.action.start("下单", parent=handle)`、`ctx.mark("收到回报", parent=handle)`。`with` 的 `a` 也可以当 `parent`，父动作结束以后仍然可以用。
- 标记和 `start()` 开始的动作，默认属于当前最内层、还没结束的 `with` 动作。在 `with` 里起的 asyncio 任务比这个 `with` 活得久时，之后开始的动作不会挂到已经结束的动作下面，而是挂到更外层还没结束的那个（都结束了就在最外层）。
- 多个线程、asyncio 任务同时进行的动作各自成行、可以重叠。动作和标记显示时最多缩进 3 层，更深的画在第 3 层。

```python
with ctx.action("保持", 时长="4h") as hold:            # 最外层
    for batch in batches:
        with ctx.action("加压", 批次=batch.no):         # 保持的子动作
            batch.run()
    thread = threading.Thread(target=worker, args=(hold,))   # worker 里：ctx.action.start("补单", parent=hold)
```

### 校验

写错的调用在本地调试时就要发现，所以名称不对立刻报错，其余的不让节点失败：

- 名称为空（或只有空白）抛 `ValueError`，不是字符串抛 `TypeError`；`parent=` 不是动作抛 `TypeError`。
- 名称超过 64 个字符、字段值超过 256 个字符：控制面截断；字段超过 8 个：多出的丢弃。每种原因写一条 warn 日志，只写一次，日志里只写长度和上限，不写名称、字段值的内容。
- 同一个句柄结束两次（或结束以后再 `note`、`fail`）：忽略，警告一次（每个名称一次）。
- 不同的名称（动作和标记合计）超过 100 种：警告一次。多半是把订单号写进了名称：名称只写这是一件什么事，变化的内容放进字段，计数表才看得懂。超过 1000 种（或名称太长、名称表放不下）：再警告一次，从这一种起的名称不进摘要的名称表、不单独计数，合在一起算（见下面「数量上限」）。

### 数量上限

动作和标记可以很多，但明细有上限，由 SDK 执行，固定不能配置。两种上限都把动作和标记一起数：

- 每种名称最多上报 5 万个明细，全部名称合计最多 10 万个（没进名称表的名称合在一起算一种）。超过以后只计数、不再上报明细，写一条 warn 日志，建议按批记录，每一笔动作的延迟用指标。超过每种名称的上限时每种名称写一次，按超过上限的那一个是动作还是标记分别写建议（标记没有结果，也不会补上明细）；超过合计上限时整个任务只写一次，动作和标记的建议都写。
- 失败的动作不受每种名称上限的限制：它失败时把开始和结束补上，直到合计 10 万个。所以少见但重要的失败不会被淹没。标记没有失败，超过每种名称的上限以后就只计数。
- 超过上限以后始终准确的：正在做的动作（最多 50 个，带层级）、最近结束的 20 个、最近失败的 5 个、全部名称合计的失败数、每种名称的总数（动作和标记合计）和失败的动作数、从什么时候起这种名称只计数。名称最多列 1000 种（名称很长时更少）：按第一次出现的先后，SDK 和控制面都只列前面的，放不下的名称合在一起写成「没有列出的名称」（个数、失败数仍然准确，控制台的名称表末尾写出来），不单独计数；它们合在一起当作一种名称，明细同样最多上报 5 万个，失败的动作照常补上明细，SDK 里记名称的表也不再增长、占用的内存不随种类数涨；名称里不要带订单号这类每次都不同的内容。它们由 SDK 汇总成摘要，有变化时才发出，每秒最多一次；节点进程退出时，有还没发出的变化就尽力再发一次。一份摘要最多 1 MiB（按写出去的字节算）：名称很长、字段很大时名称表会更短，正在做的、最近结束的列表也会少列几个（最近失败的最后省），省去的在摘要里标明；名称、字段几十个字符的正常用法远小于这个数（1000 种名称加三个列表列满约 0.15 MiB），什么也不省。
- 记录动作和标记写进的是和日志、指标同一条事件管道，管道写满时调用会等待，内存不会越积越多。每次 `with ctx.action(...)` 写两行，每个标记写一行，一次 `ctx.action()` 的开销和一次 `ctx.metric()` 在同一个量级（基准测试测的是 `ctx.action()`，见 ARCHITECTURE）。

高频场景（压测里每秒成百上千次）不要每一笔都记成动作或标记：按批记录（「加压 1000 笔」「保持 4 小时」），每一笔的延迟、成功与失败的个数用指标；需要追查的少数失败，才记成动作。

### 本地调试与测试

- `sfly debug` 把动作和标记和日志一起实时打印：每个动作开始一行、结束一行（结果、耗时、字段、失败原因），每个标记一行，按层级缩进。节点结束时还没结束的动作打印为「未结束」。
- `sfly.testing.run_node` 的结果里有 `actions` 和 `action_summary`（见下文「`sfly.testing`」）。

```python
def test_order_is_recorded(tmp_path: Path) -> None:
    result = run_node(place_orders, {"count": 2}, work_dir=tmp_path)

    assert [(a.name, a.result) for a in result.actions if a.kind == "action"] == [
        ("下单", "success"),
        ("下单", "failed"),
    ]
    assert result.actions[1].reason == "拒单：余额不足"
```

## `ctx.artifacts`：产物

```python
ref = ctx.artifacts.save("report.html", html)             # bytes 或 str（UTF-8）写入内容
ref = ctx.artifacts.save("logs/server.log", Path(tmp))    # 路径：复制该文件
path = ctx.artifacts.path("capture.pcap")                 # 直接写入的本地路径（父目录已创建）
...                                                       # 写完 path 之后
ref = ctx.artifacts.ref("capture.pcap")
return {"report": ref}
```

- 名称是产物目录内的相对路径，可以用 `/` 分隔子目录；不能有空段、`.`、`..` 或反斜杠。名称和令牌的名称一样过名字的那张表（#700）：不能有控制字符、双向文字的控制字符和零宽空格这类看不见的字符（零宽连接符、零宽不连字符和变体选择符只能紧跟在一个看得见的字符后面，带表情的名称照常），首尾不能有空白（空格、全角空格这类；首尾的制表符、换行和别处一样按第几个字符报）；每一段路径单独按这条规则判断（段首不能是零宽连接符这类，每一段都要有看得见的字符）。不合格时 `ctx.artifacts.save` 抛 `ValueError`，写明是哪个名字、第几个字符；Agent 直接上传产物目录里名字不合格的文件时控制面拒绝，任务失败，失败原因里写明是哪个文件（看不见的字符写成转义）、为什么。`ctx.artifacts.ref` 只拼地址，不查这条规则：升级前存下的旧名字照样能引用。
- 任务结束后 Agent 把产物上传到控制面，运行视图里可以下载。
- **产物引用**：在 Agent 上是产物在控制面上的下载地址，写进输出交给后续节点，后续节点用 `ctx.artifacts.download` 下载；本地调试时是本地文件路径。

### 大小上限：大文件怎么办

一个任务的产物合计有上限：默认 1 GB，部署者用控制面的 `SFLY_ARTIFACT_LIMIT_MB` 调整。它是每个任务的合计（这个任务已经保存的产物都算在里面），不是单个文件的上限。上限随任务一起交给节点，不用等任务结束、传了很多之后才发现：

```python
from pathlib import Path

from sfly import ArtifactLimitExceeded, Context, node


@node(title="导出数据", outputs=["export", "export_path"])
def export_data(ctx: Context, rows: int, keep_dir: str) -> dict[str, str | None]:
    """导出一份数据：放得下就存成产物，放不下就留在本机的 keep_dir 里。"""
    # 导出的文件可能很大：先写在本机固定的目录里，不要写在任务目录里（任务目录按保留期清理，
    # 过期后输出里给出的路径就找不到文件了）。文件名带上任务 ID：同一台 Agent 上并发的任务、
    # 或者下一次运行，都不会覆盖这次输出里给出的那个文件。
    path = Path(keep_dir) / f"export-{ctx.task.task_id}.csv"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(f"{i},{i * i}\n" for i in range(rows)), encoding="utf-8")
    try:
        return {"export": ctx.artifacts.save("export.csv", path), "export_path": None}
    except ArtifactLimitExceeded:
        # 放不下：文件留在这台机器上，输出里给出它在哪里，要用它的节点用 Agent 的文件能力取。
        return {"export": None, "export_path": str(path)}
```

两条分支返回同样的两个键（用不到的给 `None`），`outputs` 里都声明了：下游引用其中一个时，不管这次走了哪条分支，引用的输出都在。

- `ctx.artifacts.limit_bytes` 是这个任务的产物合计最多能有多少字节（`int`），**已经保存的产物也算在里面**，不是「还能再存多少」。本地调试（`sfly debug`、`sfly.testing`）和旧版本的控制面没有上限，是 `None`，不检查。保存之前可以先和它比（估计的大小超过时直接留在本机），但最稳的写法是接住 `save` 抛出的异常：估计的大小和实际的差一点，或者别的线程同时在保存，都靠它兜住。
- `ctx.artifacts.save` 发现这个文件加上这个任务已经保存的会超过上限时，不写这个文件，抛出 `sfly.ArtifactLimitExceeded`：之前保存的产物不受影响，同名的旧文件也不动。多个线程同时 `save` 时，检查和写入是一起做的，不会都通过检查、合起来超限（锁只管一个进程，多进程见下面）。**不要在信号处理函数里调用 `save`**：信号落在主线程正在 `save` 的时候，处理函数里再 `save` 要等同一把锁，会死锁，连终止信号都收不掉；取消时要存的东西放在 `except Cancelled` 或 `finally` 里（见「取消与清理」）。属性：`name`（要保存的产物名称）、`size`（它的字节数）、`saved`（已保存的合计字节数，同名的旧文件不算）、`limit`（上限的字节数）。
- **没接住这个异常，任务就在 `save` 那一行以 `env_error` 失败，不按 `retries` 重试**（重试一遍产物还是这么大）：错误信息写明这个文件多大、已保存多少、上限多少，以及上限怎么调。节点自己接住、继续往下跑的不受影响。
- **多进程**：节点用 `multiprocessing`、`subprocess` 另起进程存产物时，上限是这样算的：每个进程各自检查、各自写，合起来可以超过上限，最后由 Agent 上传前的检查兜住（任务以 `env_error` 失败，说明里写明合计和没上传的文件）；想在节点里就拦住，让存产物的都在一个进程里（子进程把内容交回来，由主进程 `save`）。子进程继承上限，在它里面 `save` 超限同样抛出 `ArtifactLimitExceeded`：`multiprocessing.Pool`、`ProcessPoolExecutor` 会把它原样传回父进程，可以在父进程里接住；用 `subprocess` 另起的解释器，父进程只看得到退出码（`CalledProcessError`），要把原因传回来得靠节点自己（写进它的输出、或用退出码约定）。
- 大文件留在这台机器上，在节点的输出里给出它在哪台 Agent 的哪个路径；要用它的节点把这台 Agent 声明成「Agent」类型的参数，用 `ctx.agent(名称).files.download(...)` 取（见下文「`ctx.agent()`：Agent 能力」）。路径要放在任务目录之外（任务目录按 `SFLY_TASK_DIR_RETENTION` 清理，默认 7 天，见 [安装 Agent](install-agent.md)）。
- 直接写进 `ctx.artifacts.path(...)` 的文件，`save` 不经手：任务结束后 Agent 把产物目录里的文件加一遍。合计没超过上限时照常上传。超过时，放得下的文件（从小到大）照常上传，放不下的不传：任务同样以 `env_error` 失败、不重试，错误信息写明合计、上限，和没上传的文件（最大的优先列出）。任务本来就失败时，保留原来的错误类型和信息，没上传的文件附在后面。
- 控制面的上传接口同样检查上限：请求带了长度时，在读请求体之前就以 HTTP 413 拒绝，错误信息写明是哪个产物、这个任务已上传多少。
- `limit_bytes` 和 `ArtifactLimitExceeded` 从 SDK 0.6.0 起可用。用到它们的节点包把 `requires-sdk` 调到 `>=0.6.0`；更旧的 SDK 上 `save` 不检查，超限时由上面 Agent 的检查兜住。

### 下载产物

```python
from typing import Annotated, TypedDict

from sfly import Context, Doc, node


class CountOutputs(TypedDict):
    lines: Annotated[int, Doc("日志的行数")]


@node(title="统计日志行数")
def count_lines(
    ctx: Context,
    log_file: Annotated[str, Doc("日志的产物引用，由前面的节点输出")],
) -> CountOutputs:
    """下载一个日志产物，统计它有多少行。"""
    path = ctx.artifacts.download(log_file, "downloads/server.log")
    with path.open("rb") as f:
        return {"lines": sum(1 for _ in f)}
```

`ctx.artifacts.download(ref, dest, *, retries=3, timeout=30.0)` 把产物引用 `ref` 指向的产物下载到本地路径 `dest`，返回写入的路径（`Path`）。

这个接口从 SDK 0.2.0 起可用。用到它的节点包把 `requires-sdk` 调到 `>=0.2.0`：更旧的 Agent 上没有这个接口，声明之后任务在派发前就以 `env_error` 失败并提示升级，不会运行到一半才报错。

- `dest` 是相对任务工作目录的路径或绝对路径；父目录不存在时创建，已有的文件被覆盖。
- 流式读写，内存占用与产物大小无关。内容先写到旁边的 `<文件名>.part`，全部写完才改名成 `dest`：失败或取消时不留下半个文件。
- 连不上控制面、连接中断、控制面返回 5xx 时自动重试，最多 `retries` 次（间隔 0.5 秒起每次加倍）；`timeout` 是连接和每次读取的超时秒数。
- 失败时抛出 `sfly.ArtifactDownloadError`，消息里有原因和产物引用：

  | 消息 | 原因 |
  |---|---|
  | 产物引用无效 | `ref` 不是 http(s) 下载地址，也不是已有的本地文件：传进来的不是 `ctx.artifacts.save` / `ref` 返回的引用 |
  | 产物不存在（HTTP 404） | 任务没有保存过这个名称的产物，或者产物还没有上传 |
  | 产物已被清理（HTTP 410） | 运行已过保留期 |
  | 下载产物被控制面拒绝（HTTP 401、403） | 任务凭据无效或已失效：它只在这次任务尝试有效，任务结束、被取消或租约过期之后不能再下载，也只能下载本项目任务的产物；消息里写明这次请求有没有带任务凭据（不重试） |
  | 连不上控制面、连接中断、控制面返回 HTTP 5xx | 重试 `retries` 次之后仍然失败 |

- 任务进入收尾时间（取消标记出现：被取消、超时、被停止子流程节点停止）之后下载立即停止，抛出 `sfly.Cancelled`：新的下载一开始就抛出，已经在下载的（在后台线程里下载时）在两次读取之间停止（最长等一次读取超时）。超时的节点在自己的 `finally` 里也下载不了，要拿的东西放在 always 节点里下载。
- 产物在保存它的任务结束后才上传：只能下载前面的节点保存的产物，不能下载本任务刚保存的（本地调试时可以，因为引用就是本地文件）。
- 下载直接访问控制面，不经过保存产物的那台 Agent：任何一台 Agent 上的节点都能下载。
- **任务凭据**：控制面派发任务时随任务下发一个只在这次任务尝试有效的凭据，Agent 放进执行器的环境变量 `SFLY_TASK_TOKEN`，SDK 下载时带 `Authorization: Bearer`（不用自己处理）。它只对控制面的任务下载地址带——以 `SFLY_ARTIFACTS_URL` 去掉结尾的 `tasks/<任务 ID>/artifacts/` 得到的控制面前缀开头、后面接着 `tasks/` 的地址（控制面的对外地址带路径前缀时，同一个主机和端口上别的路径不带）；`ref` 指向别的地址（引用来自上游节点，上游节点能写任何东西）、写法不规矩的地址（带用户名段、反斜杠、空白，或会被当成上一级目录的写法）时不带，重定向之后的请求一律不带。不带凭据时照常发请求。`ctx.artifacts.save` 返回的引用和控制面生成的下载地址，产物名称里有 `%`、以 `..` 开头、或字面上有编码过的文字（比如 `https%3A%2F%2Fexample.com%2Fpage.html`）都带；只有名称的某一段解码之后是 `.` 或 `..` 的产物（比如 `%2e%2e`、`..;x`）引用不带凭据，下载会得到 401：改个名字再保存。旧版本的 Agent 或控制面不下发任务凭据，SDK 就不带。凭据只能下载本项目任务的产物：节点自己用 `requests` 之类的库下载产物引用时不会自动带它，请用 `ctx.artifacts.download`。
- 本地调试没有控制面。本地保存的产物的引用是本地文件路径，`download` 直接复制；要测试「下载上游节点给的引用」时，给这个引用指定本地内容：`run_node(downloads={引用: 内容})` 或 `sfly debug --download <引用> <文件>`（见下文），节点下载它时得到这份内容，不访问网络。

## `ctx.task` 与 `ctx.procs_dir`：任务信息与后台进程目录

```python
ctx.task.run_id     # 运行 ID
ctx.task.node_id    # 场景里的节点 ID（同一个节点类型出现多次时各不相同）
ctx.task.task_id    # 任务 ID
ctx.task.attempt    # 第几次尝试，从 1 开始，重试时加 1

log = ctx.procs_dir / f"{ctx.task.node_id}.log"
log.parent.mkdir(parents=True, exist_ok=True)
```

- `ctx.procs_dir` 是这次运行的**后台进程目录**：节点启动的、节点结束后还要继续运行的进程，把日志等文件放在这里。它不在任务目录里，任务目录被清理或任务重试时不受影响；同一次运行的任务共用一个目录（用节点 ID 区分文件名）。目录不一定已经存在，使用前自己创建。
- 在 Agent 上是 `$SFLY_HOME/procs/<运行 ID>/`，和任务目录按同一个保留期清理（运行还有任务在 Agent 上时不动），见「安装 Agent」。0.0.4 之前的 Agent 不提供这个目录，SDK 取同样的位置，但旧 Agent 不会清理它。
- 本地调试时任务 ID 是 `local`、attempt 是 1、节点 ID 是节点名。`sfly debug` 的运行 ID 是运行目录名，后台进程目录是节点包目录下的 `.sfly/procs/<运行目录名>/`；`run_node` 的运行 ID 是 `local`，后台进程目录是工作目录下的 `procs/`。

## `ctx.agent()`：Agent 能力

```python
from typing import Annotated, Any, TypedDict

from sfly import AgentFileNotFound, AgentName, Context, Doc, node


class FindOutputs(TypedDict):
    logs: Annotated[list[dict[str, Any]], Doc("匹配 app.log* 的文件，每项有 path、size、inode")]
    current_size: Annotated[int | None, Doc("app.log 当前的字节数；文件不存在时为 None")]


@node(title="查找轮转日志")
def find_logs(
    ctx: Context,
    source: Annotated[AgentName, Doc("日志所在的 Agent")],
    directory: Annotated[str, Doc("日志目录，source 所在机器上的绝对路径")] = "/var/log/app",
) -> FindOutputs:
    """列出另一台 Agent 上的日志文件，和当前 app.log 的大小。"""
    logs = [
        {"path": f.path, "size": f.size, "inode": f.id.inode}
        for f in ctx.agent(source).files.list(directory, "app.log*", recursive=True)
    ]
    try:
        current = ctx.agent(source).files.stat(f"{directory}/app.log", timeout=10)
    except AgentFileNotFound:
        current = None
    return {"logs": logs, "current_size": current.size if current else None}
```

Agent 能力是 Agent 自身提供、节点在执行中调用的一组操作。`ctx.agent()` 是节点自己所在的 Agent，`ctx.agent(名称)` 是另一台 Agent，两者是同一种对象（`sfly.Agent`），方法和写法相同：同一段代码不管文件在本机还是在别的机器上都能用。

这一组接口从 SDK 0.2.0 起可用。用到它的节点包把 `requires-sdk` 和 `requires-agent` 都调到 `>=0.2.0`（见下文「版本」）。

- 名称是「Agent」类型的参数的值（见上文「「Agent」类型的输入」）。节点只能访问这样拿到的 Agent 和自己所在的 Agent：访问其它名称时调用抛出 `sfly.AgentNotReferenced`，要把那台 Agent 声明成节点的 `AgentName` 参数。`ctx.agent(None)` 等于 `ctx.agent()`：可选的 `AgentName | None` 参数没有选时就是自己所在的 Agent。
- 调用另一台 Agent 时，SDK 把调用交给自己所在的 Agent，由它直接连到那台 Agent（用控制面随任务下发的地址和端口，就是 Agent 页面上显示的），数据不经过控制面。两台 Agent 之间要能连通（防火墙放行那台 Agent 的端口，默认 50052）。所在的 Agent 每次调用都带上控制面随任务下发的票据，那台 Agent 只接受同一个项目的；没过时调用以 `sfly.AgentPermissionDenied`（`PermissionError`）失败，消息写明原因。接口不加密，只应在内网使用。
- 路径都是那台 Agent 所在机器上的绝对路径，相对路径抛出 `ValueError`。权限就是那台 Agent 进程的权限，不做沙箱。
- 调用另一台 Agent 比调用本机慢，而且会失败（连不通、对方版本太旧）：处理可能的异常，按需重试。
- 完整的例子（在 B 上持续清洗 A 上轮转出来的日志：监听、下载、删除，场景怎么编排，怎样判断文件不再续写）见 [跨 Agent 处理文件](cross-agent-files.md)。

### 文件：`files`

| 方法 | 说明 |
|---|---|
| `files.list(directory, pattern="*", *, recursive=False, timeout=30.0)` | 列出目录下文件名匹配通配符的普通文件，返回 `FileInfo` 的迭代器 |
| `files.stat(path, *, timeout=30.0)` | 查看一个文件（或目录）的属性，返回 `FileInfo`；跟随符号链接 |
| `files.read(path, offset=0, length=None, *, timeout=30.0)` | 从 `offset` 起流式读取文件内容，返回 `bytes` 的迭代器，见下文「读取与下载」 |
| `files.download(path, local_path, *, timeout=30.0, progress=None)` | 把文件下载到节点所在机器上的 `local_path`，返回源文件的 `FileInfo`，见下文「读取与下载」 |
| `files.watch(directory, pattern="*", *, recursive=False, timeout=30.0)` | 监听目录：先给出当前文件的快照，再持续给出事件（迭代器），见下文「监听目录」 |

`files.list`：

- `pattern` 只匹配文件名（不含目录），规则与 Python 的 `fnmatch.fnmatchcase` 相同：`*` 任意字符串、`?` 任意一个字符、`[a-z]` / `[!0-9]` 字符集合，区分大小写，`*` 也匹配以 `.` 开头的名字。
- 只列出普通文件（指向普通文件的符号链接也算，判断时跟随符号链接）。`recursive=True` 时进入子目录，不进入指向目录的符号链接。
- 顺序固定：同一个目录里的文件按名称排序，先给出这个目录里的文件，再按名称依次进入子目录。
- 列出期间被删除的文件、没有权限进入的子目录跳过；`directory` 本身不存在、不是目录或没有权限时抛出异常。
- 迭代时才发起调用（参数不合法时调用 `list` 就抛出 `ValueError`）；中途停止迭代时调用随之放弃。

`FileInfo` 的字段：

| 字段 | 内容 |
|---|---|
| `path` | 那台 Agent 所在机器上的绝对路径 |
| `size` | 字节数 |
| `mtime_ns`、`mtime` | 修改时间：Unix 纳秒（int）、Unix 秒（float） |
| `id` | 文件标识 `FileId(device, inode)`：设备号 + inode。文件被改名（日志轮转）后不变，删除后重建会变，用来判断「还是不是同一个文件」，可以作为字典的键 |

修改时间是那台机器的 Agent 时间，原样给出，不换算：两台机器的时钟不一定一致，判断「多久没有修改」时不要直接和本机的 `time.time()` 比较，比较同一台 Agent 上前后两次 `stat` 的结果。

### 读取与下载：`files.read`、`files.download`

```python
import hashlib
from typing import Annotated, Any, TypedDict

from sfly import AgentName, Context, Doc, node


class PullOutputs(TypedDict):
    sha256: Annotated[str, Doc("日志前 1 MB 的 sha256")]
    local: Annotated[dict[str, Any], Doc("下载到本机的文件，有 path 和 size")]


@node(title="拉取日志")
def pull_log(
    ctx: Context,
    source: Annotated[AgentName, Doc("日志所在的 Agent")],
    path: Annotated[str, Doc("日志在 source 上的绝对路径")] = "/var/log/app/app.log.1",
) -> PullOutputs:
    """计算另一台 Agent 上一个日志前 1 MB 的 sha256，再把整个日志下载到本机。"""
    source_files = ctx.agent(source).files
    # 流式读取：只读开头 1 MB，不用先整个下载。
    digest = hashlib.sha256()
    for chunk in source_files.read(path, length=1024 * 1024):
        digest.update(chunk)
    # 下载到本地（相对路径相对于任务目录），连接中断时自动续传。
    info = source_files.download(path, "logs/app.log.1", timeout=60)
    return {"sha256": digest.hexdigest(), "local": {"path": "logs/app.log.1", "size": info.size}}
```

从 SDK 0.2.0 起可用，需要那台 Agent 支持能力 `files.read`（同一版本的 Agent 都有；更旧的抛出 `AgentUnsupported`）。

`files.read`：

- 从第 `offset` 个字节开始，逐块（每块最多 256 KiB）给出内容，读到 `length` 字节或文件末尾为止；`length=None` 读到末尾。`offset` 超过文件末尾时没有内容，不报错。
- 读的是迭代到那一刻文件里已有的内容：文件还在被写入时，读到当时写下的部分。只读新增的部分时，记下上次读到的位置作为下一次的 `offset`（配合 `FileInfo.id` 确认还是同一个文件）。
- 迭代时才发起调用（参数不合法时调用 `read` 就抛出 `ValueError`）；文件不存在、是目录或没有权限时迭代时抛出异常。中途停止迭代时调用随之放弃。
- 内容经节点所在的 Agent 交给节点进程，适合边读边处理；要把整个大文件放到本地时用 `files.download`。

`files.download`：

- 数据由节点所在的 Agent 从那台 Agent 读出后直接写到 `local_path`，不经过节点进程（`ctx.agent()` 时是本机上的复制）。节点进程只收到进度和结果，大文件的传输不受 Python 的速度影响。
- `local_path` 是节点所在机器上的路径，相对路径相对于节点的工作目录（任务目录）。所在的目录不存在时一并创建；那里已有的文件被替换。
- 先写同一目录里的临时文件（`.<文件名>.sfly-<随机>.tmp`，与 `files.write` 相同），完成、核对并落盘后才改名为 `local_path`：`local_path` 上不会出现半截文件，那里已有的文件替换后保留权限位。下载失败、任务被取消时临时文件被删除。处理本地目录的节点要跳过以 `.` 开头的文件。
- 下载的是开始时打开的那个文件、开始时的大小，内容都从打开的文件读。下载期间它被改名（例如日志按序号轮转，`app.log.1` 改名为 `app.log.2`）不影响下载。
- 完成时按这个文件核对，本地文件与它的大小一致才算完成：它在下载期间被删除时抛出 `AgentFileNotFound`；被截短、大小变了（还在写入）时抛出 `AgentError`，消息写明是哪一种。只下载已经不再写入的文件：判断文件是否写完是节点自己的事，平台不提供。
- 两台 Agent 之间的连接中断（网络断开、那台 Agent 重启）时自动重连，从已经写下的位置继续读同一个文件，不从头开始；连续多次重连都没有进展时抛出异常（通常是 `AgentUnreachable`）。重连时它已经不在 `path` 上：在同一目录里改了名的，接着读新路径上的它；路径上换成了另一个文件、在同一目录里也找不到它（被移到了别的目录）时抛出 `AgentFileMoved`，路径上没有文件时抛出 `AgentFileNotFound`。知道它去了哪里时（例如 `files.watch` 的 `moved` 事件），用新路径重新下载。
- 这几种「源文件变了」的情况各有 `kind`：被删除是 `not_found`，被截短、大小变了是 `failed`，续传时被移走是 `moved`：可以据此把这个文件留到之后再下载（例如等它不再写入，或等 `files.watch` 告诉你它的新路径），其它失败按下文「超时、取消与错误」的表区分。
- 返回下载完成时源文件的 `FileInfo`：`size` 就是本地文件的字节数，`path` 是它现在的路径（下载期间在同一目录里改了名时是新路径；移到了别的目录时仍是 `path`），`id` 可以用来判断以后是不是同一个文件（例如只下载一次）。
- `progress(downloaded, size)`：下载期间不时被调用（在 Agent 上大约每秒一次，本地调试时每块一次），参数是已经下载的字节数和要下载的字节数，可以用来上报进度或速率；它在调用 `download` 的线程里执行。
- `timeout` 是相邻两次进展之间最多等多久，不是整个下载的时长：几个 GB 的文件用默认的 30 秒也可以。

### 写入、上传与删除

```python
from typing import Annotated, TypedDict

from sfly import AgentFileNotFound, AgentName, Context, Doc, node


class CleanLogOutputs(TypedDict):
    marker: Annotated[str, Doc("写在 source 上的完成标记文件的路径")]


@node(title="清洗并回写日志")
def clean_log(
    ctx: Context,
    source: Annotated[AgentName, Doc("日志所在的 Agent")],
    path: Annotated[str, Doc("要清洗的日志在 source 上的绝对路径")],
) -> CleanLogOutputs:
    """把另一台 Agent 上的日志下载到本机清洗，再把结果放回去。

    会在那台 Agent 上写入 .cleaned 和 .done 文件，并删除原日志。
    """
    ...  # 清洗，得到本机上的 cleaned.log
    ctx.agent(source).files.upload("cleaned.log", f"{path}.cleaned")
    marker = ctx.agent(source).files.write(f"{path}.done", b"cleaned\n")
    try:
        ctx.agent(source).files.delete(path)
    except AgentFileNotFound:
        pass  # 已经被别人删掉了
    return {"marker": marker.path}
```

| 方法 | 说明 |
|---|---|
| `files.write(path, data, *, timeout=30.0)` | 把 `data` 写成那台 Agent 上的文件 `path`，返回写好的文件的 `FileInfo` |
| `files.upload(local_path, path, *, timeout=30.0)` | 把节点所在机器上的文件 `local_path` 上传成那台 Agent 上的 `path`，返回 `FileInfo` |
| `files.delete(path, *, timeout=30.0)` | 删除那台 Agent 上的文件 `path` |

从 SDK 0.2.0 起可用，需要那台 Agent 支持能力 `files.write`（0.2.0 及以上的 Agent）。

- `data` 是字节（`bytes`、`bytearray`、`memoryview`），或逐段给出字节的可迭代对象（例如生成器）：边取边发，不用先把整个文件放进内存。文本先 `encode()`；传 `str` 抛出 `TypeError`。
- 写入和上传都先写到 `path` 所在目录里的临时文件（`.<文件名>.sfly-<随机>.tmp`），全部写完才改名为 `path`。所以 `path` 上要么是原来的文件，要么是完整的新文件，读它的人不会读到半截：
  - `path` 已存在时整个替换，保留它的权限位；`path` 是符号链接时替换链接本身；
  - 写到一半出错（包括生成 `data` 的代码抛出异常）、任务被取消或节点进程退出时，删除临时文件，`path` 不受影响。只有那台 Agent 自己在写的过程中退出时，临时文件才会留下来；
  - `path` 所在的目录必须已经存在（不存在时抛出 `AgentFileNotFound`，消息写明是哪个目录），`path` 不能是目录。
- `files.upload` 由自己所在的 Agent 读 `local_path`，直接传给那台 Agent，数据不经过节点进程，适合大文件。`local_path` 是节点所在机器上的路径，相对路径相对于节点的当前目录（任务目录）；它不存在时抛出 `AgentFileNotFound`，消息里是自己所在的 Agent。对 `ctx.agent()` 上传就是本机复制。
- `files.delete` 只删除文件，不删除目录（目录抛出 `AgentError`，`kind` 为 `invalid`）；`path` 是符号链接时删除链接本身。文件不存在时抛出 `AgentFileNotFound`。
- 目录没有写权限时，写入、上传、删除都抛出 `AgentPermissionDenied`。
- `timeout`：`files.write`、`files.upload` 是对方接收每一段、写完后给出结果各自最多等多久；`files.write` 等 `data` 给出下一段不计时。`files.delete` 是整个调用。
- 本地调试时规则相同：写到映射的目录里，`local_path` 是本机上的路径。

### 监听目录：`files.watch`

```python
from typing import Annotated, TypedDict

from sfly import AgentName, Context, Doc, FileId, WatchSnapshot, node


class RotationOutputs(TypedDict):
    rotated: Annotated[str, Doc("app.log 被改名后的路径")]


@node(title="等待日志轮转")
def wait_rotation(
    ctx: Context,
    source: Annotated[AgentName, Doc("日志所在的 Agent")],
    directory: Annotated[str, Doc("日志目录，source 所在机器上的绝对路径")] = "/var/log/app",
) -> RotationOutputs:
    """等另一台 Agent 上的 app.log 轮转一次。

    监听意外结束时失败。
    """
    current: FileId | None = None
    for item in ctx.agent(source).files.watch(directory, "app.log*"):
        if isinstance(item, WatchSnapshot):
            # 以快照为准：重连、事件太多来不及发出之后会再给一份（item.missed 为 True）。
            by_path = {f.path: f.id for f in item.files}
            current = by_path.get(f"{directory}/app.log", current)
        elif item.kind == "moved" and item.id == current:
            return {"rotated": item.path}
    raise RuntimeError("监听意外结束")
```

`files.watch` 监听目录下文件名匹配 `pattern` 的普通文件，返回一个一直进行下去的迭代器：先给出一份 `WatchSnapshot`（当前的文件），之后逐个给出 `FileEvent`。停止迭代（`break`、`return`、`close()`）时监听随之结束。从 SDK 0.2.0 起可用，需要那台 Agent 支持能力 `files.watch`（0.2.0 及以上的 Agent）。

- `pattern` 的规则与 `files.list` 相同。`recursive=True` 时监听子目录，包括监听期间新建（或移进来）的子目录：新子目录里已有的文件作为 `created` 给出。
- `WatchSnapshot(files, missed)`：`files` 是当时匹配的全部文件（`FileInfo` 的元组，顺序与 `files.list` 相同）。快照之后的变化不会漏掉，但可能和快照重复。
- `missed` 为 True 表示**可能有遗漏**：两台 Agent 之间的连接中断后自动重连、或者事件太多来不及发出（节点读得太慢，事件队列溢出）时，重新给一份快照，之前的一些事件没有送到。这时以这份快照为准，按文件标识去重，不要假设每个变化都有事件。开头的第一份快照为 False。
- `FileEvent(kind, file, old_path)`：`file` 是事件之后这个文件的属性（`FileInfo`，`path`、`id` 也可以直接从事件上取），`old_path` 只有 `moved` 有。`kind`：

| `kind` | 含义 |
|---|---|
| `created` | 新建，包括从监听范围之外移进来 |
| `moved` | 在监听范围内改名（日志轮转），文件标识不变；`old_path` 是原来的路径 |
| `closed` | 以写方式打开的文件被关闭（inotify 的 `IN_CLOSE_WRITE`）。不代表不会再被写：同一个文件可以再次打开续写 |
| `modified` | 内容被修改。还没送到的连续几次修改合并成一个事件 |
| `deleted` | 被删除，包括移出监听范围；`file` 是最后一次看到的属性 |

- 事件描述的是「匹配 `pattern` 的文件」这个集合的变化：改名后不再匹配是 `deleted`，改名后才匹配是 `created`。
- **平台不判断文件是否写完。** 一个日志文件算不算「不会再续写」取决于被测系统怎样轮转日志（改名后还写不写、关闭后会不会再打开），由节点自己判断，例如「已经被改名」「至少 N 秒没有 `modified`」，或者两者都要。
- 用 inotify 实现，**只在 Linux 的本地文件系统上可靠**：NFS 等网络文件系统上看不到别的机器做的修改。
- 递归时每个子目录占一个 inotify watch，一个用户的 watch 总数受系统上限 `/proc/sys/fs/inotify/max_user_watches` 限制，同时进行的监听数受 `max_user_instances` 限制；超过时抛出 `sfly.AgentError`，消息里写明是哪个上限。目录很多时调大上限，或者监听更深一层的目录、不递归。
- `timeout`：开始监听时最多等这么久。之后那台 Agent 会定期发心跳，超过 `timeout` 秒（None 时 30 秒）没有任何回应就认为连接中断并自动重连，重连 `timeout` 秒还没成功时抛出 `sfly.AgentUnreachable`；`timeout=None` 时一直重连。事件之间隔多久都不算超时。
- 迭代时才开始监听：目录不存在、不是目录或没有权限时抛出异常（`AgentFileNotFound` 等）。监听期间目录本身被删除或改名时，先给出里面文件的 `deleted`，再抛出 `sfly.AgentFileNotFound`。
- 本地调试时同样用 inotify 监听本机的目录（只支持 Linux），映射到本地目录的 Agent 也一样；没有连接，所以没有重连，节点读得太慢、内核的 inotify 队列溢出时同样重新给 `missed=True` 的快照。

### 执行命令：`exec`

```python
from typing import Annotated, TypedDict

from sfly import AgentName, Context, Doc, node


class CompressOutputs(TypedDict):
    compressed: Annotated[list[str], Doc("压缩后的文件路径")]


@node(title="压缩轮转日志")
def compress_rotated_logs(
    ctx: Context,
    source: Annotated[AgentName, Doc("日志所在的 Agent")],
    directory: Annotated[str, Doc("日志目录，source 所在机器上的绝对路径")] = "/var/log/app",
) -> CompressOutputs:
    """压缩另一台 Agent 上已经轮转出去的日志（app.log.1、app.log.2…）。

    原文件被替换成 .gz，gzip 的输出进入这个任务的日志。任何一个 gzip 退出码不是 0 时失败。
    """
    agent = ctx.agent(source)
    rotated = [
        f.path for f in agent.files.list(directory, "app.log.[0-9]*") if not f.path.endswith(".gz")
    ]
    for path in rotated:
        code = agent.exec.run(["gzip", "-9", "--verbose", path], timeout=600)
        if code != 0:
            raise RuntimeError(f"压缩 {path} 失败，gzip 退出码 {code}")
    return {"compressed": [f"{path}.gz" for path in rotated]}
```

| 方法 | 说明 |
|---|---|
| `exec.run(command, *, timeout, cwd=None, env=None)` | 在那台 Agent 上执行一条命令，等它结束，返回退出码（`int`） |

从 SDK 0.2.0 起可用，需要那台 Agent 支持能力 `exec`（0.2.0 及以上的 Agent）。

- `command` 是字符串时用 `/bin/sh -c` 执行；是字符串列表时第一项是程序（不含 `/` 时在那台 Agent 的 `PATH` 里找），其余是参数，不经过 shell。
- 命令在那台机器上以那台 Agent 进程的身份运行。`cwd` 是工作目录（那台机器上的绝对路径），默认 `/`；`env` 是在那台 Agent 进程的环境变量之上追加的环境变量。
- 返回退出码；被信号终止时为 128 + 信号值。退出码不是 0 不算失败，由节点自己检查。找不到程序、工作目录不存在时抛出 `AgentFileNotFound`，没有权限执行时抛出 `AgentPermissionDenied`。
- 命令的标准输出、标准错误逐行进入**这个任务**的日志（标准输出为 info，标准错误为 error），每行前面标上来自哪台 Agent，例如 `[Agent a-01] /var/log/app/app.log.1: 91.2% -- replaced with /var/log/app/app.log.1.gz`。返回值里没有输出：要拿结果时让命令把它写进文件，再用 `files` 读出来。
- 命令归属于调用它的任务：不占那台 Agent 的槽位，不在那台 Agent 上产生任务，运行监控页上也不出现新的节点。
- `timeout`（秒）必须给，没有默认值，不能传 `None`：它是命令最多运行多久。超过时命令连同它启动的子进程（同一个进程组里的进程）一起被结束（先 SIGTERM，那台 Agent 的宽限期过后 SIGKILL），抛出 `AgentTimeout`；超时之前的输出照常在日志里。
- 这个任务被取消、被停止子流程节点停止、失败或正常结束时（包括在后台线程里调用、节点没等它就返回了），还在运行的命令连同子进程一起被结束；两台 Agent 之间的连接断开时也一样，调用抛出 `AgentUnreachable`。
- 命令退出后，它留在后台的子进程也被结束，所以不能用它启动常驻进程（被测服务等）：那样的进程用标准节点 `start_process` 启动，把这个节点派到那台机器上（见[标准节点](standard-nodes.md)）。自己用 `setsid` 离开进程组的进程不在这个范围里，不要这样做。
- 本地调试时在本机执行：`ctx.agent()` 和映射到本地目录的 Agent 都在本机运行命令，后者的工作目录落在映射的目录里（`cwd="/srv"` 是 `<目录>/srv`），命令里写的路径不换算。日志里的行标上 `[本机]` 或 `[Agent 名称]`。

### 超时、取消与错误

- `timeout` 是等对方回应的上限（秒），默认 30，`None` 表示不限，必须大于 0。`files.stat` 是整个调用；`files.list` 是到第一项、以及相邻两项之间各自最多等多久。超时抛出 `sfly.AgentTimeout`。
- `files.read` 是到第一块、以及相邻两块之间各自最多等多久；`files.download` 是相邻两次进展之间（重连的每一步各自）最多等多久。
- `exec.run` 例外：`timeout` 必须给，是命令最多运行多久（见上文「执行命令」）。
- 任务被取消（或超时、被停止子流程节点停止）时，正在进行的调用立即结束并抛出 `sfly.Cancelled`，在后台线程里调用也一样。节点进程退出时调用随之放弃。
- 失败时抛出 `sfly.AgentError` 的子类，`kind` 区分原因，`agent` 是目标 Agent 的名称，消息写明是哪台 Agent。它们同时是对应的内置异常的子类，`except FileNotFoundError` 这样的写法也能捕获：

| 异常 | `kind` | 原因 |
|---|---|---|
| `AgentUnreachable`（`ConnectionError`） | `unreachable` | 连不通：两台 Agent 之间连不上，或那台 Agent 的端口没在监听（例如端口被占用）；也包括连不上自己所在的 Agent |
| `AgentUnsupported` | `unsupported` | 对方不支持：那台 Agent 的版本太旧，没有这项能力，要升级它 |
| `AgentFileNotFound`（`FileNotFoundError`） | `not_found` | 文件或目录不存在；`exec.run` 找不到程序、工作目录不存在 |
| `AgentFileMoved` | `moved` | `files.download` 重连续传时，源文件已经不在原来的路径上，在同一目录里也找不到（移到了别的目录） |
| `AgentPermissionDenied`（`PermissionError`） | `permission_denied` | 那台 Agent 进程没有权限 |
| `AgentTimeout`（`TimeoutError`） | `timeout` | 超过 `timeout` 秒没有回应；`exec.run` 的命令超过 `timeout` 秒没有结束 |
| `AgentNotReferenced` | `not_referenced` | 那台 Agent 不是通过「Agent」类型的参数拿到的 |
| `AgentError` | `invalid` | 参数不合法：例如要列出的路径不是目录，要读取、删除的是目录，要写入的路径是目录，`exec.run` 的工作目录不是目录 |
| `AgentError` | `failed` | 其它失败：例如下载期间源文件变了（见上文「读取与下载」）、那台 Agent 访问文件时出了其它错误 |

`kind` 的取值是固定的字符串，可以在代码里比较，例如 `error.kind == "failed"`。更新的 Agent 可能报出表里没有的 `kind`，抛出的也是 `AgentError`，按其它失败处理。

连不通的消息写明从哪台到哪台、地址和端口，例如 `从 Agent b-01 连不上 Agent a-01（地址 10.0.0.5，端口 50052）：…`，据此去查两台机器之间的防火墙。那台 Agent 已知不能被调用时（端口被占用、版本过旧不监听端口，Agent 页面上有提示），不去连接，直接抛出 `AgentUnreachable`（版本过旧时是 `AgentUnsupported`），消息写明原因。节点不捕获这些异常时，任务以 `node_error` 失败，消息就是异常的消息。

### 版本

- 节点所在的 Agent 和它访问的 Agent 都要是 0.2.0 及以上：更早的 Agent 不监听供其它 Agent 连接的端口，访问它时抛出 `AgentUnsupported`。
- 节点包在 `[tool.sfly]` 里声明 `requires-agent`（例如 `>=0.2.0`），平台在触发前就检查，不会运行到一半才失败：节点所在的 Agent 按控制面的版本检查（它会先自更新到控制面的版本），「Agent」类型的参数选的 Agent 按它最近一次注册时的版本检查；不满足时预检阻断，写明是哪台 Agent、需要哪个版本。参数引用入口参数时在触发时按实际值检查，值来自前面节点的输出时在派发时检查，不满足时任务以 `env_error` 失败。
- 某个能力在比你声明的版本更新的 Agent 上才有时，调高 `requires-agent`。

### 本地调试、测试与联调

- 本地调试（`sfly debug`、`sfly.testing.run_node`）没有 Agent：`ctx.agent()` 直接操作本机的文件系统。
- 另一台 Agent 由测试工具映射到本地目录：`run_node(..., agents={"a-01": tmp_path / "a"})` 或 `sfly debug <节点> --agent a-01=./a`。那台 Agent 上的绝对路径落在这个目录里：`/var/log/app.log` 是 `<目录>/var/log/app.log`，`FileInfo.path` 仍是那台 Agent 上的写法 `/var/log/app.log`。名称要通过「Agent」类型的参数传给节点，规则和在 Agent 上一样：参数里没有的名称抛出 `AgentNotReferenced`，参数里有但没有映射的抛出 `AgentUnreachable`（消息里写明怎样映射）。
- 本地调试时 `files.download` 的 `local_path` 就是本机上的路径，不经过映射：`download("/var/log/app.log", "out/app.log")` 把 `<目录>/var/log/app.log` 复制到工作目录下的 `out/app.log`。
- 联调（`sfly dev`）时开发版本在本机 Agent 上运行，`ctx.agent(名称)` 照常经本机 Agent 访问其它 Agent。

## 取消与清理

用户取消运行、任务超时（场景里这个节点写的超时，没有写就是节点类型用 `@node(timeout=…)` 声明的，都没有时是平台默认的 1 小时），或任务所在的子流程被场景里的停止子流程节点停止时，任务进入**收尾时间**。公开的接口只有这几样，都从 `sfly` 导入：

| 接口 | 用途 |
|---|---|
| `sfly.Cancelled` | 收尾时节点里抛出的异常，`BaseException` 的子类。节点自己发现该收尾了（例如循环里看到 `ctx.cancelled()` 为真），也直接 `raise sfly.Cancelled("……")` |
| `ctx.cancelled()` | 任务是不是进入了收尾时间（取消标记出现了）；不说明原因 |
| `sfly.testing.run_node(…, cancel_when=…, cancel_after=…, grace=…, signal_delay=…)` | 在单元测试里模拟取消，见下面的「`sfly.testing`：单元测试」 |

SIGTERM 怎么变成 `Cancelled`、清理期间不再抛第二次，由执行器负责，节点不用自己装信号处理函数。宽限期由 Agent 设（`--terminate-grace` / `SFLY_TERMINATE_GRACE`，默认 10 秒），节点里改不了。

**旧写法**：`sfly.context.cancelled_error(消息)` 不是公开接口，SDK 0.6.0 起弃用：直接 `raise sfly.Cancelled(消息)`，效果相同（处理它的 `except` / `finally` 里送达的 SIGTERM 不再抛第二次）。旧名照样能用，调用时任务日志里有一行来源 sdk、级别 WARN 的提示，写明改成什么、在哪一行。节点包要同时支持更早的 SDK（`requires-sdk` 低于 0.6.0）时继续用旧名：更早的 SDK 上节点自己 `raise sfly.Cancelled` 不记「已经抛出过」，随后的 SIGTERM 会把 `finally` 里的清理打断一次。

### 时序

| 时刻 | 平台做什么 | 节点这时 | 这次尝试记成 |
|---|---|---|---|
| 收尾开始 | Agent 写取消标记：`ctx.cancelled()` 从这一刻起为真；这个节点里新的 Agent 能力调用、产物下载一开始就抛出 `sfly.Cancelled`，正在进行的调用随之放弃 | 看到标记后不抛异常、当作做完了正常返回（哪怕写了成功的结果） | 按收尾的原因记：用户取消是已取消，超时是 `timeout`（按 `retries` 重试），被停止子流程节点停止是已停止；**不是成功**，输出丢弃 |
| 紧接着 | 向任务的进程树发 SIGTERM：执行器在节点的主线程里抛出 `sfly.Cancelled`（主线程正在处理一个 `Cancelled` 时不再抛；后台线程里收不到） | 抛出 `Cancelled`（自己抛的、或执行器抛的），`except` / `finally` / `with` 里的清理执行完结束；清理时又抛出别的异常 | 同上：不看节点写的结果；清理时的异常照常写完整的堆栈 |
| 收尾开始 + 宽限期（默认 10 秒） | 整棵进程树被强制杀掉（SIGKILL），节点和它起的子进程都在其中 | 还没结束：清理没做完的就没做了 | 同上 |
| 强制取消（宽限期内再执行一次 `sfly run cancel <运行>`） | 立即杀掉整棵进程树，不等宽限期 | — | 已取消 |
| Agent 自己退出（收到 SIGTERM 或 Ctrl-C、自更新） | 和上面一样先写标记、发 SIGTERM、宽限期后杀掉，但不上报结果 | — | `agent_lost`，按 `retries` 重试 |

结论：**收尾开始之后，节点怎么结束都不影响这次尝试的结局**：结局由收尾的原因决定，不会是成功，输出不会传给后面的节点。所以节点看到 `ctx.cancelled()` 为真时可以直接返回，也可以 `raise sfly.Cancelled(...)`，两种写法结局一样；要让 `finally` 里的清理执行（停后台进程、存现场），就抛出 `Cancelled`，或者把清理写在返回之前。收尾开始之前就已经结束的节点，按它自己的结果记（取消来晚了）。

本地调试一样：`sfly debug` 按 Ctrl-C、`sfly.testing.run_node` 的取消都按这张表走（先写取消标记，再发 SIGTERM，宽限期后强制杀掉；再按一次 Ctrl-C 是强制取消），结果的 `status` 是 `cancelled`。本地没有超时。

### 写法

- `Cancelled` 是 `BaseException` 的子类：`except Exception` 不会捕获它。清理代码写在 `finally` / `with` 里，会照常执行。
- 被终止不是节点出错：`Cancelled` 一直抛到执行器时，执行器不往标准错误写堆栈（标准错误来源的日志是 ERROR 级），只在日志里留一行 INFO，写明停在哪，例如 `任务被终止（SIGTERM），执行到 my_pkg.monitor.watch 第 57 行`（停在 SDK 或 Python 标准库里时，例如 `Event.wait`、`subprocess.run`、`Thread.join`、`asyncio.run`，写调用它的节点代码那一行；停在标准节点包 `sfly_std` 的辅助函数里（`wait_for_port`、`monitor_processes`、`run_command` 等，包括它们调到的 `psutil` 这类依赖）时同样写调用它的那一行节点代码，你直接调用的那个辅助函数（不是它里面再调的内部函数）写在后面：`任务被终止（SIGTERM），执行到 my_pkg.check.run 第 12 行（正在 sfly_std.waiting.wait_for_port 第 130 行）`，括号里的行号是那个函数里调用内部函数的那一行（随 `sfly-std` 的版本变）；你把辅助函数再包一层自己的工具模块时，写的是工具模块里调用它的那一行（最近的一帧你自己的代码）；你传给辅助函数的回调（`poll_until(回调)`）是你自己的代码，停在回调里就报回调那一行；标准节点（`shell` 这类）自己被终止时仍然指向包里；你自己的代码直接停在第三方库里时，写的是库里的位置）。被终止已经由任务状态（已停止、已取消、超时）表达，所以这一行不是 WARN，运行监控概览的「其他警告与错误」里不会出现它。节点自己捕获 `Cancelled` 后做的清理、自己写的日志照常；清理时又抛出别的异常，那个异常照常写完整的堆栈。
- 取消标记出现之后（取消、超时、被停止子流程节点停止都一样，不区分原因），SDK 在这个节点里不再发起新的 Agent 能力调用（`ctx.agent(…)`），也不再下载产物（`ctx.artifacts.download`）：新的调用和下载一开始就抛出 `sfly.Cancelled`。所以超时的节点在自己的 `finally` 里再从别的 Agent 拉日志、下载产物会失败；超时之后要留证据（拉日志、存现场），放在 always 节点里做，不要放在节点自己的 `finally` 里。
- 后台线程里收不到异常，用 `ctx.cancelled()` 轮询任务是否进入了收尾时间：取消、超时、被停止子流程节点停止下它都是真（Agent 都先写取消标记；Agent 自己退出时也一样），不说明原因；清理代码也可以靠它知道「平台留给收尾的时间不多了」，把等待压短（在 `finally` 里停几个服务，每个都用满宽限期的话，后面的来不及停）。
- 后台线程里正在进行的 Agent 能力调用在进入收尾时间时也会抛出 `sfly.Cancelled`。线程里没接住的 `Cancelled` 和主线程一样是正常终止：不写 ERROR 级的堆栈，只在日志里留一行 INFO，写明是哪个线程、停在哪，例如 `后台线程 poller：任务正在收尾或已结束，调用已放弃，执行到 my_pkg.watch.run 第 20 行`（节点模块导入了 `threading` 时；线程里别的异常照旧写堆栈）。
- 后台线程里的 `Cancelled` 经队列或 `Future.result()` 交给主线程重新抛出时，主线程已经在处理这个取消：随后送达的 SIGTERM 不再抛第二次，`except Cancelled` 和 `finally` 里的清理不会被再打断一次。主线程正在处理的是别的异常（节点自己出错了在清理）时，SIGTERM 照常抛出 `Cancelled`。
- 节点接住了 `Cancelled`（自己抛的或执行器抛的）、接着跑了：处理已经结束，之后再来的 SIGTERM 照常抛出 `Cancelled`。平台对一次取消、超时只发一次 SIGTERM，Agent 退出时会向还在宽限期里的执行器再发一次。
- 节点结束后还要存活的资源，由创建它的节点输出句柄，清理写成另一个节点，在场景里设为 always 节点（前面的节点失败或运行被取消时仍然执行）。

## `sfly.testing`：单元测试

```python
from pathlib import Path

from sfly.testing import run_node

from demo.example import countdown


def test_countdown(tmp_path: Path) -> None:
    result = run_node(countdown, {"name": "世界", "steps": 2, "interval": 0}, work_dir=tmp_path)

    assert result.status == "success", result.error
    assert result.outputs == {"greeting": "你好，世界", "ticks": 2}
    assert [(m.name, m.value) for m in result.metrics] == [("remaining", 1), ("remaining", 0)]


def test_countdown_cleans_up_when_cancelled(tmp_path: Path) -> None:
    result = run_node(
        countdown,
        {"name": "世界", "steps": 1000},
        cancel_when=lambda partial: bool(partial.progress),  # 第一次上报进度后取消
        work_dir=tmp_path,
    )

    assert result.status == "cancelled"
    assert "倒计时结束" in [line.message for line in result.logs]
```

`run_node(node, inputs=None, *, cancel_when=None, cancel_after=None, grace=10.0, signal_delay=0.0, work_dir=None, downloads=None, agents=None)` 在子进程里用和 Agent 相同的执行器执行节点，等它结束后返回 `Execution`：

- `node`：`@node` 函数（模块顶层），或入口字符串 `"模块:函数"`。
- `inputs`：输入，先按类型注解校验，不通过、或有节点没有声明的名字时 `status` 为 failed、`error.kind` 为 config_error，节点不执行。
- `cancel_when(partial)`：执行中定期以到目前为止的结果调用，返回 True 时取消；`cancel_after`：开始后这么多秒取消。取消与平台相同：节点里抛出 `Cancelled`，宽限期 `grace` 秒后强制杀掉。
- `signal_delay`：取消时写好取消标记之后过这么多秒才发 SIGTERM（默认 0，和平台一样紧接着发）。用来测试「标记已经设了、信号还没到」这一段：节点这时看得到 `ctx.cancelled()` 为真、还没收到 `Cancelled`。节点在这段时间里正常返回，结果照样是 `cancelled`（和平台一样，见「取消与清理」的时序表）；节点自己 `raise sfly.Cancelled` 之后，随后送达的 SIGTERM 不会打断它 `finally` 里的清理。从 SDK 0.6.0 起可用。

```python
def test_stops_ordering_as_soon_as_it_sees_the_cancel(tmp_path: Path) -> None:
    ready = tmp_path / "ready"
    result = run_node(
        place_orders,
        {"ready_file": str(ready)},
        cancel_when=lambda partial: ready.exists(),
        signal_delay=1,  # 先写取消标记，1 秒后才发 SIGTERM
        work_dir=tmp_path,
    )

    assert result.status == "cancelled"
    assert (tmp_path / "artifacts" / "results.json").exists()  # finally 里存的结果没被 SIGTERM 打断
```
- `work_dir`：任务工作目录，默认新建一个临时目录（不自动删除）；测试里传 pytest 的 `tmp_path`。
- `downloads`：产物引用 → 本地内容，给 `ctx.artifacts.download` 用。内容是 bytes / str（按 UTF-8）时就是产物的内容，是路径（`Path`）时取该文件，写法与 `ctx.artifacts.save` 相同。没有列出的引用照常下载。
- `agents`：Agent 名称 → 本地目录，给 `ctx.agent(名称)` 用（见「Agent 能力」的「本地调试、测试与联调」）。从 SDK 0.2.0 起可用。

```python
def test_count_lines(tmp_path: Path) -> None:
    ref = "http://sfly.example/tasks/t-1/artifacts/server.log"

    result = run_node(
        count_lines, {"log_file": ref}, downloads={ref: "a\nb\n"}, work_dir=tmp_path
    )

    assert result.outputs == {"lines": 2}
```

| `Execution` 的字段 | 内容 |
|---|---|
| `status` | `success`、`failed` 或 `cancelled` |
| `outputs` | 输出（仅成功时），否则 None |
| `error` | `NodeError(kind, message, type, traceback, location)`；`kind` 是 `node_error`（异常）、`config_error`（输入不合法）、`env_error`（没接住 `ctx.artifacts.save` 抛出的 `ArtifactLimitExceeded`，见「大小上限」）或 `cancelled`；`location` 是出错的位置（`模块.函数 第 N 行`，见上文「失败」），没有时为 `None` |
| `logs` | `LogLine(ts, source, level, message)` 的列表；`source` 是 stdout、stderr、sdk，或 system（平台写的提示，例如 `ctx.notify` 发给了不在名单里的机器人） |
| `progress` | `Progress(ts, current, total, message)` 的列表，保留每一次上报 |
| `metrics` | `MetricPoint(ts, name, kind, value, labels)` 的列表，保留每一次上报（未声明的、标签不合法的已丢弃）；`labels` 是这个点的标签（值都是字符串），不带标签时为 `{}` |
| `notifications` | `Notification(ts, bot, body)` 的列表：每次 `ctx.notify` 发给的飞书机器人名称和完整的请求体（文本、`sfly.feishu.card` 组装的卡片和原始消息都在里面，可以直接断言），没有真的发送（不是通过「飞书机器人」参数传入的机器人、不合格的原始消息不在里面，日志里有 warning）。从 SDK 0.3.0 起可用 |
| `actions` | `ActionRecord(id, kind, name, parent, depth, fields, ts, mono, result, reason, duration_ms)` 的列表：节点用 `ctx.action` 记录的动作和 `ctx.mark` 记录的标记（`kind` 是 `action` 或 `mark`），按 `id` 排列（`id` 的先后和时间的先后不一定一致，要按先后用 `mono`）。`parent` 是父动作的 `id`，最外层为 `None`；`fields` 是动作开始（标记发生）时给的字段加上动作的 `note()` 补充的（值都是字符串）；`result` 是 `success`、`failed` 或 `unfinished`，标记为 `None`；`duration_ms` 是按单调时钟算的耗时（毫秒），标记为 `None`；节点结束时还没结束的动作记为 `unfinished`。从 SDK 0.4.0 起可用 |
| `action_summary` | 最新的一份摘要 `ActionSummary(ts, total, marks, reported, capped_ts, names, running, recent, recent_failed)`：`marks` 是 `total` 里标记的个数，`names` 是每种名称的 `ActionCount(name, total, failed, reported, capped_ts)`（`reported` 是已经上报明细的个数，`total` 减去它就是只计数、没有明细的个数），`running` 是正在做的动作（节点结束以后为空），`recent`、`recent_failed` 是最近结束的 20 个、最近失败的 5 个（最近的在前）。标记算进 `total`、`reported`、`names` 和 `capped_ts`，不在 `running`、`recent` 里。摘要有变化时才发、每秒最多一次，所以执行中的 `action_summary` 可能比 `actions` 晚一秒；节点退出时会再发一次，结束以后的摘要是完整的。没有用过动作或标记时为 `None` |
| `artifacts` | 产物名称 → 本地文件路径 |
| `artifacts_dir`、`work_dir` | 产物目录、工作目录 |

`ts` 是 Unix 毫秒时间戳。

要发通知的节点（汇总节点等）：`notifications` 里每一项是机器人名称和完整的请求体，不用起任何服务。

```python
from pathlib import Path

import sfly
from sfly.testing import run_node

from demo.example import stress


def test_stress_alerts_the_bot_with_a_red_card(tmp_path: Path) -> None:
    result = run_node(stress, {"qps": 100, "alert_bot": "ops"}, work_dir=tmp_path)

    assert result.status == "success", result.error
    [notification] = result.notifications
    assert notification.bot == "ops"
    assert notification.body == sfly.feishu.card("压测告警", "**p99** 612 ms，超过 500 ms", "red")
```

### 造一份运行状态：`run_state`

测汇总节点（输入是 `RunState`）时，用 `sfly.testing.run_state` 造一份合法的运行状态，不用手写整个字典：

```python
from sfly.testing import run_node, run_state

from demo.summary import run_summary


def test_summary_names_the_failed_node() -> None:
    state = run_state(
        nodes={"fetch": "success", "pay": ("failed", "ValueError: 余额不足"), "tail": "skipped"},
        scenario="巡检",
        self_node="report",
    )
    result = run_node(run_summary, {"bot": "ops", "run": state})

    assert result.status == "success", result.error
    assert "付款" not in result.notifications[0].body  # 断言通知的内容
```

- `nodes` 是「节点 ID → 状态」的映射，顺序就是主链上的顺序；失败的节点写成 `("failed", "错误信息")`，错误类型默认 `node_error`，要指定写 `("failed", "任务超时", "timeout")`。状态取 `success`、`failed`、`skipped`、`cancelled`、`stopped`、`pending`、`running`、`dispatched`。
- `status`（运行的状态，默认 `running`）、`cancel`（取消人的名字，给了就带上取消请求）、`scenario`（场景名称）、`self_node`（引用状态的节点的 ID，它的状态是 `dispatched`，`self` 也填上）、`subflows`（子流程的名称 → 节点映射，生成带上级链实例、触发它的异步任务节点的链实例）。
- `failures`、`result_so_far`、错误的 `headline` 和 `message`（错误信息里从第一个独占一行的 `Traceback (most recent call last):`（或异常组的 `  + Exception Group Traceback …`）起是堆栈，不算异常信息，和控制面同一条规则）都按真实的规则算好；造出的值通过导出的 JSON Schema（`sfly/schemas/run-state.schema.json`）。自相矛盾的参数（运行已结束却还有进行中的节点、`status="success"` 却有失败的节点……）抛 `ValueError`。

## 命令行 `sfly`

在节点包目录里用 `uv run sfly <命令>` 运行；每个命令的完整参数见 `uv run sfly <命令> --help`。需要控制面地址的命令按 `--server` > 环境变量 `SFLY_SERVER` > `~/.sfly/agent.env`（`SFLY_HOME`）里的 `SFLY_CONTROL_PLANE_URL` 取值，`install.sh --dev` 安装的开发机不用传 `--server`。

| 命令 | 作用 |
|---|---|
| `sfly init <目录> [--name <包名>]` | 创建节点包目录：uv 工程、控制面的镜像与 sfly 索引配置、开发依赖、示例节点和测试、两份给 AI 编程助手的 skill（节点开发、操作平台）。包名默认是目录名 |
| `sfly debug <节点> [--params '<JSON>'] [--package-dir 节点包目录]` | 本地调试：在当前节点包目录的环境里执行一个节点，不经过控制面和 Agent |
| `sfly dev [节点包目录]` | 联调：把节点包目录以 `<包名>@dev` 装到本机 Agent（通过本机 Agent 的本地 socket） |
| `sfly build [节点包目录]` | 扫描 `@node`，构建节点包 `dist/<包名>-<版本>.sflypkg` |
| `sfly publish [节点包目录或 .sflypkg]` | 发布到控制面；给节点包目录时先构建 |
| `sfly skill update [--force] [--package-dir 节点包目录]` | 把节点包目录里的两份 skill（节点开发、操作平台）换成当前 SDK 版本的内容 |
| `sfly scenario`、`sfly run`、`sfly agent`、`sfly package`、`sfly api` | 操作平台：查看场景、运行、Agent、节点包，触发、等待、取消运行，读日志，pull / push 编辑场景，直接调用接口。见 [用命令行操作平台](platform-cli.md) |

### `sfly debug`

```sh
uv run sfly debug countdown --params '{"name": "世界", "steps": 5}'
```

- `--params` 是节点的输入（JSON 对象）：直接写 JSON 文本，或写 `@文件` 从文件读，`@-` 从标准输入读（和 `sfly api --body @文件` 一致，文件路径相对当前目录）。输入大（例如一份运行状态）时用文件：`sfly run show <运行> --state` 取到一次真实运行的状态，放进输入文件的对应键里，`uv run sfly debug run_summary --params @input.json`。文件不存在、读不了、不是合法的 JSON、不是 JSON 对象时以 2 退出，写明文件路径。

- 日志实时打印到标准错误；结束后在标准输出打印输出值（`输出：` 后的 JSON）、指标汇总表和运行目录。指标汇总表每个序列一行，带标签的指标在指标名后面跟标签值，例如 `conn_latency_ms{host=db-1,port=5432}`。
- 每次运行一个新目录 `.sfly/runs/<时间>-<节点>/`（目录名也是 `ctx.task.run_id`；`ctx.procs_dir` 是 `.sfly/procs/<目录名>/`），里面有产物（`artifacts/`）、标准输出 / 标准错误的副本（`stdout.log`、`stderr.log`）；日志、进度和指标经命名管道 `events.fifo` 读取，不另存文件。
- `--download <产物引用> <文件>`：节点用 `ctx.artifacts.download` 下载这个产物引用时，得到这个本地文件的内容；可以重复给出。文件不存在时以 2 退出。例如 `uv run sfly debug count_lines --params '{"log_file": "up"}' --download up ./server.log`。
- `--agent <名称>=<目录>`：把一台 Agent 映射到本地目录，节点用 `ctx.agent(名称)` 访问它时，那台 Agent 上的绝对路径落在这个目录里；可以重复给出。目录不存在时以 2 退出。例如 `uv run sfly debug find_logs --params '{"source": "a-01"}' --agent a-01=./fixtures/a-01`。从 SDK 0.2.0 起可用。
- `ctx.notify` 不真的发送：和日志一起实时打印一行 `通知  发给飞书机器人「<名称>」（本地调试不发送）：<请求体 JSON>`。从 SDK 0.3.0 起可用。
- 动作和标记和日志一起按写入的先后实时打印（不按事件里的时间戳排；同一批读到的行，时间戳不保证不减，相邻几行的时间可能略有倒退）：动作开始一行 `动作  开始 #<ID> <名称> <字段>`，结束一行 `动作  成功|失败|未结束 #<ID> <名称> <耗时> <字段> 原因：<失败原因>`，标记一行 `标记  <名称> <字段>`，按层级缩进（最多 3 层）。从 SDK 0.4.0 起可用。
- Ctrl-C 按平台的取消流程取消（节点里抛出 `Cancelled`，宽限期后强制杀掉），再按一次立即杀掉；节点结束后、打印结果期间的 Ctrl-C 被忽略。
- 退出码：成功 0，节点失败 1，参数不合法（包括输入里有节点没有声明的名字）或找不到节点 2，取消 130。

### `sfly dev`

- 本机要有已连上控制面的 Agent（`install.sh --dev` 安装）。
- Agent 以可编辑方式安装本地源码，注册为 `<包名>@dev`；在场景里选这个版本和本机 Agent 运行（浏览器里选，或者用命令行复制场景、改成开发版本再 `sfly run start --wait`，见 `sfly-platform` skill）。
- 只改函数体时，下一个任务直接用新代码；改了节点的参数、输出、指标声明、依赖或增删节点后重新运行 `sfly dev`。

### `sfly publish`

- 版本号取 `[project].version`。已发布的 `包名@版本` 不能覆盖：控制面拒绝时递增版本号再发布。

### `sfly skill update`

- 用当前安装的 SDK 带的内容整个替换 `.agents/skills/sfly-node-dev/` 和 `.agents/skills/sfly-platform/`（`.claude/skills/` 下同名的软链接不存在时一并创建；节点包目录里还没有的 skill 直接写入）。
- 每份 skill 单独检查：目录内容和上次写入的不同时不覆盖这一份，列出改动过的文件，最后以 1 退出，另一份照常更新；确认不需要这些改动后加 `--force`。自己的约定写在自己的其他 skill 里。
