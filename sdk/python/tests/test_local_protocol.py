"""本地协议（docs/ARCHITECTURE.md §5.4）的两个读取端之一：本地调试（`sfly.local`）。

另一个读取端是 Agent（agent/src/local_protocol_tests.rs）。两端各有一份读取实现，
跑同一份用例表 testdata/local-protocol-cases.json：事件管道的一行读成什么、退出码和 output.json
怎么判成结果、两边各抄一份的常量，以及两端认识的事件类型集合。用例让假执行器
（testdata/local-protocol-executor.sh）做执行器那一端的事，`sfly.local.execute` 读它留下的东西。
"""

from __future__ import annotations

import json
import os
import queue
import threading
import time
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from sfly import Cancelled, Metric, local, local_events
from sfly.context import Context, TaskInfo
from sfly.local import ActionRecord, Execution

TESTDATA = Path(__file__).resolve().parents[3] / "testdata"
EXECUTOR = TESTDATA / "local-protocol-executor.sh"


def expand(value: Any) -> Any:
    """用例里的字符串可以写成 {"$repeat": 单元, "times": 次数, ...} 或 {"$char": "码点 ..."}
    （见用例表的说明），先展开。"""
    if isinstance(value, list):
        return [expand(v) for v in value]
    if isinstance(value, dict):
        if "$char" in value:
            return "".join(chr(int(code, 16)) for code in value["$char"].split())
        if "$repeat" in value:
            return (
                value.get("prefix", "")
                + value["$repeat"] * value["times"]
                + value.get("suffix", "")
            )
        return {k: expand(v) for k, v in value.items()}
    return value


FILE: dict[str, Any] = expand(
    json.loads((TESTDATA / "local-protocol-cases.json").read_text("utf-8"))
)
EVENT_CASES: list[dict[str, Any]] = FILE["event_cases"]
RESULT_CASES: list[dict[str, Any]] = FILE["result_cases"]
KNOWN_EVENT_CASES: list[dict[str, Any]] = FILE["known_differences"]["event_cases"]
KNOWN_RESULT_CASES: list[dict[str, Any]] = FILE["known_differences"]["result_cases"]
CANCEL_CASES: list[dict[str, Any]] = FILE["cancel_cases"]
SECTIONS = ("logs", "progress", "metrics", "notifications", "actions", "action_summary")
DEFAULT_OUTPUT = '{"status":"success","outputs":{}}'
SUCCESS: dict[str, Any] = {"status": "success", "outputs": {}}
#: 执行器异常退出的上报文字：「<前缀><退出状态><分隔>标准错误尾部」，退出状态两端的写法不同。
ABNORMAL_EXIT = ("执行器异常退出（", "），没有写出结果\n\n")


def ids(cases: list[dict[str, Any]]) -> list[str]:
    return [case["name"] for case in cases]


# ---- 跑一个用例 ----


class Observed:
    """本地调试读到的东西，已经整理成用例表里 expect 的形状。"""

    def __init__(self, execution: Execution, actions: list[ActionRecord]) -> None:
        self.execution = execution
        self.actions = actions

    def sections(self) -> dict[str, Any]:
        e = self.execution
        summary = e.action_summary
        return {
            "logs": [
                {"source": x.source, "level": x.level, "message": x.message, "ts": x.ts}
                for x in e.logs
            ],
            "progress": [
                {
                    "type": "progress",
                    "current": x.current,
                    "total": x.total,
                    "message": x.message,
                    "ts": x.ts,
                }
                for x in e.progress
            ],
            "metrics": [
                {
                    "type": "metric",
                    "name": x.name,
                    "kind": x.kind,
                    "value": x.value,
                    "labels": [[k, v] for k, v in sorted(x.labels.items())],
                    "ts_s": x.ts // 1000,
                }
                for x in e.metrics
            ],
            "notifications": [
                {"type": "notify", "bot": x.bot, "ts": x.ts} for x in e.notifications
            ],
            "actions": [action_item(x) for x in self.actions],
            "action_summary": (
                None
                if summary is None
                else {
                    "type": "action_summary",
                    "total": summary.total,
                    "marks": summary.marks,
                    "reported": summary.reported,
                    "ts": summary.ts,
                }
            ),
        }

    def result(self) -> dict[str, Any]:
        e = self.execution
        if e.status == "success":
            return {"status": "success", "outputs": e.outputs}
        assert e.error is not None, e
        # Agent 把 traceback 接在 message 后面一起上报；本地调试分开存，这里按同样的规则接起来。
        report = e.error.message
        if e.error.traceback:
            report += "\n\n" + e.error.traceback.rstrip()
        prefix, separator = ABNORMAL_EXIT
        if report.startswith(prefix) and separator in report:
            tail = report.partition(separator)[2]
            return {
                "status": "failed",
                "kind": e.error.kind,
                "abnormal_exit": {"stderr_tail": tail},
            }
        return {
            "status": "failed",
            "kind": e.error.kind,
            "report": report,
            "location": e.error.location,
        }


