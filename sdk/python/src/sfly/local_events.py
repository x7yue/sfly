"""本地执行读执行器留下的东西：事件管道、日志和记成的几种记录（#844 从 sfly.local 拆出）。"""

from __future__ import annotations

import bisect
import dataclasses
import json
import os
import queue
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import IO, Any, Literal

from sfly.actions import (
    MAX_NAME_CHARS,
    MAX_PROGRESS_MESSAGE_CHARS,
    MAX_REASON_CHARS,
    MAX_VALUE_CHARS,
)
from sfly.context import ACTION_RESULTS, ActionResult, monotonic_ms
from sfly.feishu import raw_message_problem, text_message

#: 一行日志的最大字节数；更长的行被拆成多行（与 Agent 相同）。
#: 事件管道里的日志（SDK 日志的消息、不认识的内容）也一样。
_MAX_LINE_BYTES = 64 * 1024
#: 事件管道一行的最大字节数；更长的一行整行丢弃，写一行警告日志，写明丢的是哪一种事件、
#: 后果是什么（与 Agent 相同，#674；Agent 写的来源是 agent，这里是 system）。
#: 这个数够不够用要看动作摘要（SDK 能写出的最长的一行）：摘要里每种动作名称一项，名称的种类
#: 没有上限的时候（旧版本的 SDK），名称每种都在文档上限以内、种类够多（约 2.5 万种）就超过
#: 4 MiB，整份摘要被丢弃，警告里写明丢的是动作摘要；名称的种类有上限、摘要有字节上界之后
#: （#726：名称最多 1000 种，一份摘要序列化之后不超过 1 MiB），新的 SDK 写的摘要碰不到这个上限。
_MAX_EVENT_LINE_BYTES = 4 * 1024 * 1024
#: 被丢弃的一行开头留下的字节数：认出 `type` 够了（与 Agent 相同）。固定大小，不随行的长度变。
_EVENT_HEAD_BYTES = 256
#: 执行器退出后，等待仍持有标准输出（或事件管道）的后台子进程关闭管道的最长时间（秒）。
_DRAIN_TIMEOUT = 2.0
#: 失败时附带的标准错误尾部的最大字节数。
_STDERR_TAIL_BYTES = 8 * 1024


def _split_line(line: bytes) -> list[bytes]:
    """一行（不含换行符）超过 `_MAX_LINE_BYTES` 字节时拆开，每段不超过它，拆在字符（UTF-8）边界上
    （与 Agent 相同，#622）；没超过的整行一段，空行也是一段。拆在哪里只取决于这一行的内容。
    本地执行不打码，不需要 Agent 那样带上下文。"""
    pieces: list[bytes] = []
    start = 0
    while len(line) - start > _MAX_LINE_BYTES:
        cut = start + _MAX_LINE_BYTES
        for _ in range(3):  # 一个字符最多 4 字节；连续的后续字节不是合法的 UTF-8 时不再退
            if cut > start and (line[cut] & 0xC0) == 0x80:
                cut -= 1
        pieces.append(line[start:cut])
        start = cut
    pieces.append(line[start:])
    return pieces


@dataclass(frozen=True)
class _Dropped:
    """事件管道里被丢弃的一行：只留下大小和开头的一小段，不留内容（与 Agent 相同，#674）。"""

    #: 这一行的字节数（不含换行）。
    size: int
    #: True：管道关闭时最后一行没有写完（没有换行结尾）；False：超过 `_MAX_EVENT_LINE_BYTES`
    #: （管道在超长行的中间关闭也算）。
    unfinished: bool = False
    #: 这一行开头最多 `_EVENT_HEAD_BYTES` 个字节（固定大小，不随行的长度变），只用来认出事件的种类，
    #: 不写进日志；没写完的一行不认种类，不留。
    head: bytes = b""


