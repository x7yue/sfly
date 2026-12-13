"""`sfly run start / wait / cancel`：在平台上触发、等待、取消运行。

退出码：0 成功，1 运行失败，3 运行被取消，2 命令本身出错（参数不对、预检不通过、连不上控制面……），
124 等待超时，130 按 Ctrl-C 停止等待。超时和 Ctrl-C 都只停止等待，不取消运行。
场景的指定、错误和输出约定见 `scenario_lookup.py`、`session.py`、`output.py`。
"""

from __future__ import annotations

import argparse
import re
from collections.abc import Sequence
from typing import Any

from sfly.cli.client import ApiError, segment
from sfly.cli.errors import EXIT_BY_STATUS, EXIT_INTERRUPTED, EXIT_TIMEOUT, CliError
from sfly.cli.output import write
from sfly.cli.presets import find_preset, locked_secret_given, with_next_step
from sfly.cli.run_params import Declaration, build_params, describe_declared
from sfly.cli.run_summary import (
    SummaryUnavailable,
    fetch_summary,
    minimal_summary,
    render_summary,
    run_url,
    summary_unavailable_note,
)
from sfly.cli.run_view import (
    RUN_HELP,
    RUN_HELP_NO_LATEST,
    fetch_run,
    format_duration,
    resolve_run,
    run_not_found,
)
from sfly.cli.run_wait import WaitTimeout, wait_for_run
from sfly.cli.safe_text import printable
from sfly.cli.scenario_lookup import find_scenario
from sfly.cli.session import Session, command, common_options