def action_item(record: ActionRecord) -> dict[str, Any]:
    """动作和标记每次变化时的记录，整理成 Agent 转发的明细事件的样子（读不出的键见 not_shown）。"""
    fields = [[k, v] for k, v in record.fields.items()]
    if record.kind == "mark":
        return {
            "type": "mark",
            "id": record.id,
            "parent": record.parent,
            "depth": record.depth,
            "name": record.name,
            "fields": fields,
            "ts": record.ts,
            "mono": record.mono,
        }
    if record.result is None:
        return {
            "type": "action_start",
            "id": record.id,
            "parent": record.parent,
            "depth": record.depth,
            "name": record.name,
            "fields": fields,
            "ts": record.ts,
            "mono": record.mono,
        }
    assert record.duration_ms is not None
    return {
        "type": "action_end",
        "id": record.id,
        "result": record.result,
        "reason": record.reason,
        "fields": fields,
        "ts": record.ts,
        "mono": record.mono + record.duration_ms,
    }


def run(case: dict[str, Any], tmp_path: Path) -> tuple[Observed, tuple[int, int]]:
    """让假执行器按 `case` 做一遍，返回读到的东西和这次执行前后的时间（Unix 毫秒）。"""
    root = tmp_path / "executor"
    (root / "bin").mkdir(parents=True)
    (root / "case").mkdir()
    (root / "bin" / "python").symlink_to(EXECUTOR)
    files = {
        # events_tail：最后一段没有换行（执行器没写完就退出了）。
        "events.jsonl": "".join(line + "\n" for line in case.get("events", []))
        + case.get("events_tail", "")
        if "events" in case or "events_tail" in case
        else None,
        "stdout": case.get("stdout"),
        "stderr": case.get("stderr"),
        "output.json": case.get("output", DEFAULT_OUTPUT),
        "exit-code": str(case["exit_code"]) if "exit_code" in case else None,
    }
    for name, content in files.items():
        if content is not None:
            (root / "case" / name).write_text(content, encoding="utf-8", newline="")
    actions: list[ActionRecord] = []
    before = int(time.time() * 1000)
    execution = local.execute(
        "case:run",
        {},
        tmp_path / "work",
        python=str(root / "bin" / "python"),
        on_action=actions.append,
    )
    after = int(time.time() * 1000)
    return Observed(execution, actions), (before, after)


# ---- 比较 ----


def without_not_shown(expected: Any, hidden: list[str]) -> Any:
    """去掉 expect 里本端读不出的键（`not_shown`，写法：类型.键）。"""
    if isinstance(expected, list):
        return [without_not_shown(item, hidden) for item in expected]
    if isinstance(expected, dict) and "type" in expected:
        return {k: v for k, v in expected.items() if f"{expected['type']}.{k}" not in hidden}
    if isinstance(expected, dict):
        return {k: without_not_shown(v, hidden) for k, v in expected.items()}
    return expected