#: 超过上限被丢弃的一行：认出的事件种类（`type`）→ （叫什么，丢了以后会怎样）。种类的集合是
#: `_EVENT_HANDLERS` 的键，与 Agent 相同。警告里只写这些固定的文字，不写这一行的内容。
_DROPPED_KINDS: dict[str, tuple[str, str]] = {
    "log": ("日志", "这条日志没有记下来。日志写得太长，请拆开写"),
    "progress": ("进度", "进度没有更新，停在之前的一次"),
    "metric": ("指标", "这个指标点没有记下来"),
    "notify": ("通知", "这条通知没有发出"),
    "action_summary": (
        "动作摘要",
        "动作摘要没有更新，停在之前的一份（动作名称的种类太多，摘要太大了）",
    ),
    "action_start": ("动作开始的明细", "这条动作明细没有记下来"),
    "action_end": ("动作结束的明细", "这条动作明细没有记下来"),
    "mark": ("标记", "这条动作明细没有记下来"),
}
#: 认不出种类的一行。
_UNKNOWN_DROPPED = ("认不出种类的内容", "这一行开头认不出是哪一种事件，说不清丢掉的是什么")


def _kind_of_head(head: bytes) -> str | None:
    """从一行开头的一小段认出事件的种类（与 Agent 相同）：`{"type": "名字"` 开头（`type` 是
    第一个字段，前后可以有 JSON 允许的空白），名字是认识的种类。认不出（不是对象、`type` 不是
    第一个字段、种类不认识、开头被截断）是 None。不解析整行：这一行被丢了，也不是一个能解析的
    完整 JSON。"""
    space = b" \t\n\r"
    rest = head.lstrip(space)
    for token in (b"{", b'"type"', b":"):
        if not rest.startswith(token):
            return None
        rest = rest[len(token) :].lstrip(space)
    if not rest.startswith(b'"'):
        return None
    name, quote, _ = rest[1:].partition(b'"')
    kind = name.decode("utf-8", errors="replace")
    return kind if quote and kind in _DROPPED_KINDS else None


def _too_long_warning(kind: str | None, size: int) -> str:
    """超过上限的一行被丢弃时写的警告：只写种类、大小和上限；认得出种类时写这一种丢了以后会怎样。"""
    name, what = _DROPPED_KINDS.get(kind or "", _UNKNOWN_DROPPED)
    return (
        f"事件管道里的一行有 {size} 字节，超过上限 {_MAX_EVENT_LINE_BYTES} 字节，已丢弃："
        f"这一行是{name}，{what}"
    )


def _unfinished_warning(size: int) -> str:
    return f"事件管道关闭时最后一行没有写完（没有换行结尾，有 {size} 字节），已丢弃"


def _drop_total_warning(kind: str | None, lines: int, largest: int) -> str:
    name = _DROPPED_KINDS.get(kind or "", _UNKNOWN_DROPPED)[0]
    return f"这个任务事件管道里超过上限的{name}一共被丢弃了 {lines} 行，最大的一行有 {largest} 字节"


Status = Literal["running", "success", "failed", "cancelled"]


@dataclass(frozen=True)
class LogLine:
    """一行日志。`source`：stdout | stderr | sdk | system（平台写的提示）；
    `level`：debug | info | warn | error。"""

    ts: int
    source: str
    level: str
    message: str


@dataclass(frozen=True)
class Progress:
    """一次 `ctx.progress` 上报。"""

    ts: int
    current: float
    total: float | None
    message: str


