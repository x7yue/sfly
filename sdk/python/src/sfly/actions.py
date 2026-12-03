"""动作与标记：记录节点此刻在做什么（规格 #345）。只用标准库（ADR 0002）。

**动作**是节点做的一件有开始和结束的事，带名称、开始和结束的时间、结果和几个说明字段；
**标记**只记一个时刻。平台只记录和展示它们，不从动作计算指标，失败的动作也不改变节点的状态。

    with ctx.action("下单", 订单=oid, 价格=price) as a:     # 正常结束是成功
        ...
        a.note(回报="已成交")        # 动作进行中补充字段
        a.fail("拒单：余额不足")      # 记为失败，不抛异常；动作在离开 with 时结束

    handle = ctx.action.start("保持", 时长="4h")   # 开始和结束不在同一段代码里
    ...
    handle.end()                                  # 或 handle.fail("原因")，也可以 handle.note(...)

    ctx.mark("收到第一笔成交", 订单=oid)           # 一个时刻

结果：

- 成功：`with` 正常结束，或调用了 `end()`；
- 失败：调用了 `fail()`，或 `with` 里抛出了 `Cancelled` 以外的异常；原因写成 `<异常类型>: <消息>`，
  异常照常往外抛。已经调用过 `fail()` 的动作，之后即使抛出 `Cancelled` 也还是失败；
- 未结束：`with` 里抛出了 `Cancelled`；节点进程被强制终止、任务结束时还没结束的动作，由读取事件的
  一方（控制面、本地调试）记为未结束。

父动作：默认是当前上下文里最内层、还没结束的 `with ctx.action(...)`，用 `contextvars`
实现，所以同一个线程、同一个 asyncio 任务里自动嵌套，新线程从最外层开始；with 里起的
asyncio 任务比 with 活得久时，跳过已经结束的。`start()` 返回的句柄不会自动成为别人的父动作，
需要时用 `parent=` 指定（`ctx.action.start(名称, parent=句柄)`、`ctx.mark(名称, parent=句柄)`）。

校验：名称为空（或只有空白）抛 `ValueError`，不是字符串抛 `TypeError`，调用时立即报错。
下面这些不报错，每种原因写一条 warn 日志（只写长度和上限，不写名称、字段值的内容）：
名称超过 64 个字符、
字段值（转成字符串后）超过 256 个字符（控制面先打码再截到上限，见下面的 `TRANSPORT_MARGIN_CHARS`）、
字段名超过 64 个字符、字段超过 8 个（多出的丢弃）。同一个句柄结束两次，第二次忽略，警告一次；
不同名称（动作和标记合计）超过 100 种时警告一次（名称里带了订单号这类每次都不同的内容，
变化的内容放进字段）。名称表（摘要里的 `names`）按第一次出现的先后进，最多 1000
种（`MAX_SUMMARY_NAMES`），
并且名称的字节数合计不超过 `NAMES_BUDGET_BYTES`（名称可以很长）；
放不下的名称并进共用的一份（摘要里写成
`unlisted`，不写名称，进程里也不记名称），再警告一次。

上限：每种名称最多上报 50000 个明细，合计最多 100000 个，动作和标记都算；超过以后只计数，
警告建议按批记录，每一笔动作的延迟用指标。超过每种名称的上限，每种名称警告一次，
按超过上限的那一个是动作还是标记分别写（标记没有结果，不补发）；超过合计上限，整个任务警告一次，动作和标记
都写。进不了名称表、并进共用那一份的名称合在一起当作一种名称，同样受每种名称的上限（合计最多上报
50000 个）。
失败的动作不受每种名称上限的限制：结束时把开始（带 `late`）和结束补上，直到合计 100000 个；
合计已满时补不上，明细被丢弃，也按合计上限警告。
正在做的动作、最近结束的 20 个、最近失败的 5 个、全部名称合计的失败数、
每种名称的总数（动作和标记合计）和失败的动作数
始终准确，由 `action_summary` 汇总发出：有变化时才发，每秒最多一次，节点进程退出时尽力再发一次。
一份摘要序列化之后（含换行）不超过 `MAX_SUMMARY_BYTES`（1 MiB），不论名称、字段、
失败原因写成什么样：
名称表最多占 `NAMES_BUDGET_BYTES`，三个列表放不下时按「最近失败的、正在做的、最近结束的」的先后留，
省去的在摘要里标明（`lists_trimmed`、`running_complete`）。

事件的格式（`action_start`、`action_end`、`mark`、`action_summary`）见 `sfly.context` 的模块说明。
"""

from __future__ import annotations

import atexit
import heapq
import itertools
import os
import threading
import time
from collections import deque
from collections.abc import Callable, Collection, Mapping
from contextvars import ContextVar, Token
from typing import Any

