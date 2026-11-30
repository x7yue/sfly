"""`sfly operation show / wait`：查一条待批准的操作（#496，GLOSSARY「待批准的操作」）的结果。

会话令牌越权、可以批准的写请求，控制面不执行，回 HTTP 202，存成一条待批准的操作；
命令以退出码 7 结束，写出操作 ID、会话 ID 和 `sfly operation wait <会话 ID> <操作 ID>`。
有权限的人用自己的凭据批准或拒绝。
`show` 读一次；`wait` 每隔几秒读一次，直到它不再是「等人批准」「执行中」。

`wait` 的退出码：执行成功 0；执行失败、被拒绝、会话结束失效、作废 1
（做了或等了，但没成，和「运行失败」一样）；
命令出错 2；等待超时 124（到点就走，不等那一次读回来；结果在 --timeout 之后才到也算超时）；Ctrl-C
130。
超时和 Ctrl-C 只停止本地的等待，不改变操作（还在等人批准，或已经批准、正在执行）。
"""

from __future__ import annotations

import argparse
import queue
import threading
import time
from typing import Any

from sfly.cli.client import segment
from sfly.cli.errors import EXIT_INTERRUPTED, EXIT_TIMEOUT, CliError
from sfly.cli.output import write
from sfly.cli.run_exec import parse_duration
from sfly.cli.run_view import format_duration
from sfly.cli.safe_text import printable
from sfly.cli.session import Session, command, common_options

# 还没有结果的状态：等人批准、批准了正在执行。别的状态都是结果。
ACTIVE = frozenset({"pending", "executing"})
# 只有执行成功是 0；别的结果（failed、rejected、expired、void，以及以后新加的）是 1。
EXIT_SUCCEEDED = 0
EXIT_NOT_DONE = 1

STATUS_LABELS = {
    "pending": "等人批准",
    "executing": "已批准，执行中",
    "succeeded": "已批准，执行成功",
    "failed": "已批准，执行失败",
    "rejected": "已拒绝，没有执行",
    "expired": "会话结束时还没处理，已失效，没有执行",
    "void": "批准时发起人已经没有这项权限，已作废，没有执行",
}

# `wait` 每隔多久读一次。
POLL_SECONDS = 2.0

_EXIT_HELP = (
    "退出码：执行成功 0，执行失败、被拒绝、失效或作废 1，命令出错 2，等待超时 124，Ctrl-C 130。"
    "等待超时和 Ctrl-C 只停止本地的等待，不改变操作。"
)