@dataclass(frozen=True)
class MetricPoint:
    """一次 `ctx.metric` 上报（未声明的指标、非有限数值和标签不合法的点已被 `Context` 丢弃）。

    `labels` 是这个点的标签（值都是字符串），不带标签时为空。
    """

    ts: int
    name: str
    kind: str
    value: float
    labels: Mapping[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class Notification:
    """一次 `ctx.notify`：发给哪个飞书机器人（名称），和控制面会发出的完整请求体。

    本地调试不真的发送。
    """

    ts: int
    bot: str
    body: dict[str, Any]


@dataclass(frozen=True)
class ActionRecord:
    """一次 `ctx.action` 或 `ctx.mark`。

    - `id`：任务内递增的 ID（动作和标记共用）；`kind`：`action` 或 `mark`；
    - `parent`：父动作的 ID，最外层是 None；`depth`：层级，最外层是 0；
    - `fields`：字段（值都是字符串）：动作开始（标记发生）时给的，加上动作的 `note()` 补充的；
    - `ts`：动作开始或标记发生的时间，Unix 毫秒，Agent 时间（本地调试就是本机的系统时间）；
      `mono`：同一时刻单调时钟的读数（毫秒）；
    - `result`：`success`、`failed`、`unfinished`；还在进行的动作是 None，标记总是 None；
    - `reason`：失败的原因（`ValueError: 消息`、或 `fail()` 给的文字），其余为 None；
    - `duration_ms`：动作的耗时（毫秒，按单调时钟算，系统时间被改动也不受影响）；还在进行的动作
      是 None，标记总是 None。
    """

    id: int
    kind: Literal["action", "mark"]
    name: str
    parent: int | None
    depth: int
    fields: Mapping[str, str]
    ts: int
    mono: int
    result: ActionResult | None = None
    reason: str | None = None
    duration_ms: int | None = None


@dataclass(frozen=True)
class ActionCount:
    """摘要里一种名称的计数：`total` 个（动作和标记合计），其中 `failed` 个动作失败，
    `reported` 个上报了明细（包括失败的动作补发的）。
    `capped_ts`（Agent 时间）从这个时刻起这个名称只计数、没有明细（超过上限），没有时为 None。"""

    name: str
    total: int
    failed: int
    reported: int
    capped_ts: int | None = None


@dataclass(frozen=True)
class ActionSummary:
    """一份动作和标记的摘要（`action_summary`）：到目前为止的汇总，超过明细上限之后仍然准确。

    - `ts`：发出这份摘要的时间（Unix 毫秒）；
    - `total`：记录的动作和标记的个数，`marks`：其中标记的个数，`reported`：上报了明细的个数；
      `capped_ts`：第一个因为合计已满而被丢弃明细的时刻（之后仍可能有已上报的明细），
      没有丢弃过时为 None；
    - `names`：每种名称的计数（最多 1000 种，名称很长时更少）；`names_complete` 为 false 时
      还有名称没有列出，它们合计的个数、失败数、有明细的个数在 `unlisted`；
    - `failed`：全部名称合计失败的动作数（包括没有列出的名称）；
    - `running`：正在做的动作（最多 50 个，层级浅的优先，按 ID 排列）；
    - `recent`：最近结束的 20 个动作，最近的在前；`recent_failed`：最近失败的 5 个，最近的在前。

    标记算进 `total`、`reported`、`names` 和 `capped_ts`，不在 `running`、`recent` 里。
    """

    ts: int
    total: int
    marks: int
    reported: int
    capped_ts: int | None
    names: list[ActionCount]
    running: list[ActionRecord]
    recent: list[ActionRecord]
    recent_failed: list[ActionRecord]
    failed: int = 0
    names_complete: bool = True
    #: 没有列出的名称合在一起的 `total`、`failed`、`reported`；名称都列出了时为 None。
    unlisted: Mapping[str, int] | None = None


@dataclass(frozen=True)
class NodeError:
    """失败原因。`kind` 与平台的错误类型相同：`node_error`（节点抛出异常、执行器异常退出）、
    `config_error`（参数校验失败、输入里有节点没有声明的名字）、`env_error`（节点没接住
    `ctx.artifacts.save` 抛出的 `ArtifactLimitExceeded`，带 `type`、`traceback`、`location`）；
    `type` 是节点抛出的异常类名（node_error 和这种 env_error 有）。"""

    kind: str
    message: str
    type: str | None = None
    traceback: str = ""
    #: 出错的位置：节点代码里的那一行，「模块.函数 第 N 行」（node_error 才有，取不到是 None）。
    location: str | None = None


@dataclass
class Execution:
    """一次本地执行的结果（执行中是到目前为止的部分结果，`status` 为 running）。"""

    status: Status
    work_dir: Path
    outputs: dict[str, Any] | None = None
    error: NodeError | None = None
    logs: list[LogLine] = field(default_factory=list)
    progress: list[Progress] = field(default_factory=list)
    metrics: list[MetricPoint] = field(default_factory=list)
    notifications: list[Notification] = field(default_factory=list)
    actions: list[ActionRecord] = field(default_factory=list)
    action_summary: ActionSummary | None = None

    @property
    def artifacts_dir(self) -> Path:
        """产物目录（`ctx.artifacts` 保存的文件都在这里）。"""
        return self.work_dir / "artifacts"

    @property
    def artifacts(self) -> dict[str, Path]:
        """产物：名称（产物目录内用 / 分隔的相对路径）→ 本地文件路径，按名称排序。"""
        root = self.artifacts_dir
        if not root.is_dir():
            return {}
        files = sorted(p for p in root.rglob("*") if p.is_file())
        return {p.relative_to(root).as_posix(): p for p in files}


# ---- 执行 ----


def _now_ms() -> int:
    return int(time.time() * 1000)


_SDK_LEVELS = {
    "debug": "debug",
    "info": "info",
    "warn": "warn",
    "warning": "warn",
    "error": "error",
}


class _EventsPipe:
    """SDK 写入事件的命名管道（`SFLY_EVENTS`，与 Agent 相同，ADR 0015）。

    在启动执行器之前创建：先以非阻塞方式打开读端，再自己持有一个写端（没有任何写者时读端读到
    EOF），然后把读端改回阻塞模式交给读取线程。执行器退出后 `close_writer()`，其余写者也都关闭后
    读取线程结束。
    """

    def __init__(self, path: Path) -> None:
        path.unlink(missing_ok=True)
        os.mkfifo(path, 0o600)
        self.read_fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        self._write_fd: int | None = os.open(path, os.O_WRONLY | os.O_NONBLOCK)
        _grow_pipe(self.read_fd)
        os.set_blocking(self.read_fd, True)

    def close_writer(self) -> None:
        if self._write_fd is not None:
            os.close(self._write_fd)
            self._write_fd = None


def _grow_pipe(fd: int) -> None:
    """把管道容量调到 `/proc/sys/fs/pipe-max-size`；不支持或失败时保持默认。"""
    try:
        import fcntl

        size = int(Path("/proc/sys/fs/pipe-max-size").read_text(encoding="ascii"))
        fcntl.fcntl(fd, fcntl.F_SETPIPE_SZ, size)
    except (ImportError, AttributeError, OSError, ValueError):
        pass


def _optional_int(value: Any) -> int | None:
    return None if value is None else int(value)


def _name(value: Any) -> str:
    """动作、标记的名称：和控制面一样截到上限（SDK 发出来的可以比上限长，见 `sfly.actions`）。"""
    return str(value)[:MAX_NAME_CHARS]


def _fields(value: Any) -> dict[str, str]:
    """动作的字段：键和值和控制面一样截到上限（键和名称一个上限）。"""
    return {str(k)[:MAX_NAME_CHARS]: str(v)[:MAX_VALUE_CHARS] for k, v in (value or {}).items()}


def _clip_progress(text: str) -> str:
    """进度的说明：和控制面一样，超过上限时留前 `MAX_PROGRESS_MESSAGE_CHARS - 1` 个字符，
    末尾加「…」。"""
    if len(text) <= MAX_PROGRESS_MESSAGE_CHARS:
        return text
    return text[: MAX_PROGRESS_MESSAGE_CHARS - 1] + "…"


def _reason(value: Any) -> str | None:
    """失败的原因：和控制面一样，超过上限时留前 `MAX_REASON_CHARS - 1` 个字符、末尾加「…」。"""
    if value is None:
        return None
    text = str(value)
    return text if len(text) <= MAX_REASON_CHARS else text[: MAX_REASON_CHARS - 1] + "…"


def _result(value: Any) -> ActionResult:
    return ACTION_RESULTS[str(value)]


def _action_index(actions: list[ActionRecord], action_id: int) -> int:
    """`actions`（按 ID 升序）里 ID 不小于 `action_id` 的第一项的位置。"""
    return bisect.bisect_left(actions, action_id, key=lambda record: record.id)


def _action_record(
    entry: Mapping[str, Any], kind: Literal["action", "mark"], ts: int
) -> ActionRecord:
    """事件或摘要里的一项（不含结果）：`ts` 由调用方给，读事件时取事件里的 `ts`，事件没有 `ts` 时取
    读到它的时刻（见 `_event`），摘要里的项取它自己的 `ts`。"""
    return ActionRecord(
        id=int(entry["id"]),
        kind=kind,
        name=_name(entry["name"]),
        parent=_optional_int(entry.get("parent")),
        depth=int(entry.get("depth") or 0),
        fields=_fields(entry.get("fields")),
        ts=ts,
        mono=int(entry["mono"]),
    )


def _summary_record(entry: Mapping[str, Any]) -> ActionRecord:
    """摘要里的一项（正在做的、最近结束的）。"""
    record = _action_record(entry, "action", int(entry["ts"]))
    if "end_mono" not in entry:
        return record
    return dataclasses.replace(
        record,
        result=_result(entry["result"]),
        reason=_reason(entry.get("reason")),
        duration_ms=max(0, int(entry["end_mono"]) - record.mono),
    )


def _action_summary(ts: int, event: Mapping[str, Any]) -> ActionSummary:
    return ActionSummary(
        ts=ts,
        total=int(event["total"]),
        marks=int(event["marks"]),
        reported=int(event["reported"]),
        capped_ts=_optional_int(event.get("capped_ts")),
        names=[
            ActionCount(
                _name(n["name"]),
                int(n["total"]),
                int(n["failed"]),
                int(n["reported"]),
                _optional_int(n.get("capped_ts")),
            )
            for n in event["names"]
        ],
        running=[_summary_record(e) for e in event["running"]],
        recent=[_summary_record(e) for e in event["recent"]],
        recent_failed=[_summary_record(e) for e in event["recent_failed"]],
        failed=int(event.get("failed", 0)),
        names_complete=bool(event.get("names_complete", True)),
        unlisted=(
            {key: int(value) for key, value in event["unlisted"].items()}
            if event.get("unlisted")
            else None
        ),
    )


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} 不是合法的 JSON")