from sfly.context import ActionResult, Cancelled, _dumps, _EventWriter, _now_ms, monotonic_ms

# 下面的上限和 packages/schema/src/http/actions.ts 的 ACTION_LIMITS 一致
# （控制面按同一组执行），有测试检查。
#
# 名称、字段值、失败原因的上限由控制面执行：它先把 secret 值打码、
# 再截到上限。SDK 不知道哪些值是 secret，
# 也不知道节点开始之后才成为 secret 的值，在这里截断会把一个正好跨在截断处的 secret 值切成两半，
# 控制面只收到前半截，认不出来。所以 SDK 只在比上限多 `TRANSPORT_MARGIN_CHARS` 个字符处截断
# （传输的保护），
# 本地执行（`sfly.local`）记下的是和控制面一样截到上限之后的样子。

#: 名称最长的字符数，超过的截断。
MAX_NAME_CHARS = 64
#: 一个动作或标记最多的字段数（动作是开始时给的和 `note()` 补充的合计），多出的丢弃。
MAX_FIELDS = 8
#: 字段值（转成字符串后）最长的字符数，超过的截断。
MAX_VALUE_CHARS = 256
#: 失败原因最长的字符数，超过的截断：原因随摘要每秒发一次，不能无限长。
MAX_REASON_CHARS = 4096
#: 进度的说明文字（`ctx.progress` 的 `message`）最长的字符数
#: （`ACTION_LIMITS.progressMessageChars`，#744）：控制台显示的是一行说明；
#: 和失败原因一样由控制面先打码再截，SDK 只在比它多 `TRANSPORT_MARGIN_CHARS` 个字符处截断
#: （并警告一次），本地执行（`sfly.local`）记下的是截到上限之后的样子。
MAX_PROGRESS_MESSAGE_CHARS = 512
#: SDK 发出的名称、字段的键和值、失败原因最多比上面的上限多这么多个字符（更长的才由 SDK 截断）：
#: 控制面按原文的位置截到上限（先打码），所以每种写法（控制面认的原文、转义等，
#: 转义的写法可以比值本身长）的长度不超过这个余量的 secret 值，不论落在哪里都能整个认出来；
#: 某种写法比它还长的值，跨在传输上限处时可能留下这种写法开头的一段。
TRANSPORT_MARGIN_CHARS = 4096
#: 不同的名称超过这么多种时警告一次。
MAX_NAMES = 100
#: 摘要里最多列出的名称种类，按第一次出现的先后
#: （和控制面存下的一致，`ACTION_LIMITS.summaryNames`）：
#: 之后新出现的名称并进共用的一份（`unlisted`），不单独计数、不进摘要，SDK
#: 进程里记名称的表也不再增长
#: （每种名称最长 `MAX_NAME_CHARS + TRANSPORT_MARGIN_CHARS` 个字符，
#: 种类不设上限的话摘要和内存都随种类数一直涨）。
#: 共用的那一份当作一种名称：明细照常上报，同样受每种名称的上限（`MAX_PER_NAME`）
#: 和合计的上限（`MAX_TOTAL`）约束，
#: 失败的动作照常补发；合计、失败数照常统计。
MAX_SUMMARY_NAMES = 1000
#: 一份 `action_summary`（事件管道里的一行，含换行）最多多少字节，按写出去的字节算（转义也算）
#: （`ACTION_LIMITS.summaryBytes`）：名称、字段、失败原因在传输时各自可以比显示的上限多
#: `TRANSPORT_MARGIN_CHARS` 个字符，列满 1000 种名称和三个列表乘起来是几十 MiB，
#: 所以摘要自己要有字节上的上界。
#: 也不碰 Agent 一行的上限（#732）。
MAX_SUMMARY_BYTES = 1_048_576
#: 名称表（摘要里的 `names`）最多占多少字节（每一项按名称写出去的字节数加上计数的字段算，
#: 计数取最大的位数）：
#: 按第一次出现的先后进表，进了就不出，所以名称表的大小有上界；剩下的字节（`MAX_SUMMARY_BYTES`
#: 减去它和摘要的
#: 其余部分）给三个列表。名称几十个字符时 1000 种名称约 0.15 MiB，远小于这个预算，行为不变。
NAMES_BUDGET_BYTES = 524_288
#: 每种名称最多上报的明细个数。
MAX_PER_NAME = 50_000
#: 全部名称合计最多上报的明细个数。
MAX_TOTAL = 100_000
#: 摘要里「正在做」、「最近结束」、「最近失败」最多列出的个数。
RUNNING_LIMIT = 50
RECENT_LIMIT = 20
RECENT_FAILED_LIMIT = 5
#: 摘要最短的发送间隔（秒）。
SUMMARY_INTERVAL = 1.0