def register(run_sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    p_start = run_sub.add_parser(
        "start",
        parents=[common_options()],
        help="触发场景的最新版本，可以等它结束",
        description="先预检场景：有问题时列出问题并退出，不触发；预检的警告（不阻断触发，例如异步任务节点"
        "没有给子流程的参数传值）写在触发之后的输出里，--json 时 stdout 的对象带 warnings。"
        "入口参数用 --param 名=值 或 "
        "--params JSON 给出，值按入口节点声明的类型转换（string 原样，number 按数字，"
        "boolean 写 true 或 false，json 按 JSON）。总是触发场景的最新版本。"
        "--secret 参数=密钥名 让入口参数引用项目密钥（sfly secret list 列出名字）：运行里只记引用，"
        "派发时取密钥当时的值。"
        "--preset 按运行预设触发：预设参数取预设保存的值，不用再给；给了不同的值"
        "（secret 预设参数给任何值）控制面拒绝，名称不存在或预设已失效时也报错，都不触发。"
        "不加 --wait 时输出运行 id 和控制台里的运行链接；加 --wait 时一直等到运行结束，"
        "节点状态每变化一次往 stderr 写一行进度，结束后在 stdout 输出摘要"
        "（状态、耗时、每个失败的任务及其错误和最后 50 行日志，"
        "有失败的动作、有异常的关注项时再各列一段）。"
        "退出码：成功 0，运行失败 1，命令出错 2，运行被取消 3，等待超时 124，Ctrl-C 130。"
        "等待超时和 Ctrl-C 只停止等待，不取消运行。",
    )
    p_start.add_argument("scenario", metavar="场景", help="场景 id 或准确名称")
    p_start.add_argument(
        "--param",
        action="append",
        metavar="名=值",
        help="入口参数，可以重复给出；与 --params 里的同名项相比，以这里的为准",
    )
    p_start.add_argument(
        "--params", metavar="JSON", help="入口参数的 JSON 对象，json 类型的参数用它传"
    )
    p_start.add_argument(
        "--secret",
        action="append",
        metavar="参数=密钥名",
        help="入口参数引用项目密钥，可以重复给出；同一个参数不能同时用 --param、--params 给值",
    )
    p_start.add_argument(
        "--preset",
        metavar="名称",
        help="运行预设的名称（要完全一致，sfly scenario show 列出场景的运行预设）；"
        "预设参数由控制面填入预设保存的值，--param、--params 只给其余的参数",
    )
    p_start.add_argument("--wait", action="store_true", help="等到运行结束，再输出摘要")
    _add_timeout_option(p_start)
    p_start.set_defaults(func=command(_start))

    p_wait = run_sub.add_parser(
        "wait",
        parents=[common_options()],
        help="等一次运行结束，输出摘要",
        description="订阅运行的实时更新，断线后自动重连。节点状态每变化一次往 stderr 写一行进度，"
        "运行结束后在 stdout 输出摘要"
        "（状态、耗时、每个失败的任务及其错误和最后 50 行日志，"
        "有失败的动作、有异常的关注项时再各列一段）。"
        "运行已经结束时直接输出摘要。"
        "退出码：成功 0，运行失败 1，命令出错 2，运行被取消 3，等待超时 124，Ctrl-C 130。"
        "等待超时和 Ctrl-C 只停止等待，不取消运行。",
    )
    p_wait.add_argument("run", metavar="运行", help=RUN_HELP)
    _add_timeout_option(p_wait)
    p_wait.set_defaults(func=command(_wait))

    p_cancel = run_sub.add_parser(
        "cancel",
        parents=[common_options()],
        help="取消一次运行",
        description="取消整个运行：正在执行的任务收到取消，等它们结束后运行变为已取消。"
        "运行还没结束时再次取消即强制取消（立即杀掉任务进程）。"
        "运行已经结束时报 run_not_running。",
    )
    p_cancel.add_argument("run", metavar="运行", help=RUN_HELP_NO_LATEST)
    p_cancel.set_defaults(func=command(_cancel))


def _add_timeout_option(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--timeout",
        type=parse_duration,
        metavar="时长",
        help="最多等多久，例如 90、90s、5m、1h（默认一直等）；超时后运行继续执行，不会被取消",
    )


def parse_duration(text: str) -> float:
    found = re.fullmatch(r"(\d+(?:\.\d+)?)([smh]?)", text.strip())
    seconds = float(found[1]) * {"": 1, "s": 1, "m": 60, "h": 3600}[found[2]] if found else 0.0
    if seconds <= 0:
        raise argparse.ArgumentTypeError(f"需要大于 0 的时长，例如 90、90s、5m、1h，收到 {text!r}")
    return seconds


def _secret_refs(pairs: list[str]) -> dict[str, str]:
    """`--secret 参数=密钥名`：参数名 → 密钥名；写法不对、同一个参数写了两次时报错。"""
    refs: dict[str, str] = {}
    for pair in pairs:
        name, sep, secret = pair.partition("=")
        if not sep or not name.strip() or not secret.strip():
            raise CliError("invalid_arguments", f"--secret {pair}：要写成 参数=密钥名")
        if name.strip() in refs:
            raise CliError("invalid_arguments", f"--secret：参数 {name.strip()} 写了两次")
        refs[name.strip()] = secret.strip()
    return refs


def _start(session: Session, args: argparse.Namespace) -> int:
    if args.timeout is not None and not args.wait:
        raise CliError(
            "invalid_arguments",
            "--timeout 限制的是等待的时长，需要和 --wait 一起用",
        )
    client = session.client
    scenario = find_scenario(client, args.scenario, command="sfly run start")
    scenario_id = scenario["id"]
    show = f"sfly scenario show {scenario_id}"

    preflight = client.get(f"/orchestrations/{segment(scenario_id)}/preflight")
    if preflight["problems"]:
        problems = preflight["problems"]
        listed = "\n".join(_problem_lines(p) for p in problems)
        raise CliError(
            "invalid_orchestration",
            f"场景「{scenario['name']}」现在不能触发，有 {len(problems)} 个问题：\n{listed}",
            next=_problems_next_step(problems, scenario_id, show),
            hints=problems,
        )
    warning_lines = _warning_lines(preflight.get("warnings") or [])
    declared = preflight["params"]
    preset = (
        find_preset(scenario, preflight["presets"], args.preset)
        if args.preset is not None
        else None
    )
    if preset:
        locked_secret_given(preset, args.param or [], args.params, scenario_id)
    body: dict[str, Any] = {
        "params": build_params(declared, args.param or [], args.params, next_command=show)
    }
    if preset:
        body["preset"] = preset["id"]
    refs = _secret_refs(args.secret or [])
    if refs:
        body["secret_refs"] = refs
    try:
        run = client.request("POST", f"/orchestrations/{segment(scenario_id)}/runs", body=body)
    except ApiError as error:
        if error.code == "invalid_params":
            details = error.details if isinstance(error.details, list) else []
            raise CliError(
                "invalid_params",
                _invalid_params_message(error, declared),
                next=_problems_next_step(details, scenario_id, show, preset),
                hints=error.details,
            ) from None
        raise with_next_step(error, scenario_id) from None

    run_id: str = run["id"]
    url = run_url(client, run_id, run.get("project"))
    if not args.wait:
        started = {
            "id": run_id,
            "status": run["status"],
            "scenario_id": scenario_id,
            "scenario_version": run["orchestration_version"],
            "url": url,
        }
        # 没有警告时输出和以前一字不差。
        if warning_lines:
            started["warnings"] = preflight["warnings"]
        session.out.emit(
            started,
            f"已触发运行 {run_id}\n链接：{url}",
            note="\n".join([*warning_lines, f"等它结束：sfly run wait {run_id}"]),
        )
        return 0
    announce = "\n".join([f"已触发运行 {run_id}，链接：{url}", *warning_lines])
    return _follow(session, run_id, args.timeout, announce=announce)


def _invalid_params_message(error: ApiError, declared: Sequence[Declaration]) -> str:
    """触发被拒绝（`invalid_params`）时的报错。

    值接到类型不符的节点输入（`param_input_type_mismatch`，例如 `--param n=8.5` 接到整数输入）时，
    参数本身没问题（声明过、值也合法），问题是值和它接到的节点输入的类型不符：标题说这个，
    说明里已经写明哪个参数、哪个节点的哪个输入、怎么改，不再把声明的参数列一遍。
    secret 参数的值合计太大（`secret_params_too_large`）时，问题也不在参数的声明：
    说明里已经写明合计多少、上限多少、占得最多的是哪几个参数、怎么办，原样给出，
    不再把声明的参数列一遍。
    其余（缺必填、类型不对、没声明……）仍是「入口参数不对」。
    """
    details = error.details if isinstance(error.details, list) else []
    if details and all(
        isinstance(item, dict) and item.get("code") == "secret_params_too_large" for item in details
    ):
        return error.message
    if details and all(
        isinstance(item, dict) and item.get("code") == "param_input_type_mismatch"
        for item in details
    ):
        return f"入口参数的值和它接到的节点输入的类型不符：{error.message}"
    return f"入口参数不对：{error.message}\n{describe_declared(declared)}"


def _problem_lines(problem: dict[str, Any]) -> str:
    """一个问题（或警告）的文字：说明有几行时，后面的行缩进，和第一行对齐。"""
    first, *rest = str(problem["message"]).split("\n")
    return "\n".join([f"  - {problem['code']}：{first}", *(f"    {line}" for line in rest)])


def _problems_next_step(
    problems: Sequence[Any],
    scenario_id: str,
    show: str,
    preset: dict[str, Any] | None = None,
) -> str:
    """被拒绝时「下一步」写什么：secret 参数的值合计太大（`secret_params_too_large`）时，
    触发时改不了的值（问题带着节点，说明里写「改场景」）要改场景；用预设触发时预设固定的值
    在预设里改（`--param` 改不了它，会报 `preset_param_locked`），要么改预设、换一个预设，
    要么不用预设；其余的换一个更短的值触发。别的问题看场景。"""
    too_large = [
        p for p in problems if isinstance(p, dict) and p.get("code") == "secret_params_too_large"
    ]
    if not too_large:
        return show
    if any(p.get("node_id") for p in too_large):
        return f"sfly scenario pull {scenario_id}"
    if preset is not None:
        return (
            f"sfly run start {scenario_id} --param <名称>=<更短的值>（不带 --preset："
            f"预设「{preset['name']}」固定的值太大，--param 改不了它；"
            "要保留预设就改预设里的这些值，或者换一个 secret 值更小的预设）"
        )
    return f"sfly run start {scenario_id} --param <名称>=<更短的值>"


def _warning_lines(warnings: list[dict[str, Any]]) -> list[str]:
    """预检的警告：不阻断触发，写在触发之后的输出里。没有警告时没有行。"""
    if not warnings:
        return []
    return [
        f"警告（{len(warnings)}）：不影响触发，运行已经触发",
        *(_problem_lines(w) for w in warnings),
    ]


def _wait(session: Session, args: argparse.Namespace) -> int:
    run_id = resolve_run(session.client, args.run)
    run = fetch_run(session.client, run_id)
    if run["status"] != "running":
        return _finish(session, run)
    return _follow(session, run_id, args.timeout)


def _cancel(session: Session, args: argparse.Namespace) -> None:
    # 取消要写明是哪一次：不接受 latest，免得取消了不想取消的运行。
    run_id = resolve_run(session.client, args.run, allow_latest=False)
    try:
        run = session.client.request("POST", f"/runs/{segment(run_id)}/cancel")
    except ApiError as error:
        raise _run_error(error, run_id) from None
    cancel = run["cancel"] or {}
    forced = cancel.get("forced_at") is not None
    cancelling = run["status"] == "running"
    view = {"id": run["id"], "status": run["status"], "cancelling": cancelling, "forced": forced}
    if not cancelling:
        session.out.emit(view, f"运行 {run['id']} 已取消")
    elif forced:
        session.out.emit(view, f"已强制取消运行 {run['id']}，正在结束剩下的任务")
    else:
        session.out.emit(
            view,
            f"已请求取消运行 {run['id']}，正在等任务结束、清理",
            note=f"等它结束：sfly run wait {run['id']}；"
            "清理期间再次取消会强制取消（立即杀掉任务进程）",
        )


def _follow(
    session: Session, run_id: str, timeout: float | None, *, announce: str | None = None
) -> int:
    """等运行结束并输出摘要；超时和 Ctrl-C 只停止等待。`announce` 是等待开始前写到 stderr 的一行
    （放在 try 里：它输出之后任何时候按 Ctrl-C 都走停止等待的提示）。"""
    out = session.out
    hint = f"取消运行：sfly run cancel {run_id}"
    try:
        if announce:
            _progress(session, announce)
        run = wait_for_run(
            session.client, run_id, timeout=timeout, log=lambda line: _progress(session, line)
        )
    except WaitTimeout:
        spent = format_duration(round((timeout or 0) * 1000))
        out.error(
            CliError(
                "wait_timeout",
                f"等待超时（{spent}），运行 {run_id} 仍在继续，没有被取消。\n{hint}",
                next=f"sfly run wait {run_id}",
            )
        )
        return EXIT_TIMEOUT
    except KeyboardInterrupt:
        out.error(
            CliError(
                "interrupted",
                f"已停止等待，运行 {run_id} 仍在继续，没有被取消。\n{hint}",
                next=f"sfly run wait {run_id}",
            )
        )
        return EXIT_INTERRUPTED
    except ApiError as error:
        raise _run_error(error, run_id) from None
    return _finish(session, run)


def _finish(session: Session, run: dict[str, Any]) -> int:
    """输出摘要，退出码按运行的结果给。控制面没有摘要接口（比命令行旧）时输出只有状态的最小摘要，
    并写明为什么没有失败的任务：运行已经跑完了，不能让退出码不再表示运行的结果。"""
    try:
        summary = fetch_summary(session.client, run["id"])
    except SummaryUnavailable:
        summary = minimal_summary(session.client, run)
        session.out.emit(summary, render_summary(summary), note=summary_unavailable_note(run["id"]))
    else:
        session.out.emit(summary, render_summary(summary))
    return EXIT_BY_STATUS[summary["status"]]


def _progress(session: Session, line: str) -> None:
    write(printable(line), session.out.stderr, flush=True)


def _run_error(error: ApiError, run_id: str) -> CliError:
    """运行相关接口的错误：运行不存在时是 `run_not_found`，运行已经结束（409）时补上下一步：
    看它的结果。"""
    if error.status == 404:
        return run_not_found(run_id)
    if error.status == 409 and not error.next:
        return error.replace(next=f"sfly run show {run_id}")
    return error