def _loads_strict(data: str | bytes) -> Any:
    """按 JSON 的规定读：`NaN`、`Infinity`、`-Infinity` 不是合法的 JSON（Python 的 `json.loads`
    默认接受），读取端当作不是 JSON，和 Agent 一样
    （共用用例表 testdata/local-protocol-cases.json）。"""
    return json.loads(data, parse_constant=_reject_constant)


class _Pump:
    """读取执行器的标准输出 / 标准错误和事件管道，转成日志、进度、指标。"""

    def __init__(
        self,
        execution: Execution,
        events: _EventsPipe,
        on_log: Callable[[LogLine], None] | None,
        on_progress: Callable[[Progress], None] | None,
        on_metric: Callable[[MetricPoint], None] | None,
        on_notify: Callable[[Notification], None] | None,
        on_action: Callable[[ActionRecord], None] | None,
        feishu_bots: list[str] | None,
    ) -> None:
        self._execution = execution
        self._events = events
        #: 读到的标准输出 / 标准错误的行和事件管道的行，各带读到它时的单调时钟读数（毫秒）。
        self._lines: queue.Queue[tuple[int, LogLine]] = queue.Queue()
        #: 事件管道的行；被丢弃的行（超过 `_MAX_EVENT_LINE_BYTES`、最后没写完）只留 `_Dropped`，
        #: 排在它原来的位置。
        self._event_lines: queue.Queue[tuple[int, bytes | _Dropped]] = queue.Queue()
        #: 超过上限被丢弃的行，按种类（None = 认不出）合计：（行数，最大的一行的字节数）。
        #: 每一种只在第一次写警告，读完时写合计（`drain`）。
        self._too_long: dict[str | None, tuple[int, int]] = {}
        self._readers: list[threading.Thread] = []
        self._on_log = on_log
        self._on_progress = on_progress
        self._on_metric = on_metric
        self._on_notify = on_notify
        self._on_action = on_action
        #: 这一次 `poll` 里读到的日志行、动作和标记的变化：(读到它时的单调时钟读数, 内容)，
        #: 按读到的先后交错着回调。
        self._changes: list[tuple[int, LogLine | ActionRecord]] = []
        #: 任务引用的飞书机器人；None 表示不知道输入的类型，不检查。
        self._feishu_bots = feishu_bots
        #: 标准错误最后的 `_STDERR_TAIL_BYTES` 字节（错误摘要用，不读 stderr.log）。
        self.stderr_tail = bytearray()
        self._start(self._read_events)

    def _start(self, target: Callable[[], None]) -> None:
        thread = threading.Thread(target=target, daemon=True)
        thread.start()
        self._readers.append(thread)

    def _read_events(self) -> None:
        partial = bytearray()
        #: 正在丢弃的一行（已经超过上限）：到现在为止的字节数，和这一行开头的一小段。
        discarding: int | None = None
        head = b""
        fd = self._events.read_fd
        try:
            while data := os.read(fd, 64 * 1024):
                read_at = monotonic_ms()
                pieces = data.split(b"\n")
                for index, piece in enumerate(pieces):
                    ended = index < len(pieces) - 1  # 最后一段后面没有换行，还没读完
                    if discarding is not None:
                        discarding += len(piece)
                        if ended:
                            self._event_lines.put((read_at, _Dropped(discarding, head=head)))
                            discarding = None
                        continue
                    partial += piece
                    if len(partial) > _MAX_EVENT_LINE_BYTES:
                        head = bytes(partial[:_EVENT_HEAD_BYTES])
                        if ended:
                            self._event_lines.put((read_at, _Dropped(len(partial), head=head)))
                        else:
                            discarding = len(partial)
                        partial.clear()
                    elif ended:
                        if partial:
                            self._event_lines.put((read_at, bytes(partial)))
                        partial.clear()
            # 管道关闭：还在丢弃的超长行、没有写完的最后一行都要说一声。
            if discarding is not None:
                self._event_lines.put((monotonic_ms(), _Dropped(discarding, head=head)))
            elif partial:
                self._event_lines.put((monotonic_ms(), _Dropped(len(partial), unfinished=True)))
        finally:
            os.close(fd)

    def read_pipe(self, pipe: IO[bytes], copy: Path, source: str, level: str) -> None:
        tail = self.stderr_tail if source == "stderr" else None

        def run() -> None:
            with pipe, copy.open("wb") as out:
                for raw in iter(pipe.readline, b""):
                    if tail is not None:
                        tail.extend(raw)
                        del tail[:-_STDERR_TAIL_BYTES]
                    out.write(raw)
                    out.flush()
                    line = raw[:-1] if raw.endswith(b"\n") else raw
                    if line.endswith(b"\r"):
                        line = line[:-1]
                    for chunk in _split_line(line):
                        text = chunk.decode("utf-8", errors="replace")
                        self._lines.put((monotonic_ms(), LogLine(_now_ms(), source, level, text)))

        self._start(run)

    def poll(self) -> None:
        """读出新增的事件和管道里的行；同一批内按读到的先后（单调时钟）排，和 Agent 一样：
        事件里的 `ts` 是 SDK 读的系统时钟，往回跳时不能拿它当先后。"""
        while True:
            try:
                self._changes.append(self._lines.get_nowait())
            except queue.Empty:
                break
        while True:
            try:
                read_at, raw = self._event_lines.get_nowait()
            except queue.Empty:
                break
            self._event(raw, read_at)
        changes, self._changes = self._changes, []
        # 日志和动作、标记的变化一起排（读到的时刻相同的保持读到的先后），打印时交错显示。
        for _, item in sorted(changes, key=lambda pair: pair[0]):
            if isinstance(item, LogLine):
                self._execution.logs.append(item)
                if self._on_log is not None:
                    self._on_log(item)
            elif self._on_action is not None:
                self._on_action(item)

    def drain(self) -> None:
        """执行器已退出：关掉自己的事件管道写端，等各个管道关闭（最多等一会儿），读完剩余内容。"""
        self._events.close_writer()
        deadline = time.monotonic() + _DRAIN_TIMEOUT
        for thread in self._readers:
            thread.join(max(0.0, deadline - time.monotonic()))
        self.poll()
        self._drop_totals()
        self.poll()
        self._end_unfinished_actions()

    def _warn(self, read_at: int, text: str) -> None:
        """平台写一行警告日志（来源 system、级别 warn）。"""
        self._changes.append((read_at, LogLine(_now_ms(), "system", "warn", text)))

    def _dropped(self, read_at: int, dropped: _Dropped) -> None:
        """事件管道里一行被丢弃：写一行警告。超过上限的行认出种类，写这一种丢了以后会怎样；同一种在这个任务里
        第一次丢时写完整的警告，之后只计数，读完时写一行合计（`_drop_totals`）。"""
        if dropped.unfinished:
            self._warn(read_at, _unfinished_warning(dropped.size))
            return
        kind = _kind_of_head(dropped.head)
        lines, largest = self._too_long.get(kind, (0, 0))
        self._too_long[kind] = (lines + 1, max(largest, dropped.size))
        if lines == 0:
            self._warn(read_at, _too_long_warning(kind, dropped.size))

    def _drop_totals(self) -> None:
        """读完了：这一种事件被丢弃过不止一行的，写一行合计（丢了几行、最大的一行多大）。"""
        read_at = monotonic_ms()
        for kind, (lines, largest) in self._too_long.items():
            if lines > 1:
                self._warn(read_at, _drop_total_warning(kind, lines, largest))
        self._too_long.clear()

    def _event(self, raw: bytes | _Dropped, read_at: int) -> None:
        """处理事件管道里的一行；`read_at` 是读到它时的单调时钟读数。
        `raw` 是 `_Dropped` 时是一行被丢弃了（太长、或最后没写完）。"""
        if isinstance(raw, _Dropped):
            self._dropped(read_at, raw)
            return
        try:
            event = _loads_strict(raw)
            handler = _EVENT_HANDLERS.get(event["type"])
            if handler is not None:
                handler(self, read_at, int(event.get("ts") or _now_ms()), event)
                return
        except (ValueError, TypeError, KeyError, AttributeError):
            pass
        # 不认识的内容原样记成一行 SDK 日志（太长就拆开，同下）。
        self._sdk_log(read_at, _now_ms(), "info", raw.decode("utf-8", errors="replace"))

    def _sdk_log(self, read_at: int, ts: int, level: str, text: str) -> None:
        """一条 SDK 日志；超过 `_MAX_LINE_BYTES` 字节时和标准输出的超长行一样拆成几条
        （与 Agent 相同，#674）：
        消息里的换行不拆，只按字节拆在字符边界上。"""
        encoded = text.encode("utf-8", errors="surrogatepass")
        if len(encoded) <= _MAX_LINE_BYTES:
            self._changes.append((read_at, LogLine(ts, "sdk", level, text)))
            return
        for piece in _split_line(encoded):
            line = LogLine(ts, "sdk", level, piece.decode("utf-8", errors="replace"))
            self._changes.append((read_at, line))

    def _log(self, read_at: int, ts: int, event: Mapping[str, Any]) -> None:
        level = _SDK_LEVELS.get(str(event.get("level", "")), "info")
        self._sdk_log(read_at, ts, level, str(event.get("message", "")))

    def _progress(self, read_at: int, ts: int, event: Mapping[str, Any]) -> None:
        total = event.get("total")
        progress = Progress(
            ts,
            float(event["current"]),
            None if total is None else float(total),
            _clip_progress(str(event.get("message", ""))),
        )
        self._execution.progress.append(progress)
        if self._on_progress is not None:
            self._on_progress(progress)

    def _metric(self, read_at: int, ts: int, event: Mapping[str, Any]) -> None:
        metric_kind = "counter" if event.get("kind") == "counter" else "gauge"
        labels = event.get("labels") or {}
        point = MetricPoint(
            ts,
            str(event["name"]),
            metric_kind,
            float(event["value"]),
            {str(k): str(v) for k, v in labels.items()},
        )
        self._execution.metrics.append(point)
        if self._on_metric is not None:
            self._on_metric(point)

    def _summary(self, read_at: int, ts: int, event: Mapping[str, Any]) -> None:
        self._execution.action_summary = _action_summary(ts, event)

    def _action_started(self, read_at: int, ts: int, event: Mapping[str, Any]) -> None:
        """`action_start` 和 `mark` 各记一项（动作开始、标记发生）。"""
        record = _action_record(event, "action" if event["type"] == "action_start" else "mark", ts)
        actions = self._execution.actions
        # 一般按 ID 递增到达；超过每种名称的上限、失败时补发的开始比后面的行早，插到该在的位置。
        if not actions or record.id > actions[-1].id:
            actions.append(record)
        else:
            actions.insert(_action_index(actions, record.id), record)
        self._changes.append((read_at, record))

    def _action_ended(self, read_at: int, ts: int, event: Mapping[str, Any]) -> None:
        actions = self._execution.actions
        index = _action_index(actions, int(event["id"]))
        if index == len(actions) or actions[index].id != int(event["id"]):
            return
        started = actions[index]
        reason = event.get("reason")
        ended = dataclasses.replace(
            started,
            fields={**started.fields, **_fields(event.get("fields"))},
            result=_result(event["result"]),
            reason=_reason(reason),
            duration_ms=max(0, int(event["mono"]) - started.mono),
        )
        actions[index] = ended
        self._changes.append((read_at, ended))

    def _end_unfinished_actions(self) -> None:
        """节点结束时还没结束的动作记为 `unfinished`，结束时间取现在；摘要里「正在做」清空。"""
        now_mono = monotonic_ms()
        actions = self._execution.actions
        for index, record in enumerate(actions):
            if record.kind == "action" and record.result is None:
                ended = dataclasses.replace(
                    record, result="unfinished", duration_ms=max(0, now_mono - record.mono)
                )
                actions[index] = ended
                if self._on_action is not None:
                    self._on_action(ended)
        summary = self._execution.action_summary
        if summary is not None:
            self._execution.action_summary = dataclasses.replace(summary, running=[])

    def _notify(self, read_at: int, ts: int, event: Mapping[str, Any]) -> None:
        """一次 `ctx.notify`：与控制面相同，只认任务引用的机器人，原始消息要合格，
        不发送的写一行警告。"""
        bot = str(event["bot"])
        if self._feishu_bots is not None and bot not in self._feishu_bots:
            return self._not_sent(
                read_at,
                ts,
                f"飞书机器人「{bot}」不是通过「飞书机器人」类型的参数传给这个节点的，"
                "把它声明成 sfly.FeishuBot 类型的参数",
            )
        if "message" in event:
            problem = raw_message_problem(event["message"])
            if problem is not None:
                return self._not_sent(read_at, ts, problem)
            body = event["message"]
        else:
            body = text_message(str(event["text"]), bool(event.get("at_all")))
        notification = Notification(ts, bot, body)
        self._execution.notifications.append(notification)
        if self._on_notify is not None:
            self._on_notify(notification)

    def _not_sent(self, read_at: int, ts: int, reason: str) -> None:
        line = LogLine(ts, "system", "warn", f"ctx.notify 的消息没有发送：{reason}")
        self._changes.append((read_at, line))


#: 读取端认识的事件类型 → 处理函数（`_Pump` 的方法；参数是读到这一行时的单调时钟读数、事件时间、
#: 解析后的事件）。
#: 事件类型的集合与 Agent 相同，两端对着 `testdata/local-protocol-cases.json` 核对：
#: 只在一端加一种事件，两端的测试会红。
_EVENT_HANDLERS: dict[str, Callable[[_Pump, int, int, Mapping[str, Any]], None]] = {
    "log": _Pump._log,
    "progress": _Pump._progress,
    "metric": _Pump._metric,
    "notify": _Pump._notify,
    "action_start": _Pump._action_started,
    "action_end": _Pump._action_ended,
    "mark": _Pump._action_started,
    "action_summary": _Pump._summary,
}