_SENT_NAME_CHARS = MAX_NAME_CHARS + TRANSPORT_MARGIN_CHARS
_SENT_VALUE_CHARS = MAX_VALUE_CHARS + TRANSPORT_MARGIN_CHARS
_SENT_REASON_CHARS = MAX_REASON_CHARS + TRANSPORT_MARGIN_CHARS

#: 当前上下文里最内层的、还在进行的 `with ctx.action(...)`（线程、asyncio 任务各有各的）。
_CURRENT: ContextVar[ActionScope | None] = ContextVar("sfly_action", default=None)

#: 摘要有变化、还没发出的 Actions：进程退出时发出（这里持有引用，节点函数返回后它们不会先被回收）。
_PENDING: set[Actions] = set()


def _json_len(value: object) -> int:
    """`value` 写进事件文件的字节数（和写入同一个编码，`sfly.context._dumps`）。"""
    return len(_dumps(value).encode("utf-8", errors="surrogatepass"))


#: 计数最多按这么多位算（10 的 15 次方个动作要跑好几年）。
_COUNTER_MAX = 10**15 - 1
#: 名称表里一项除了名称自己（含引号）之外最多占的字节：各个计数、时刻取最大的位数，
#: 加上项之间的分隔。
_NAME_ENTRY_OVERHEAD = (
    _json_len(
        {
            "name": "",
            "total": _COUNTER_MAX,
            "failed": _COUNTER_MAX,
            "reported": _COUNTER_MAX,
            "capped_ts": _COUNTER_MAX,
            "capped_mono": _COUNTER_MAX,
        }
    )
    - 2
    + 2
)


def _stamp() -> tuple[int, int]:
    """同一时刻的 Agent 时间（Unix 毫秒）和单调时钟读数（毫秒）。"""
    return _now_ms(), monotonic_ms()


def _reason(message: object) -> str:
    text = message if isinstance(message, str) else str(message)
    if len(text) > _SENT_REASON_CHARS:
        return text[: _SENT_REASON_CHARS - 1] + "…"
    return text


def _label(name: str, noun: str = "名称") -> str:
    """警告日志里引用的名称（`noun` 是它的叫法：名称、字段名）：不超过上限的原样
    （完整的 secret 值由控制面打码），更长的只写长度，
    不写截断后的内容（截断会把 secret 值切成两半，前半截认不出来）。"""
    if len(name) <= MAX_NAME_CHARS:
        return repr(name)
    return f"（{len(name)} 个字符的{noun}）"


def _exception_reason(exc_type: type[BaseException], exc: BaseException | None) -> str:
    detail = str(exc) if exc is not None else ""
    return _reason(f"{exc_type.__name__}: {detail}" if detail else exc_type.__name__)


class _NameStats:
    """一种名称的计数。"""

    __slots__ = ("capped", "display", "failed", "reported", "total")

    def __init__(self, display: str) -> None:
        #: 摘要里写的名称：这种名称第一次出现时完整的那个（控制面打码、截到上限之后显示）。
        self.display = display
        self.total = 0
        self.failed = 0
        #: 已上报明细的个数，包括失败时补发的：`total` 减去它，就是只计数、没有明细的个数。
        self.reported = 0
        #: 从什么时候起只计数：第一个没有上报明细的动作或标记的 (Agent 时间, 单调时钟读数)，
        #: 动作取开始的时刻，标记取它发生的时刻。
        self.capped: tuple[int, int] | None = None


class _Record:
    """一个动作或标记的状态。"""

    __slots__ = (
        "depth",
        "end_mono",
        "end_ts",
        "fields",
        "id",
        "key",
        "mono",
        "name",
        "notes",
        "parent",
        "reason",
        "reported",
        "result",
        "stats",
        "ts",
    )

    def __init__(
        self,
        id: int,
        parent: int | None,
        depth: int,
        name: str,
        fields: dict[str, str],
        ts: int,
        mono: int,
    ) -> None:
        self.id = id
        self.parent = parent
        self.depth = depth
        self.name = name
        #: 计数用的名称：同一种名称的计数、每种名称的上限都按它（
        #: 名称的前 `MAX_NAME_CHARS` 个字符，和控制面一致）。
        self.key = name[:MAX_NAME_CHARS]
        #: 这种名称的计数（超过 `MAX_SUMMARY_NAMES` 种之后的名称共用一份，不进摘要）；记录时才设。
        self.stats: _NameStats | None = None
        #: 动作开始（标记发生）时给的字段；`note()` 给动作补充的放在 `notes`。
        self.fields = fields
        self.notes: dict[str, str] = {}
        self.ts = ts
        self.mono = mono
        #: 是否上报了 `action_start` 或 `mark`（超过上限的没有）。
        self.reported = False
        self.result: ActionResult | None = None
        self.reason: str | None = None
        self.end_ts = 0
        self.end_mono = 0


