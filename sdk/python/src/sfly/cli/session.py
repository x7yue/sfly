"""平台命令的外壳：公共选项（`--server`、`--json`）和一次调用的上下文。
请求带着 `sfly login` 存下的令牌（或 `SFLY_API_TOKEN`），身份由令牌决定。

每个操作平台的命令是一个 `handler(session, args)`：用 `session.client` 访问控制面、用 `session.out`
输出，出错时抛 `CliError`；用 `command(handler)` 包成 argparse 的 `func`，由它统一创建上下文、
把 `CliError` 输出成错误并以退出码 2 结束。handler 可以返回自己的退出码（默认 0）。

请求变成了待批准的操作（控制面回 HTTP 202，`client.PendingApproval`）时也由这里统一输出：
「等人批准」、操作 ID、会话 ID 和查结果的命令，退出码 7。handler 不用各自处理。
"""

from __future__ import annotations

import argparse
from collections.abc import Callable
from dataclasses import dataclass

from sfly.cli.client import Client, PendingApproval
from sfly.cli.errors import EXIT_ERROR, EXIT_PENDING_APPROVAL, CliError
from sfly.cli.home import DEFAULT_SERVER
from sfly.cli.output import Output


@dataclass(frozen=True)
class Session:
    client: Client
    out: Output


Handler = Callable[[Session, argparse.Namespace], int | None]


def common_options() -> argparse.ArgumentParser:
    """所有平台命令共有的选项，用 `add_parser(..., parents=[common_options()])` 加上。"""
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument(
        "--server",
        help="控制面 HTTP 地址（默认 $SFLY_SERVER，其次 $SFLY_HOME/agent.env 的 "
        f"SFLY_CONTROL_PLANE_URL，都没有时 {DEFAULT_SERVER}）",
    )
    parser.add_argument("--json", action="store_true", help="输出 JSON，不输出文本")
    return parser


def command(handler: Handler) -> Callable[[argparse.Namespace], int]:
    """把 handler 包成 argparse 的 `func`。"""

    def run(args: argparse.Namespace) -> int:
        out = Output(json_mode=args.json)
        try:
            client = Client.from_options(args.server)
            return handler(Session(client, out), args) or 0
        except PendingApproval as pending:
            report_pending(out, pending)
            return EXIT_PENDING_APPROVAL
        except CliError as error:
            out.error(error)
            return EXIT_ERROR

    return run


def pending_lines(pending: PendingApproval) -> list[str]:
    """待批准的操作给人看的几行：等人批准、操作 ID、会话 ID、原因和查结果的命令。
    响应体不合契约（没有 ID）时写明查不了，不给查结果的命令。"""
    operation = pending.operation
    accepted = pending.accepted if isinstance(pending.accepted, dict) else {}
    message = accepted.get("message")
    if not (isinstance(message, str) and message):
        message = "请求已经存成待批准的操作，没有执行"
    lines = [f"等人批准：{message}"]
    if pending.problem is not None:
        lines.append(pending.problem)
        return lines
    lines += [f"待批准的操作：{pending.operation_id}", f"会话：{pending.session_id}"]
    if isinstance(reason := operation.get("reason"), str) and reason:
        lines.append(f"原因：{reason}")
    lines.append(f"查结果：{pending.wait_command}")
    return lines


def report_pending(out: Output, pending: PendingApproval) -> None:
    """输出待批准的操作（写到 stdout）：文本是 `pending_lines`；`--json` 时是 202 的响应体
    `{pending_operation, message}` 加上查结果的命令 `next`（没有 ID 时是 null，另有 `problem`）。
    响应体不是对象时原样放在 `accepted` 里。"""
    accepted = (
        pending.accepted if isinstance(pending.accepted, dict) else {"accepted": pending.accepted}
    )
    data: dict[str, object] = {**accepted, "next": pending.wait_command}
    if pending.problem is not None:
        data["problem"] = pending.problem
    out.emit(data, "\n".join(pending_lines(pending)))