def entry_problems(
    expected: dict[str, Any], actual: dict[str, Any], window: tuple[int, int]
) -> list[str]:
    """条目里写了的键才比较；ts 是 "now"（ts_s 同理，单位秒）时看是否落在这次执行的前后之间。"""
    problems = []
    for key, want in expected.items():
        got = actual.get(key, "<没有>")
        if want == "now":
            low, high = window if key == "ts" else (window[0] // 1000, window[1] // 1000)
            if not isinstance(got, int) or not low <= got <= high:
                problems.append(f"{key}: 应在 {low}..{high} 之间，实际是 {got!r}")
        elif got != want:
            problems.append(f"{key}: 应为 {want!r}，实际是 {got!r}")
    return problems


def section_problems(name: str, expected: Any, actual: Any, window: tuple[int, int]) -> list[str]:
    if isinstance(expected, list) and isinstance(actual, list):
        if len(expected) != len(actual):
            return [f"{name}: 应有 {len(expected)} 条，实际 {len(actual)} 条：{actual!r}"]
        return [
            f"{name}[{i}] {problem}"
            for i, (want, got) in enumerate(zip(expected, actual, strict=True))
            for problem in entry_problems(want, got, window)
        ]
    if isinstance(expected, dict) and isinstance(actual, dict):
        return [f"{name} {p}" for p in entry_problems(expected, actual, window)]
    return [] if expected == actual else [f"{name}: 应为 {expected!r}，实际是 {actual!r}"]


def assert_events(case: dict[str, Any], expect: dict[str, Any], tmp_path: Path) -> None:
    observed, window = run(case, tmp_path)
    hidden = FILE["not_shown"]["local"]
    expected = without_not_shown(expect, hidden)
    actual = observed.sections()
    problems = [
        problem
        for section in SECTIONS
        for problem in section_problems(
            section,
            expected.get(section, None if section == "action_summary" else []),
            actual[section],
            window,
        )
    ]
    problems += section_problems("result", SUCCESS, observed.result(), window)
    assert not problems, "\n".join(problems)


def assert_result(case: dict[str, Any], expect: dict[str, Any], tmp_path: Path) -> None:
    observed, _ = run(case, tmp_path)
    result = observed.result()
    # 条目里写了的键才比较（用例表的说明；Agent 一端也是这样）：没写 location 的用例不比较它。
    if "location" not in expect:
        result.pop("location", None)
    assert result == expect


# ---- 用例 ----


@pytest.mark.parametrize("case", EVENT_CASES, ids=ids(EVENT_CASES))
def test_event_pipe_and_output_streams_are_read_as_the_shared_cases_say(
    case: dict[str, Any], tmp_path: Path
) -> None:
    assert_events(case, case["expect"], tmp_path)


@pytest.mark.parametrize("case", RESULT_CASES, ids=ids(RESULT_CASES))
def test_exit_code_and_output_json_are_judged_as_the_shared_cases_say(
    case: dict[str, Any], tmp_path: Path
) -> None:
    assert_result(case, case["expect"], tmp_path)


@pytest.mark.parametrize("case", CANCEL_CASES, ids=ids(CANCEL_CASES))
def test_cancelling_a_running_executor_is_recorded_as_the_shared_cases_say(
    case: dict[str, Any], tmp_path: Path
) -> None:
    """取消正在执行的任务（`sfly.testing.run_node` 的取消、`sfly debug` 的 Ctrl-C 都走这里）：
    执行器写好 ready 之后取消，不管它怎么结束，都按用例表记成同样的结果（Agent 一端同一张表）。"""
    root = tmp_path / "executor"
    (root / "bin").mkdir(parents=True)
    (root / "case").mkdir()
    (root / "bin" / "python").symlink_to(EXECUTOR)
    (root / "case" / "behavior").write_text(case["behavior"], encoding="utf-8")
    ready = root / "case" / "ready"
    cancellation = local.Cancellation()

    def cancel_once_ready(partial: local.Execution) -> None:
        if ready.exists() and not cancellation.requested:
            cancellation.cancel(force=case.get("force", False))

    execution = local.execute(
        "case:run",
        {},
        tmp_path / "work",
        python=str(root / "bin" / "python"),
        grace=case.get("grace_ms", FILE["constants"]["terminate_grace_ms"]) / 1000,
        cancellation=cancellation,
        on_tick=cancel_once_ready,
    )
    assert execution.error is not None
    assert {"status": execution.status, "message": execution.error.message} == case["expect"]
    assert execution.outputs is None


@pytest.mark.parametrize("case", KNOWN_EVENT_CASES, ids=ids(KNOWN_EVENT_CASES))
def test_known_event_differences_stay_as_the_case_file_pins_them(
    case: dict[str, Any], tmp_path: Path
) -> None:
    assert_events(case, case["local"], tmp_path)


@pytest.mark.parametrize("case", KNOWN_RESULT_CASES, ids=ids(KNOWN_RESULT_CASES))
def test_known_result_differences_stay_as_the_case_file_pins_them(
    case: dict[str, Any], tmp_path: Path
) -> None:
    assert_result(case, case["local"], tmp_path)


def test_the_event_types_this_end_reads_are_the_ones_in_the_case_file() -> None:
    assert set(local_events._EVENT_HANDLERS) == set(FILE["event_types"])


def test_every_event_type_has_a_case() -> None:
    covered = {
        item["type"]
        for case in EVENT_CASES
        for name, section in case["expect"].items()
        if name != "logs"
        for item in (section if isinstance(section, list) else [section])
    }
    assert covered == set(FILE["event_types"]) - {"log"}
    assert any(
        item["source"] == "sdk" and item.get("ts") != "now"
        for case in EVENT_CASES
        for item in case["expect"].get("logs", [])
    )


def test_constants_shared_with_the_agent_are_the_ones_in_the_case_file() -> None:
    constants = FILE["constants"]
    assert {
        "max_line_bytes": local_events._MAX_LINE_BYTES,
        "max_event_line_bytes": local_events._MAX_EVENT_LINE_BYTES,
        "drain_timeout_ms": round(local_events._DRAIN_TIMEOUT * 1000),
        "stderr_tail_bytes": local_events._STDERR_TAIL_BYTES,
        "terminate_grace_ms": round(local.DEFAULT_GRACE * 1000),
    } == constants


# ---- 写入端：SDK 写出来的行就是用例里的行 ----

#: 用例名 → 产生那些行的 SDK 调用。没有列在这里的用例是手写的变体（别名、缺字段、写错了的内容），
#: SDK 不会写出来。
WRITERS: dict[str, Callable[[Context], None]] = {}
#: 不逐行对的事件类型：动作摘要里是随时间变化的读数，没有一行能固定下来逐字段对。
NOT_WRITTEN = {"action_summary"}
#: 每次写入都不同的键，比较前去掉。
VOLATILE = ("ts", "mono")


def writes(name: str) -> Callable[[Callable[[Context], None]], Callable[[Context], None]]:
    def register(call: Callable[[Context], None]) -> Callable[[Context], None]:
        WRITERS[name] = call
        return call

    return register


@writes("log：四个级别各记成对应级别的 SDK 日志，按写的先后")
def _log_levels(ctx: Context) -> None:
    ctx.log.debug("d")
    ctx.log.info("i")
    ctx.log.warn("w")
    ctx.log.error("e")


@writes("progress：当前值、总数和说明")
def _progress(ctx: Context) -> None:
    ctx.progress(1, 3, "第一步")


@writes("progress：总数是 null 表示未知")
def _progress_without_total(ctx: Context) -> None:
    ctx.progress(2.5)


@writes("metric：gauge")
def _metric_gauge(ctx: Context) -> None:
    ctx.metric("tps", 1.5)


@writes("metric：counter")
def _metric_counter(ctx: Context) -> None:
    ctx.metric("requests", 7)


@writes("metric：标签按键排序")
def _metric_labels(ctx: Context) -> None:
    ctx.metric("rss", 10, labels={"pid": 1234, "host": "a"})


@writes("notify：文本通知")
def _notify_text(ctx: Context) -> None:
    ctx.notify("ops", "指标越界", at_all=True)


@writes("notify：原始消息")
def _notify_message(ctx: Context) -> None:
    ctx.notify("ops", message={"msg_type": "text", "content": {"text": "hi"}})


@writes("mark：一个标记")
def _mark(ctx: Context) -> None:
    ctx.mark("收到第一笔成交")
    ctx.action.flush()


@writes("action_end：动作成功结束")
def _action_success(ctx: Context) -> None:
    with ctx.action("下单", 订单="1001"):
        pass
    ctx.action.flush()


@writes("action_end：失败带原因和 note 补充的字段")
def _action_failed(ctx: Context) -> None:
    with ctx.action("下单", 订单="1001") as action:
        action.note(回报="rejected")
        action.fail("ValueError: 拒单")
    ctx.action.flush()


@writes("action_end：因取消离开 with 是 unfinished")
def _action_unfinished(ctx: Context) -> None:
    try:
        with ctx.action("下单", 订单="1001"):
            raise Cancelled("任务被终止")
    except Cancelled:
        pass
    ctx.action.flush()


def without_volatile(event: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in event.items() if k not in VOLATILE}


@pytest.mark.parametrize("name", list(WRITERS), ids=list(WRITERS))
def test_the_lines_the_sdk_writes_are_the_lines_of_the_shared_cases(
    name: str, tmp_path: Path
) -> None:
    case = next(c for c in EVENT_CASES if c["name"] == name)
    path = tmp_path / "events.jsonl"
    ctx = Context(
        events_path=path,
        cancel_path=None,
        artifacts_dir=None,
        artifacts_url=None,
        metrics=[
            Metric("tps"),
            Metric("requests", kind="counter"),
            Metric("rss", labels=["pid", "host"]),
        ],
        task=TaskInfo(),
        procs_dir=tmp_path / "procs",
    )
    WRITERS[name](ctx)
    written = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    assert [without_volatile(e) for e in written if e["type"] != "action_summary"] == [
        without_volatile(json.loads(line)) for line in case["events"]
    ]


def test_every_written_line_has_a_case_and_every_event_type_but_the_summary_is_written() -> None:
    names = {case["name"] for case in EVENT_CASES}
    assert set(WRITERS) <= names
    written = {
        json.loads(line)["type"]
        for name in WRITERS
        for line in next(c for c in EVENT_CASES if c["name"] == name)["events"]
    }
    assert written == set(FILE["event_types"]) - NOT_WRITTEN


def test_a_long_line_is_split_on_character_boundaries_like_the_agent_does() -> None:
    """超过 max_line_bytes 的一行拆开：每段不超过它，拆在字符边界上，接起来就是原来的行（#622）。"""
    limit = local_events._MAX_LINE_BYTES
    assert local_events._split_line(b"") == [b""]
    assert local_events._split_line(b"x" * limit) == [b"x" * limit]
    assert local_events._split_line(b"x" * (limit + 1)) == [b"x" * limit, b"x"]
    for char in ("中", "😀", "é"):
        line = ("z" + char * (limit // 2)).encode()
        pieces = local_events._split_line(line)
        assert len(pieces) >= 2
        assert b"".join(pieces) == line
        for piece in pieces:
            assert len(piece) <= limit
            piece.decode("utf-8")  # 不在字符中间拆：每段都是合法的 UTF-8
    # 连续的后续字节（不是合法的 UTF-8）：不会退到头，每段仍不超过上限
    broken = b"\x80" * (3 * limit)
    assert all(len(p) <= limit for p in local_events._split_line(broken))
    assert b"".join(local_events._split_line(broken)) == broken


def test_an_event_line_of_exactly_the_cap_is_read_and_one_byte_more_is_dropped(
    tmp_path: Path,
) -> None:
    """正好 max_event_line_bytes 字节的一行照常读（是日志就拆成几条），多一个字节的整行丢弃、
    写一行警告，后面的行照常（#674）。"""
    cap = local_events._MAX_EVENT_LINE_BYTES
    head = '{"type":"log","ts":1700000000000,"level":"info","message":"'
    tail = '"}'
    padding = cap - len(head) - len(tail)
    exactly = head + "x" * padding + tail
    assert len(exactly) == cap
    after = '{"type":"log","ts":1700000000001,"level":"info","message":"after"}'
    observed, _ = run({"events": [exactly, "y" * (cap + 1), after]}, tmp_path)
    logs = observed.execution.logs
    assert [line.source for line in logs[-2:]] == ["system", "sdk"]
    assert logs[-1].message == "after"
    assert f"{cap + 1} 字节" in logs[-2].message
    assert logs[-2].level == "warn"
    pieces = logs[:-2]
    assert all(line.source == "sdk" for line in pieces)
    assert all(len(line.message) <= local_events._MAX_LINE_BYTES for line in pieces)
    assert sum(len(line.message) for line in pieces) == padding


def test_a_dropped_line_keeps_a_fixed_size_head_whatever_its_length() -> None:
    """被丢弃的一行只留开头固定大小的一小段（认种类用，不随行的长度变，和 Agent 相同）；
    管道在超长行的中间关闭、最后一行没写完，各有各的记录（#674）。"""
    cap = local_events._MAX_EVENT_LINE_BYTES
    read_fd, write_fd = os.pipe()
    pump = SimpleNamespace(_events=SimpleNamespace(read_fd=read_fd), _event_lines=queue.Queue())
    reader = threading.Thread(target=lambda: local_events._Pump._read_events(pump))  # type: ignore[arg-type]
    reader.start()
    head = b'{"type":"action_summary","ts":1,"names":{'
    with os.fdopen(write_fd, "wb") as writer:
        for filler in (cap, cap * 2 + 5):  # 带换行的两行超长的
            writer.write(head + b"x" * filler + b"\n")
        writer.write(b'{"type":"log","message":"' + b"y" * (cap + 3))  # 超长、中间关闭
    reader.join(timeout=60)
    assert not reader.is_alive()
    items = [item for _, item in list(pump._event_lines.queue)]
    assert [type(item).__name__ for item in items] == ["_Dropped"] * 3
    first, second, closed = items
    assert (first.size, second.size) == (len(head) + cap, len(head) + cap * 2 + 5)
    assert not first.unfinished and not closed.unfinished
    for dropped in (first, second):
        assert len(dropped.head) == local_events._EVENT_HEAD_BYTES
        assert local_events._kind_of_head(dropped.head) == "action_summary"
    assert len(closed.head) == local_events._EVENT_HEAD_BYTES
    assert local_events._kind_of_head(closed.head) == "log"
    assert closed.size == len(b'{"type":"log","message":"') + cap + 3


def test_the_last_line_without_a_newline_is_one_unfinished_record() -> None:
    read_fd, write_fd = os.pipe()
    pump = SimpleNamespace(_events=SimpleNamespace(read_fd=read_fd), _event_lines=queue.Queue())
    reader = threading.Thread(target=lambda: local_events._Pump._read_events(pump))  # type: ignore[arg-type]
    reader.start()
    with os.fdopen(write_fd, "wb") as writer:
        writer.write(b'{"type":"log","message":"ok"}\n{"type":"log","mess')
    reader.join(timeout=10)
    items = [item for _, item in list(pump._event_lines.queue)]
    assert items[0] == b'{"type":"log","message":"ok"}'
    assert items[1] == local_events._Dropped(size=len(b'{"type":"log","mess'), unfinished=True)
    assert len(items) == 2


def test_a_short_sdk_message_is_not_changed_by_the_splitting(tmp_path: Path) -> None:
    """不超过 max_line_bytes 的消息原样记下，包括 JSON 里写成转义的孤立代理项
    （拆开时才需要转成字节）。"""
    event = '{"type":"log","ts":1700000000000,"level":"info","message":"a\\ud800b\\n"}'
    observed, _ = run({"events": [event]}, tmp_path)
    assert [line.message for line in observed.execution.logs] == ["a\ud800b\n"]


@pytest.mark.parametrize("case", FILE["dropped_head_cases"], ids=lambda c: repr(c["head"])[:40])
def test_the_kind_of_a_dropped_line_is_read_from_its_head_as_in_the_case_file(
    case: dict[str, Any],
) -> None:
    assert local_events._kind_of_head(case["head"].encode()) == case["kind"]


def test_the_kinds_a_dropped_line_is_told_apart_by_are_the_event_types() -> None:
    kinds = set(local_events._DROPPED_KINDS)
    assert kinds == set(FILE["event_types"]) == set(local_events._EVENT_HANDLERS)