def _depth_then_id(rec: _Record) -> tuple[int, int]:
    return rec.depth, rec.id


def _capped(stamp: tuple[int, int] | None) -> dict[str, int | None]:
    return {
        "capped_ts": stamp[0] if stamp else None,
        "capped_mono": stamp[1] if stamp else None,
    }


def _entry(rec: _Record) -> dict[str, Any]:
    """摘要里的一项：正在做的动作没有 `end_*`、`result`、`reason`。"""
    entry: dict[str, Any] = {
        "id": rec.id,
        "parent": rec.parent,
        "depth": rec.depth,
        "name": rec.name,
        "fields": {**rec.fields, **rec.notes},
        "ts": rec.ts,
        "mono": rec.mono,
    }
    if rec.result is not None:
        entry["end_ts"] = rec.end_ts
        entry["end_mono"] = rec.end_mono
        entry["result"] = rec.result
        entry["reason"] = rec.reason
    return entry


class Action:
    """`ctx.action.start(...)` 返回的句柄：之后调用 `end()` 或 `fail(原因)` 结束动作，
    动作进行中可以用 `note(**字段)` 补充字段。

    它不会自动成为别人的父动作；要让别的动作挂在它下面，给 `parent=`。
    同一个句柄只能结束一次：第二次调用被忽略并警告一次。
    """

    __slots__ = ("_actions", "_rec")

    def __init__(self, actions: Actions, rec: _Record) -> None:
        self._actions = actions
        self._rec = rec

    def note(self, **fields: object) -> None:
        """补充字段（与开始时给的字段合计最多 8 个，同名的覆盖）。"""
        self._actions._note(self._rec, fields)

    def end(self) -> None:
        """动作成功结束。"""
        self._actions._finish(self._rec, "success", None)

    def fail(self, message: object) -> None:
        """动作失败结束，`message` 是失败的原因。不抛异常。"""
        self._actions._finish(self._rec, "failed", _reason(message))


class ActionScope:
    """`with ctx.action(名称, **字段) as a:` 里的 `a`（也是 `ctx.action(...)` 的返回值）。

    `a.note(**字段)` 补充字段；`a.fail(原因)` 把动作记为失败但不抛异常，动作在离开 `with` 时才结束
    （多次调用保留第一次的原因）。
    """

    __slots__ = ("_actions", "_failure", "_fields", "_name", "_outer", "_rec", "_token")

    def __init__(self, actions: Actions, name: str, fields: dict[str, str]) -> None:
        self._actions = actions
        self._name = name
        self._fields = fields
        self._rec: _Record | None = None
        self._failure: str | None = None
        self._outer: ActionScope | None = None
        self._token: Token[ActionScope | None] | None = None

    def _started(self) -> _Record:
        if self._rec is None:
            raise RuntimeError("动作还没有开始：写成 `with ctx.action(...) as a:`，在 with 里用 a")
        return self._rec

    def note(self, **fields: object) -> None:
        """补充字段（与开始时给的字段合计最多 8 个，同名的覆盖）。"""
        self._actions._note(self._started(), fields)

    def fail(self, message: object) -> None:
        """把动作记为失败，不抛异常；动作在离开 `with` 时结束。"""
        rec = self._started()
        if rec.result is not None:
            self._actions._ignored(rec)
        elif self._failure is None:
            self._failure = _reason(message)

    def __enter__(self) -> ActionScope:
        if self._rec is not None:
            raise RuntimeError("同一个动作只能进入一次：每次用 `ctx.action(...)` 新建")
        actions = self._actions
        self._outer = _CURRENT.get()
        parent = actions._default_parent(self._outer)
        self._rec = actions._begin(self._name, self._fields, parent, mark=False)
        self._token = _CURRENT.set(self)
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> None:
        rec = self._started()
        if self._token is not None:
            try:
                _CURRENT.reset(self._token)
            except ValueError:
                # 在另一个上下文里退出（例如异步生成器的清理）：不能还原，直接设回外层。
                _CURRENT.set(self._outer)
        result: ActionResult
        reason = self._failure
        if exc_type is None:
            result = "failed" if reason is not None else "success"
        elif issubclass(exc_type, Cancelled) and reason is None:
            result = "unfinished"
        elif issubclass(exc_type, Cancelled):
            result = "failed"
        else:
            result, reason = "failed", _exception_reason(exc_type, exc)
        self._actions._finish(rec, result, reason)