def register(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = sub.add_parser(
        "operation",
        help="查待批准的操作的结果（会话令牌越权的请求，命令以退出码 7 结束时给出 ID）",
        description="会话令牌越权、可以批准的写请求，控制面不执行，"
        "存成一条待批准的操作（HTTP 202），"
        "命令以退出码 7 结束，写出操作 ID 和会话 ID。有权限的人用自己的凭据批准或拒绝"
        "（sfly api POST /sessions/<会话 ID>/operations/<操作 ID>/approve，拒绝是 …/reject）；"
        "批准后控制面以批准人的身份执行原请求。用这里的命令查结果。",
    )
    group = parser.add_subparsers(dest="operation_command", required=True)

    p_show = group.add_parser(
        "show",
        parents=[common_options()],
        help="查一条待批准的操作：状态、原因、执行结果的状态码",
        description="读一次：状态（等人批准、执行中、执行成功、执行失败、已拒绝、已失效、已作废）、"
        "原请求、越权的原因、谁在什么时候处理的、执行结果的 HTTP 状态码、失败或作废的原因。"
        "--json 输出控制面给的操作原样。退出码：成功 0，命令出错 2（不看操作的状态）。",
    )
    _add_ids(p_show)
    p_show.set_defaults(func=command(_show))

    p_wait = group.add_parser(
        "wait",
        parents=[common_options()],
        help="等一条待批准的操作有结果（被批准并执行完、被拒绝、失效）",
        description=f"每 {POLL_SECONDS:g} 秒读一次，直到它不再是「等人批准」或「执行中」，"
        "再输出和 show 一样的内容。已经有结果时直接输出。" + _EXIT_HELP,
    )
    _add_ids(p_wait)
    p_wait.add_argument(
        "--timeout",
        type=parse_duration,
        metavar="时长",
        help="最多等多久，例如 90、90s、5m、1h（默认一直等），结果在这之后才到也算超时；"
        "超时只停止本地的等待",
    )
    p_wait.set_defaults(func=command(_wait))


def _add_ids(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("session", metavar="会话 ID", help="操作所属的会话（202 的 session_id）")
    parser.add_argument("operation", metavar="操作 ID", help="待批准的操作的 ID（202 的 id）")


def _fetch(session: Session, args: argparse.Namespace) -> dict[str, Any]:
    path = f"/sessions/{segment(args.session)}/operations/{segment(args.operation)}"
    operation: dict[str, Any] = session.client.get(path)
    return operation


def render(operation: dict[str, Any]) -> str:
    status = operation["status"]
    lines = [
        f"待批准的操作 {operation['id']}：{STATUS_LABELS.get(status, status)}",
        f"会话：{operation['session_id']}",
        f"请求：{operation['method']} {operation['path']}",
        f"原因：{operation['reason']}",
        f"发起人：{operation['requested_by']}，提交于 {operation['created_at']}",
    ]
    if operation.get("decided_by"):
        lines.append(f"处理人：{operation['decided_by']}，处理于 {operation['decided_at']}")
    if operation.get("result"):
        lines.append(f"执行结果：HTTP {operation['result']['status']}")
    if operation.get("outcome"):
        lines.append(f"说明：{operation['outcome']}")
    return "\n".join(lines)


def _show(session: Session, args: argparse.Namespace) -> None:
    operation = _fetch(session, args)
    session.out.emit(operation, render(operation))


def _stopped(operation: dict[str, Any] | None) -> str:
    """停止等待（超时、Ctrl-C）时说操作现在怎样：只停止本地的等待，不改变操作。"""
    status = None if operation is None else operation.get("status")
    if status == "pending":
        return "只停止本地的等待，操作照旧等人批准"
    if status == "executing":
        return "只停止本地的等待，操作已经批准、正在执行"
    return "只停止本地的等待，操作不受影响"


class _Poll(threading.Thread):
    """在后台线程里读操作：每读到一次放进 `events`（`("operation", 视图)`），出错放 `("error", 异
    常)` 后停下；
    还没有结果时隔 `POLL_SECONDS` 再读。网络只在这个线程里，主线程等它的时候带着剩下的时间（`_wait
    `），
    控制面怎么慢、慢在哪一步（连接、发送、读正文）都不会让主线程等过 `--timeout`。和 `run wait`（`
    run_wait.py`）同一个结构。
    守护线程：主线程超时、按了 Ctrl-C 先走时它不拦着进程退出。"""

    def __init__(
        self, session: Session, args: argparse.Namespace, events: queue.Queue[tuple[str, Any]]
    ) -> None:
        super().__init__(daemon=True)
        self._session = session
        self._args = args
        self._events = events

    def run(self) -> None:
        while True:
            try:
                operation = _fetch(self._session, self._args)
            except BaseException as error:  # 交给主线程按原样抛出
                self._events.put(("error", error))
                return
            self._events.put(("operation", operation))
            if operation["status"] not in ACTIVE:
                return
            time.sleep(POLL_SECONDS)


def _next(events: queue.Queue[tuple[str, Any]], timeout: float | None) -> tuple[str, Any]:
    """主线程等下一次读到的结果，最多 `timeout` 秒（None 是一直等）；等不到抛 `queue.Empty`。"""
    return events.get(timeout=timeout)


def _wait(session: Session, args: argparse.Namespace) -> int:
    out = session.out
    again = f"sfly operation wait {args.session} {args.operation}"
    deadline = None if args.timeout is None else time.monotonic() + args.timeout
    operation: dict[str, Any] | None = None
    announced = False
    events: queue.Queue[tuple[str, Any]] = queue.Queue()
    _Poll(session, args, events).start()
    try:
        while True:
            remaining = None
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
            try:
                kind, value = _next(events, remaining)
            except queue.Empty:
                break
            if kind == "error":
                raise value
            operation = value
            if operation["status"] not in ACTIVE:
                out.emit(operation, render(operation))
                return EXIT_SUCCEEDED if operation["status"] == "succeeded" else EXIT_NOT_DONE
            if not announced:
                announced = True
                write(
                    printable(
                        f"待批准的操作 {operation['id']}："
                        f"{STATUS_LABELS.get(operation['status'], operation['status'])}，"
                        f"每 {POLL_SECONDS:g} 秒查一次"
                    ),
                    out.stderr,
                    flush=True,
                )
    except KeyboardInterrupt:
        out.error(CliError("interrupted", f"已停止等待：{_stopped(operation)}", next=again))
        return EXIT_INTERRUPTED
    # 到了 --timeout：不等后台那次读回来（结果在这之后才到也算超时）。
    spent = format_duration(round((args.timeout or 0) * 1000))
    out.error(
        CliError(
            "wait_timeout",
            f"等待超时（{spent}），没有等到操作 {args.operation} 的结果；{_stopped(operation)}",
            next=again,
        )
    )
    return EXIT_TIMEOUT