class Actions:
    """`ctx.action`：`ctx.action(名称, **字段)` 返回 `with` 用的上下文管理器，
    `ctx.action.start(名称, parent=None, **字段)` 返回句柄，`ctx.mark(名称, ...)` 记标记。
    用法见模块说明（`sfly.actions`）。

    `writer` 是事件管道的写入端，`warn(原因, 名称, 消息)` 写一条警告日志
    （同一个原因和名称只写一次）。
    """

    def __init__(self, writer: _EventWriter, warn: Callable[[str, str, str], None]) -> None:
        self._events = writer
        self._warn = warn
        self._pid = os.getpid()
        self._lock = threading.Lock()
        self._ids = itertools.count(1)
        self._names: dict[str, _NameStats] = {}
        #: 名称表里各项占的字节数合计（`NAMES_BUDGET_BYTES` 的用量）。
        self._names_bytes = 0
        #: 进不了名称表（超过 `MAX_SUMMARY_NAMES` 种，或字节预算用完）的名称共用的一份计数：
        #: 当作一种名称（同样受每种名称的上限），在摘要里写成 `unlisted`，不写名称。
        self._overflow = _NameStats("")
        self._total = 0
        #: 全部名称合计失败的动作数（包括没进名称表的）。
        self._failed = 0
        #: 其中标记的个数。
        self._marks = 0
        self._reported = 0
        self._capped: tuple[int, int] | None = None
        self._running: dict[int, _Record] = {}
        self._recent: deque[_Record] = deque(maxlen=RECENT_LIMIT)
        self._recent_failed: deque[_Record] = deque(maxlen=RECENT_FAILED_LIMIT)
        # 摘要：有变化还没发出时 _dirty；至多一个定时器在等着发。
        self._dirty = False
        self._last_sent = -SUMMARY_INTERVAL
        self._timer: threading.Timer | None = None

    # ---- 公开接口 ----

    def __call__(self, name: str, /, **fields: object) -> ActionScope:
        """`with ctx.action("下单", 订单=oid) as a:`：块里做的是一个动作，进入开始，退出结束。"""
        name = self._check_name(name, "动作")
        return ActionScope(self, name, self._check_fields(fields, (), "动作"))

    def start(
        self,
        name: str,
        /,
        *,
        parent: Action | ActionScope | None = None,
        **fields: object,
    ) -> Action:
        """开始一个动作，返回句柄，之后调用 `end()` 或 `fail(原因)`。

        父动作默认是当前最内层的 `with ctx.action(...)`，`parent=` 显式指定。
        """
        name = self._check_name(name, "动作")
        clean = self._check_fields(fields, (), "动作")
        rec = self._begin(name, clean, self._parent_of(parent), mark=False)
        return Action(self, rec)

    def mark(
        self,
        name: str,
        /,
        *,
        parent: Action | ActionScope | None = None,
        **fields: object,
    ) -> None:
        """记一个时刻（标记）。"""
        name = self._check_name(name, "标记")
        clean = self._check_fields(fields, (), "标记")
        self._begin(name, clean, self._parent_of(parent), mark=True)

    # ---- 校验 ----

    def _check_name(self, name: object, what: str) -> str:
        if not isinstance(name, str):
            raise TypeError(f"{what}的名称必须是字符串，实际为 {name!r}")
        if not name.strip():
            raise ValueError(f"{what}的名称不能为空")
        if len(name) > MAX_NAME_CHARS:
            # 警告里不写名称的内容：截断可能把里面的 secret 值切成两半。
            self._warn(
                "name-too-long",
                "",
                f"{what}的名称有 {len(name)} 个字符，超过 {MAX_NAME_CHARS} 个字符的部分会被截断"
                "（名称写这件事是什么，细节放进字段）",
            )
            return name[:_SENT_NAME_CHARS]
        return name

    def _check_fields(
        self, fields: Mapping[str, object], taken: Collection[str], what: str
    ) -> dict[str, str]:
        """字段值转成字符串、截断；字段超过上限时丢弃多出的。`taken` 是已经有的键，
        `what`（动作、标记）写进警告。"""
        clean: dict[str, str] = {}
        if not fields:
            return clean
        keys = set(taken)
        for key, value in fields.items():
            if len(key) > MAX_NAME_CHARS:
                # 字段的键和名称一个做法：控制面先打码再按名称的上限截，
                # SDK 只在多出余量处截断；警告只写长度。
                self._warn(
                    "key-too-long",
                    "",
                    f"{what}的字段名有 {len(key)} 个字符，"
                    f"超过 {MAX_NAME_CHARS} 个字符的部分会被截断",
                )
                key = key[:_SENT_NAME_CHARS]
            if key not in keys:
                if len(keys) >= MAX_FIELDS:
                    self._warn(
                        "too-many-fields",
                        "",
                        f"{what}的字段超过 {MAX_FIELDS} 个，多出的已丢弃"
                        "（字段留给要查的内容，不要放整份数据）",
                    )
                    continue
                keys.add(key)
            text = value if isinstance(value, str) else str(value)
            if len(text) > MAX_VALUE_CHARS:
                self._warn(
                    "value-too-long",
                    "",
                    f"{what}的字段值有 {len(text)} 个字符，"
                    f"超过 {MAX_VALUE_CHARS} 个字符的部分会被截断"
                    f"（字段 {_label(key, '字段名')}）",
                )
                text = text[:_SENT_VALUE_CHARS]
            clean[key] = text
        return clean

    def _parent_of(self, parent: Action | ActionScope | None) -> _Record | None:
        """显式的父动作，没有给时取当前上下文里最内层、还没结束的 `with` 动作。"""
        if parent is None:
            return self._default_parent(_CURRENT.get())
        if not isinstance(parent, (Action, ActionScope)):
            raise TypeError(f"parent 必须是 ctx.action 给出的动作，实际为 {parent!r}")
        if parent._actions is not self:
            raise ValueError("parent 是另一个任务上下文里的动作")
        rec = parent._rec
        if rec is None:
            raise ValueError("parent 这个动作还没有开始")
        return rec

    def _default_parent(self, innermost: ActionScope | None) -> _Record | None:
        """当前上下文里最内层、属于自己、还没结束的 `with` 动作（规格 #345 的默认父动作）。"""
        # 跳过另一个 Context 的（同一进程里有两个），也跳过已经结束的：
        # with 里起的 asyncio 任务复制了上下文，可能比 with 活得久。
        while innermost is not None and (
            innermost._actions is not self
            or innermost._rec is None
            or innermost._rec.result is not None
        ):
            innermost = innermost._outer
        return innermost._rec if innermost is not None else None

    # ---- 开始、补充、结束 ----

    def _begin(
        self, name: str, fields: dict[str, str], parent: _Record | None, *, mark: bool
    ) -> _Record:
        """动作开始，或标记发生（`mark=True`：记一个时刻，不进入「正在做」）。"""
        ts, mono = _stamp()
        with self._lock:
            key = name[:MAX_NAME_CHARS]
            stats = self._names.get(key) or self._admit(name, key)
            stats.total += 1
            self._total += 1
            if mark:
                self._marks += 1
            rec = _Record(
                next(self._ids),
                parent.id if parent is not None else None,
                parent.depth + 1 if parent is not None else 0,
                name,
                fields,
                ts,
                mono,
            )
            rec.stats = stats
            # 共用的那一份（进不了名称表的名称）当作一种名称，同样受每种名称的上限。
            if stats.reported < MAX_PER_NAME and self._reported < MAX_TOTAL:
                stats.reported += 1
                self._reported += 1
                rec.reported = True
                self._events.write(self._start_event(rec, "mark" if mark else "action_start"))
            else:
                self._count_only(stats, rec, "标记" if mark else "动作")
            if not mark:
                self._running[rec.id] = rec
            self._changed()
        return rec

    def _admit(self, name: str, key: str) -> _NameStats:
        """第一次出现的名称（持有 `_lock`）：进名称表；表放不下（已经 `MAX_SUMMARY_NAMES` 种，
        或名称的字节
        预算用完）时并进共用的一份，各警告一次。"""
        room = NAMES_BUDGET_BYTES - self._names_bytes - _NAME_ENTRY_OVERHEAD
        if len(self._names) >= MAX_SUMMARY_NAMES:
            reason, cause = "names-over-cap", f"已超过 {MAX_SUMMARY_NAMES} 种"
        elif len(name) + 2 > room or _json_len(name) > room:
            reason, cause = "names-over-bytes", "的名称太长、名称表（摘要里每种名称一项）放不下了"
        else:
            self._names_bytes += _json_len(name) + _NAME_ENTRY_OVERHEAD
            stats = self._names[key] = _NameStats(name)
            if len(self._names) == MAX_NAMES + 1:
                self._warn(
                    "too-many-names",
                    "",
                    f"动作和标记的名称已超过 {MAX_NAMES} 种：名称里是不是带了订单号这类"
                    "每次都不同的内容？变化的内容放进字段"
                    "（ctx.action(名称, 订单=订单号)），名称只写这是一件什么事",
                )
            return stats
        self._warn(
            reason,
            "",
            f"动作和标记的名称{cause}：从这一种起的名称不进摘要的名称表，合并成一份"
            "「没有列出的名称」（合计、失败数仍然准确；明细照常上报，这一份合在一起当作一种名称，"
            f"同样最多上报 {MAX_PER_NAME} 个）。变化的内容放进字段，名称只写这是一件什么事",
        )
        return self._overflow

    def _count_only(self, stats: _NameStats, rec: _Record, what: str) -> None:
        """这个动作或标记的明细因为上限没有上报（记录时就超过上限，或失败的动作补发时合计已满）：
        记下从什么时候起只计数，第一次时警告；每种名称的警告按 `what`（动作、标记）分别写，
        合计上限的警告两种都写。"""
        if stats.capped is None:
            stats.capped = (rec.ts, rec.mono)
            if stats.reported >= MAX_PER_NAME:
                if what == "动作":
                    detail = (
                        f"（失败的动作仍会补上明细，直到合计 {MAX_TOTAL} 个）。"
                        "每一笔都记成动作会拖慢节点、也看不过来：按批记录动作，"
                        "每一笔的延迟用指标"
                    )
                else:
                    detail = f"。每一个都记成{what}会拖慢节点、也看不过来：按批记录{what}"
                if stats is self._overflow:
                    # 没有名称表里的名称可以指：共用的那一份合起来警告一次。
                    self._warn(
                        "unlisted-name-cap",
                        what,
                        f"没有列出的名称（不在摘要名称表里的）合计的明细已上报 {MAX_PER_NAME} 个，"
                        f"之后只计数、不再上报{detail}",
                    )
                else:
                    self._warn(
                        "name-cap",
                        rec.key,
                        f"{_label(rec.name)} 的明细已上报 {MAX_PER_NAME} 个，"
                        f"之后只计数、不再上报{detail}",
                    )
        if self._reported >= MAX_TOTAL and self._capped is None:
            self._capped = (rec.ts, rec.mono)
            self._warn(
                "total-cap",
                "",
                f"动作和标记的明细已上报 {MAX_TOTAL} 个，之后只计数、不再上报"
                "（正在做的动作、最近的动作和各名称的计数仍然准确）。"
                "按批记录动作和标记，每一笔动作的延迟用指标",
            )

    def _note(self, rec: _Record, fields: Mapping[str, object]) -> None:
        with self._lock:
            if rec.result is not None:
                self._ignored(rec)
                return
            rec.notes.update(
                self._check_fields(fields, rec.fields.keys() | rec.notes.keys(), "动作")
            )
            self._changed()

    def _finish(self, rec: _Record, result: ActionResult, reason: str | None) -> None:
        ts, mono = _stamp()
        with self._lock:
            if rec.result is not None:
                self._ignored(rec)
                return
            rec.result, rec.reason, rec.end_ts, rec.end_mono = result, reason, ts, mono
            del self._running[rec.id]
            self._recent.append(rec)
            stats = rec.stats
            assert stats is not None
            if result == "failed":
                stats.failed += 1
                self._failed += 1
                self._recent_failed.append(rec)
            if rec.reported:
                self._events.write(self._end_event(rec))
            elif result == "failed":
                # 超过每种名称的上限、没有上报开始的动作，失败了就补上，直到合计上限：
                # 先补开始（动作真正开始的时刻，带 late），再写结束。
                if self._reported < MAX_TOTAL:
                    stats.reported += 1
                    self._reported += 1
                    self._events.write(self._start_event(rec, "action_start", late=True))
                    self._events.write(self._end_event(rec))
                else:
                    self._count_only(stats, rec, "动作")
            self._changed()

    def _ignored(self, rec: _Record) -> None:
        self._warn(
            "already-ended",
            rec.key,
            f"动作 {_label(rec.name)} 已经结束，再次结束（或 note、fail）被忽略",
        )

    # ---- 事件 ----

    @staticmethod
    def _start_event(rec: _Record, kind: str, *, late: bool = False) -> dict[str, Any]:
        event: dict[str, Any] = {
            "type": kind,
            "ts": rec.ts,
            "mono": rec.mono,
            "id": rec.id,
            "parent": rec.parent,
            "depth": rec.depth,
            "name": rec.name,
            "fields": rec.fields,
        }
        if late:
            event["late"] = True
        return event

    @staticmethod
    def _end_event(rec: _Record) -> dict[str, Any]:
        return {
            "type": "action_end",
            "ts": rec.end_ts,
            "mono": rec.end_mono,
            "id": rec.id,
            "result": rec.result,
            "reason": rec.reason,
            "fields": rec.notes,
        }

    def _summary_event(self) -> dict[str, Any]:
        """一份摘要，序列化之后（含换行）不超过 `MAX_SUMMARY_BYTES`：名称表受 `MAX_SUMMARY_NAMES`
        种和
        `NAMES_BUDGET_BYTES` 字节的限制（进表时就定了），
        三个列表装不下的部分省去（`_fit_lists`）。"""
        ts, mono = _stamp()
        unlisted = self._overflow
        event: dict[str, Any] = {
            "type": "action_summary",
            "ts": ts,
            "mono": mono,
            "total": self._total,
            "marks": self._marks,
            "reported": self._reported,
            **_capped(self._capped),
            # 全部名称合计失败的动作数：没进名称表的名称的失败也在里面。
            "failed": self._failed,
            # 名称表是不是全部的名称；不是时，没进表的名称合计有多少（个数、其中失败的、有明细的）。
            "names_complete": unlisted.total == 0,
            "unlisted": (
                None
                if unlisted.total == 0
                else {
                    "total": unlisted.total,
                    "failed": unlisted.failed,
                    "reported": unlisted.reported,
                }
            ),
            "names": [
                {
                    "name": s.display,
                    "total": s.total,
                    "failed": s.failed,
                    "reported": s.reported,
                    **_capped(s.capped),
                }
                for s in self._names.values()
            ],
            # 先按这两项写成「最长的」那个值（false 比 true 多一个字节）算字节预算，
            # 装完列表再改成实际的：实际的摘要只会比算的小。
            "running_complete": False,
            "lists_trimmed": False,
            "running": [],
            "recent": [],
            "recent_failed": [],
        }
        self._fit_lists(event)
        return event

    def _fit_lists(self, event: dict[str, Any]) -> None:
        """把三个列表装进摘要里还剩的字节：按「最近失败的、正在做的、最近结束的」的先后留，每个列表按它自己的
        先后（最近的在前、层级浅的在前）一项一项装，装不下一项就停，后面的列表也不再装（省去的是优先级低的）。
        每项都只量一次、用完就丢，内存不随省去的项涨。省去了就标明：`running_complete` 为
        false（正在做的没列全，
        也包括超过 50 个的情况），`lists_trimmed` 为 true（三个列表里有因为字节预算被省去的）。"""
        room = MAX_SUMMARY_BYTES - 1 - _json_len(event)  # 1：行尾的换行
        running = heapq.nsmallest(RUNNING_LIMIT, self._running.values(), key=_depth_then_id)
        sources: tuple[tuple[str, Collection[_Record]], ...] = (
            ("recent_failed", list(reversed(self._recent_failed))),
            ("running", running),
            ("recent", list(reversed(self._recent))),
        )
        exhausted = False
        for key, records in sources:
            taken: list[tuple[_Record, dict[str, Any]]] = []
            for rec in records:
                if exhausted:
                    break
                entry = _entry(rec)
                cost = _json_len(entry) + 2  # 项之间的分隔
                if cost > room:
                    exhausted = True
                    break
                room -= cost
                taken.append((rec, entry))
            if key == "running":
                taken.sort(key=lambda item: item[0].id)
            event[key] = [entry for _, entry in taken]
            if len(taken) < len(records):
                event["lists_trimmed"] = True
        event["running_complete"] = len(event["running"]) >= len(self._running)

    # ---- 摘要：有变化时发，每秒最多一次，退出时再发一次 ----

    def _changed(self) -> None:
        """摘要有变化了（持有 `_lock`）：距上一次满一秒就立即发，否则排一个定时器，到点再发。"""
        if not self._dirty:
            self._dirty = True
            _PENDING.add(self)
        if self._timer is not None or os.getpid() != self._pid:
            return
        self._send_or_wait()

    def _send_or_wait(self) -> None:
        wait = self._last_sent + SUMMARY_INTERVAL - time.monotonic()
        if wait <= 0:
            self._send_summary()
            return
        self._timer = threading.Timer(wait, self._on_timer)
        self._timer.daemon = True
        self._timer.start()

    def _send_summary(self) -> None:
        self._dirty = False
        _PENDING.discard(self)
        self._last_sent = time.monotonic()
        self._events.write(self._summary_event())

    def _on_timer(self) -> None:
        with self._lock:
            self._timer = None
            if self._dirty:
                try:
                    self._send_or_wait()
                except OSError:
                    # 管道已经断了（Agent 不在）：节点自己下一次写入会报错，这个线程里不用再报一次。
                    pass

    def flush(self) -> None:
        """进程退出时：还有没发出的变化就立即发出（尽力：写不出去时放弃）。"""
        if os.getpid() != self._pid:
            return
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            if self._dirty:
                try:
                    self._send_summary()
                except OSError:
                    pass


def _flush_pending() -> None:
    for actions in list(_PENDING):
        actions.flush()


atexit.register(_flush_pending)
