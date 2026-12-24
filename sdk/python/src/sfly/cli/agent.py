"""`sfly agent`：各台 Agent 的在线状态（`list`）、一台 Agent 的主机读数和任务占用（`show`）、
Agent 凭据（`credentials`）、注销（`deregister`）和我的开发 Agent（`register-dev`、`revoke-dev`）。

**Agent 凭据**（`sfly_agt_` 开头，按「项目 + Agent 名字」签发，ADR 0029「凭据」，#492）：
管理员为每台 Agent 签发一个，Agent 用它连控制面、下载节点包归档、上传产物；
只对签发时指定的那个名字有效。签发的原值只在这一次的输出里出现（控制面只存哈希），所以：

- 要交给安装命令时用 `--token-only`：stdout 只有原值一行，管道交给远程机器的 `read`，
  不经过命令行参数和 shell 历史；
- 文本输出把原值单独写在一行（方便复制），别的说明写在它前后；`--json` 带 `token` 字段。

**开发 Agent**：开发机上的 Agent（联调节点包用），名字由控制面按「`dev-<登录名>-<主机>`」生成，
请求里不能给；凭据记在登录的这个人名下，要有登录（`sfly login`）或 `SFLY_API_TOKEN`，
没有时退出码 5；名字已经被占用（409）时退出码 6。
"""

from __future__ import annotations

import argparse
import re
import socket
from datetime import datetime, timezone
from typing import Any

from sfly.cli.agent_import import run_import
from sfly.cli.client import check_address, segment
from sfly.cli.errors import CliError
from sfly.cli.output import add_limit_option, apply_limit, format_table, more_note, write
from sfly.cli.run_view import NODE_STATUS_LABEL, chain_name, parse_time
from sfly.cli.session import Session, command, common_options
from sfly.name_rule import (
    dot_segment_message,
    edge_quote_message,
    edge_whitespace_message,
    has_edge_quote,
    has_edge_whitespace,
    is_dot_segment,
    name_problem,
)

# 没有登录凭据（没有 `SFLY_API_TOKEN`，凭据文件里也没有这台控制面的令牌）：
# `register-dev` 以这个退出码结束，安装脚本据此决定是走 `sfly login` 还是直接失败
# （不能和别的失败混在一起）。
EXIT_NOT_LOGGED_IN = 5
# 名字已经被占用（`dev_agent_exists`，409）：同一个人同一个主机名注册过，或者这个名字是旧版本
# 留下的 Agent。安装脚本据此写明几条路（换主机名；先吊销；请管理员签发凭据），不混在别的失败里。
EXIT_NAME_TAKEN = 6
# 开发 Agent 名字里「主机」那一段的上限
# （`DEV_AGENT_HOST_MAX`，`packages/schema/src/http/agents.ts`）。
_HOST_MAX = 32
_AGENT_NAME_MAX = 64


def register(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = sub.add_parser(
        "agent",
        help="查看平台上的 sfly Agent，管理 Agent 凭据，注册我的开发 Agent",
        description="查看控制面上注册过的 sfly Agent（list）；"
        "为 Agent 签发、列出、吊销凭据（credentials，要「管理」范围）；"
        "注销一台 Agent（deregister，要「管理」范围）；"
        "在开发机上注册我的开发 Agent（register-dev、revoke-dev，名字由控制面生成）。"
        "默认输出精简文本，--json 输出 JSON。退出码：成功 0，命令出错 2，"
        "register-dev 没有登录凭据 5、名字已被占用 6。",
    )
    group = parser.add_subparsers(dest="agent_command", required=True)
    p_list = group.add_parser(
        "list",
        parents=[common_options()],
        help="列出 sfly Agent：在线状态、版本、是否与控制面一致、运行中的任务数、对外地址",
        description="列出注册过的 sfly Agent，按名称排序。"
        "版本与控制面不一致的 Agent 不会被派新任务，它手上的任务照常跑完。"
        "刚连上、还在准备环境（准备 Python 运行环境和 SDK）的 Agent，"
        "状态写「在线（准备环境中，已 N 分 N 秒）」，这期间任务排队等它准备好；"
        "管理员停用的 Agent 状态写「已停用」（它不连接、不参与派发），"
        "--json 的 disabled_at 是停用时间、auth_kind 是最近一次连接用的凭据种类；"
        "--json 的 preparing_since 是开始准备环境的时间，准备好或离线时为 null。"
        "「开发包」是用 sfly dev 在这台 Agent 上加载的节点包（包名@dev）。"
        "超过 --limit 时提示还有多少台。",
    )
    add_limit_option(p_list)
    p_list.set_defaults(func=command(_list))
    p_show = group.add_parser(
        "show",
        parents=[common_options()],
        help="查看一台 Agent：主机读数（CPU、内存、磁盘）和正在执行、排队的任务及占用",
        description="查看名为 <名称> 的 Agent：最近一次主机快照（主机名、发行版、内核、核数、"
        "运行时长、整机 CPU 与负载、内存与交换分区、每块磁盘的容量和可用空间，"
        "SFLY_HOME 所在的那块单独标出），以及正在执行和排队的任务（场景、运行、子流程、节点、"
        "第几次尝试、状态、已多久、该任务的进程树占用）。"
        "主机快照的三种状态：从来没有收到过（旧版本 Agent 或从没上报过）、"
        "收到了但这一项没采到（写「— 这轮没采到」）、完整；"
        "快照过期（每 10 秒采一次，超过 3 个间隔没有新的）时单独写明，过期不等于没有值。"
        "--json 输出这台 Agent 的字段（host、host_measured_at、host_stale、"
        "running_tasks、queued_tasks），与控制面的 GET /projects/:project/agents/:name 一致。"
        "没有这台 Agent 时是 404（退出码 2）。",
    )
    p_show.add_argument("name", metavar="名称", help="Agent 的名称")
    p_show.set_defaults(func=command(_show))
    _register_credentials(group)
    _register_deregister(group)
    _register_dev(group)


def _address(agent: dict[str, Any]) -> str | None:
    endpoint = agent["endpoint"]
    if not endpoint["address"]:
        return None
    port = endpoint["port"]
    return f"{endpoint['address']}:{port}" if port is not None else str(endpoint["address"])


def _elapsed(seconds: float) -> str:
    """`45 秒`、`2 分 10 秒`、`1 小时 2 分`：只写最大的两个单位。"""
    total = max(int(seconds), 0)
    minutes, rest = divmod(total, 60)
    if minutes == 0:
        return f"{rest} 秒"
    hours, minutes = divmod(minutes, 60)
    if hours == 0:
        return f"{minutes} 分 {rest} 秒"
    return f"{hours} 小时 {minutes} 分"


def _status(agent: dict[str, Any], now: datetime | None) -> str:
    """状态列：已停用、离线、在线；在线且正在准备环境时写明已准备多久（按控制面时间，没拿到控制面时间时不写时长）。

    停用的 Agent 不连接也不参与派发（ADR 0029），和掉线的不是一回事（#784）；升级之前的控制面不给
    `disabled_at`，这时按离线。
    """
    if agent.get("disabled_at") is not None:
        return "已停用"
    if agent["status"] != "online":
        return "离线"
    since = agent["preparing_since"]
    if since is None:
        return "在线"
    if now is None:
        return "在线（准备环境中）"
    seconds = (now - parse_time(since)).total_seconds()
    return f"在线（准备环境中，已 {_elapsed(seconds)}）"


def _bytes(size: int) -> str:
    """字节数写成 `812 B`、`12.0 KB`、`3.1 MB`、`33.0 GB`、`2.0 TB`（1024 进制，和控制台一致）。"""
    if size < 1024:
        return f"{size} B"
    if size < 1024**2:
        return f"{size / 1024:.1f} KB"
    if size < 1024**3:
        return f"{size / 1024**2:.1f} MB"
    if size < 1024**4:
        return f"{size / 1024**3:.1f} GB"
    return f"{size / 1024**4:.1f} TB"


def _percent(value: float) -> str:
    """百分数保留一位小数，和控制台一致。"""
    return f"{value:.1f}%"


def _uptime(seconds: int) -> str:
    """`45 秒`、`2 分 10 秒`、`1 小时 2 分`、`9 天 3 小时`。"""
    if seconds >= 86_400:
        days, rest = divmod(int(seconds), 86_400)
        return f"{days} 天 {rest // 3600} 小时"
    return _elapsed(seconds)


# 这一项这一轮没采到时的值（和控制台同一句话，`apps/web/src/agents/host-view.ts`）。
_NOT_COLLECTED = "— 这轮没采到"
# 快照为什么算过期：间隔和倍数以控制面 `apps/server/src/agents/host-snapshot.ts` 的
# `HOST_SNAPSHOT_INTERVAL_MS`、`HOST_SNAPSHOT_STALE_AFTER_MS` 为准。
_STALE_REASON = "每 10 秒采一次，超过 3 个间隔没有新快照就算过期"


def _host_lines(agent: dict[str, Any], now: datetime) -> list[str]:
    """主机快照那几行：主机、整机 CPU、内存、每块磁盘、采集问题、快照时间。

    三种状态和控制台一致：`host` 为 null 是从来没有收到过；快照在、但主机信息 / CPU / 内存
    为 null 或磁盘列表为空是这一项没采到；过期（`host_stale`）是独立的一维，读数完整也可能过期。
    旧版本控制面没有 `host`、`host_measured_at`、`host_stale` 字段时按从来没有收到过处理。
    """
    host = agent.get("host")
    if host is None:
        return ["主机     还没有收到过快照"]
    lines: list[str] = []

    info = host.get("host")
    if info is None:
        lines.append(f"主机     {_NOT_COLLECTED}")
    else:
        parts = [
            text
            for text in (info["hostname"], info["os_pretty_name"], info["kernel_release"])
            if text
        ]
        parts.append(f"{info['cpu_count']} 核")
        parts.append(f"运行 {_uptime(info['uptime_seconds'])}")
        lines.append("主机     " + " · ".join(parts))

    cpu = host.get("cpu")
    if cpu is None:
        lines.append(f"整机 CPU  {_NOT_COLLECTED}")
    else:
        lines.append(
            f"整机 CPU  {_percent(cpu['percent'])} · 负载 "
            f"{cpu['load1']:.2f} / {cpu['load5']:.2f} / {cpu['load15']:.2f}"
        )

    memory = host.get("memory")
    if memory is None:
        lines.append(f"内存     {_NOT_COLLECTED}")
    else:
        line = (
            f"内存     {_percent(memory['used_percent'])} · 已用 {_bytes(memory['used_bytes'])}"
            f" / 共 {_bytes(memory['total_bytes'])}"
            f" · 可用 {_bytes(memory['available_bytes'])}"
        )
        if memory["swap_total_bytes"] > 0:
            line += (
                f" · 交换 {_bytes(memory['swap_used_bytes'])}"
                f" / {_bytes(memory['swap_total_bytes'])}"
            )
        lines.append(line)

    disks = host.get("disks") or []
    if not disks:
        lines.append(f"磁盘     {_NOT_COLLECTED}")
    for disk in disks:
        line = (
            f"磁盘     {disk['mount_point']}  {_percent(disk['used_percent'])}"
            f" · 已用 {_bytes(disk['used_bytes'])} / 共 {_bytes(disk['total_bytes'])}"
            f" · 可用 {_bytes(disk['available_bytes'])}"
        )
        if disk["agent_home"]:
            line += "（SFLY_HOME）"
        lines.append(line)

    problems = host.get("problems") or []
    if problems:
        lines.append("采集问题  " + "；".join(problems))

    measured_at = agent.get("host_measured_at")
    if measured_at is not None:
        seconds = max((now - parse_time(measured_at)).total_seconds(), 0)
        line = f"快照     {_elapsed(seconds)}前"
        if agent.get("host_stale"):
            line += f" · 已过期（{_STALE_REASON}）"
        lines.append(line)
    return lines


def _usage_text(usage: dict[str, Any] | None) -> str:
    """一个任务这一次尝试的进程树占用：`整机 CPU 12.5% · 96.0 MB · 3 个进程`；
    还没有两个采样点时 `cpu_percent` 是 null，写「CPU 待下次采样」（和控制台同口径）。"""
    if usage is None:
        return "—"
    cpu = (
        "CPU 待下次采样"
        if usage["cpu_percent"] is None
        else f"整机 CPU {_percent(usage['cpu_percent'])}"
    )
    return f"{cpu} · {_bytes(usage['rss_bytes'])} · {usage['processes']} 个进程"


def _usage_index(host: dict[str, Any] | None) -> dict[tuple[str, int], dict[str, Any]]:
    """快照里每个任务的占用，按 `task_id` + 尝试号建索引：只看 `task_id` 会把上一次尝试的
    数给新一次尝试（和控制台同一条规则）。"""
    usages = (host or {}).get("tasks") or []
    return {(usage["task_id"], usage["attempt"]): usage for usage in usages}


def _task_rows(
    tasks: list[dict[str, Any]],
    usages: dict[tuple[str, int], dict[str, Any]],
    now: datetime,
    *,
    running: bool,
) -> list[list[str]]:
    rows = []
    for index, task in enumerate(tasks, start=1):
        started = task["started_at"] if running else task["queued_at"]
        seconds = max((now - parse_time(started)).total_seconds(), 0) if started else None
        if running:
            status = NODE_STATUS_LABEL.get(task["status"], task["status"])
        else:
            # 排队中的任务在契约里没有 status 字段（`QueuedTaskView`）：它就是在排队。
            status = "排队中"
        row = [
            str(index),
            task["orchestration_name"],
            task["run_id"][:8],
            chain_name(task.get("chain_name")),
            task.get("display_name") or task["node_id"],
            str(task["attempt"]),
            status,
            _elapsed(seconds) if seconds is not None else "-",
        ]
        if running:
            row.append(_usage_text(usages.get((task["task_id"], task["attempt"]))))
        rows.append(row)
    return rows


def _show(session: Session, args: argparse.Namespace) -> None:
    agent = session.client.get(session.client.in_project(f"/agents/{segment(args.name)}"))
    # 「多久之前」按控制面时间算（`x-sfly-time`）；响应没带它时退回本机时间，照常输出。
    now = session.client.control_plane_time or datetime.now(timezone.utc)
    lines = [
        f"Agent    {agent['name']}（{_status(agent, now)}）",
        f"版本     {agent['info']['agent_version']}"
        f" · 对外地址 {_address(agent) or '-'}"
        f" · 最后在线 {agent['last_seen_at']}",
        "",
        *_host_lines(agent, now),
        "",
    ]

    usages = _usage_index(agent.get("host"))
    running = agent.get("running_tasks") or []
    lines.append(f"正在执行（{len(running)} 个）")
    if running:
        lines.append(
            format_table(
                ["#", "场景", "运行", "子流程", "节点", "尝试", "状态", "已执行", "占用"],
                _task_rows(running, usages, now, running=True),
            )
        )
    else:
        lines.append("  无")

    queued = agent.get("queued_tasks") or []
    lines.extend(["", f"排队中（{len(queued)} 个）"])
    if queued:
        lines.append(
            format_table(
                ["#", "场景", "运行", "子流程", "节点", "尝试", "状态", "已排队"],
                _task_rows(queued, usages, now, running=False),
            )
        )
    else:
        lines.append("  无")

    session.out.emit(agent, "\n".join(lines))


def _host_columns(host: dict[str, Any] | None) -> tuple[str, str, str]:
    """`list` 的 CPU、内存、磁盘三列：每台一行汇总，没有这一项时「—」（和控制台的三种状态一致）。

    磁盘写各块盘里最少的可用空间：装不下东西的是最紧的那块，和控制台按绝对可用字节判断的口径一样。
    """
    if host is None:
        return "—", "—", "—"
    cpu = host.get("cpu")
    memory = host.get("memory")
    disks = host.get("disks") or []
    cpu_text = "—" if cpu is None else _percent(cpu["percent"])
    memory_text = "—" if memory is None else _percent(memory["used_percent"])
    if not disks:
        disk_text = "—"
    elif len(disks) == 1:
        disk_text = f"可用 {_bytes(disks[0]['available_bytes'])}"
    else:
        lowest = min(disks, key=lambda disk: disk["available_bytes"])
        disk_text = f"{len(disks)} 块 · 最少可用 {_bytes(lowest['available_bytes'])}"
    return cpu_text, memory_text, disk_text


def _list(session: Session, args: argparse.Namespace) -> None:
    listing = session.client.get(session.client.in_project("/agents"))
    control_plane = listing["control_plane_version"]
    agents = listing["agents"]
    now = session.client.control_plane_time
    shown, hidden = apply_limit(agents, args.limit)
    rows = []
    for a in shown:
        cpu, memory, disk = _host_columns(a.get("host"))
        rows.append(
            {
                "name": a["name"],
                "status": a["status"],
                "agent_version": a["info"]["agent_version"],
                "version_matches": not a["version_mismatch"],
                "running_tasks": len(a["running_tasks"]),
                "slots": a["info"]["slots"],
                "preparing_since": a["preparing_since"],
                "address": _address(a),
                "cpu": cpu,
                "memory": memory,
                "disk": disk,
                # 开发包清单是三态（#1215）：null 是从没上报过（未知），[] 是上报过、确实没有。
                "dev_packages": None
                if a.get("dev_packages") is None
                else [d["name"] for d in a["dev_packages"]],
                "last_seen_at": a["last_seen_at"],
                "disabled_at": a.get("disabled_at"),
                "auth_kind": a.get("auth_kind"),
            }
        )
    if rows:
        text = format_table(
            [
                "Agent",
                "状态",
                "版本",
                "与控制面一致",
                "运行中任务",
                "对外地址",
                "CPU",
                "内存",
                "磁盘",
                "开发包",
            ],
            [
                [
                    r["name"],
                    _status(r, now),
                    r["agent_version"],
                    "是" if r["version_matches"] else f"否（控制面 {control_plane}）",
                    f"{r['running_tasks']}/{r['slots']}",
                    r["address"] or "-",
                    r["cpu"],
                    r["memory"],
                    r["disk"],
                    "未知" if r["dev_packages"] is None else (", ".join(r["dev_packages"]) or "-"),
                ]
                for r in rows
            ],
        )
    else:
        text = "还没有 sfly Agent 连接过控制面"
    session.out.emit(rows, text, note=more_note(hidden, len(agents), "台 Agent"))


# ---------------------------------------------------------------- Agent 凭据


def _register_credentials(group: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    creds = group.add_parser(
        "credentials",
        help="Agent 凭据：为一台 Agent 签发、导入哈希、列出、吊销（要「管理」范围）",
        description="Agent 凭据（sfly_agt_ 开头）按台签发或导入预生成哈希：只对指定名字有效，"
        "Agent 用它连控制面、"
        "下载节点包、上传产物。同一台 Agent 可以同时有几个有效的凭据（轮换：先签发新的、"
        "换进那台 Agent 的 agent.env、重启它，再吊销旧的）。"
        "第一次给 Agent 签发或导入之前要先有管理员账号并登录（sfly login）。",
    )
    sub = creds.add_subparsers(dest="credentials_command", required=True)

    issue = sub.add_parser(
        "issue",
        parents=[common_options()],
        help="为一台 Agent 签发一个凭据（原值只显示这一次）",
        description="为名为 <名称> 的 Agent 签发一个凭据。"
        "原值只在这次的输出里出现（控制面只存哈希，丢了只能重新签发）。"
        "交给安装命令时不要写在命令行参数里（进程列表、shell 历史里看得见）："
        "用 --token-only 往 stdout 只写原值一行，"
        "管道交给安装命令读，例如 "
        "sfly agent credentials issue worker-1 --token-only | ssh worker-1 "
        "'read -r SFLY_TOKEN && export SFLY_TOKEN && "
        "curl -fsSL <控制面>/install.sh | sh -s -- --name worker-1'。"
        "退出码：成功 0，失败 2。",
    )
    issue.add_argument(
        "name",
        metavar="名称",
        help="Agent 的名称（凭据只对这个名字有效；首尾不能有空白或引号，不能是 . 或 ..）",
    )
    issue.add_argument(
        "--token-only",
        action="store_true",
        help="stdout 只写凭据原值一行（给管道用），别的说明写到 stderr；不能和 --json 一起用",
    )
    issue.set_defaults(func=command(_issue))

    listing = sub.add_parser(
        "list",
        parents=[common_options()],
        help="列出一台 Agent 的凭据（前缀、状态、最后使用时间，不含原值）",
        description="列出名为 <名称> 的 Agent 的全部凭据（含已吊销的），从新到旧。"
        "不含原值：前缀只够认出是哪一个。",
    )
    listing.add_argument("name", metavar="名称", help="Agent 的名称")
    listing.set_defaults(func=command(_list_credentials))

    revoke = sub.add_parser(
        "revoke",
        parents=[common_options()],
        help="吊销一台 Agent 的一个凭据（立即失效，用它连着的连接断开）",
        description="吊销名为 <名称> 的 Agent 的凭据 <id>"
        "（sfly agent credentials list <名称> 里看 id）：立即失效，"
        "用它连着的 Agent 连接被断开，那台 Agent 手上的任务的任务凭据也立刻不认。"
        "已经吊销的再吊销不变。轮换时先让新凭据连上，再吊销旧的。",
    )
    revoke.add_argument("name", metavar="名称", help="Agent 的名称")
    revoke.add_argument("id", metavar="凭据 id", help="凭据的 id（credentials list 里的第一列）")
    revoke.set_defaults(func=command(_revoke))

    imp = sub.add_parser(
        "import",
        parents=[common_options()],
        help="为 Agent 导入预生成的凭据哈希（支持单台或 --from-file 批量，绝不接收明文）",
        description="为 Agent 导入在本机预生成的凭据哈希"
        "（只接收 13 位前缀和 64 位小写 SHA-256 哈希，绝不接收明文 token）。"
        "单台模式：sfly agent credentials import <名称> --prefix <前缀> --hash <sha256>；"
        "批量模式：sfly agent credentials import --from-file <路径|->"
        '（自动识别 JSON 数组 [{"name", "prefix", "token_hash"}] '
        "或逐行 <name> <prefix> <token_hash>，忽略空行和 # 注释）。"
        "相同项目、Agent、前缀且未吊销的哈希幂等跳过；存在任意条目失败时退出码 2。",
    )
    imp.add_argument(
        "name",
        nargs="?",
        metavar="名称",
        help="Agent 的名称（单台模式必填；不能与 --from-file 同用）",
    )
    imp.add_argument(
        "--prefix",
        metavar="前缀",
        help="凭据展示前缀（严格 sfly_agt_ 后跟 4 位小写十六进制；单台模式必填）",
    )
    imp.add_argument(
        "--hash",
        dest="token_hash",
        metavar="sha256",
        help="凭据原值的 64 位小写 SHA-256 十六进制哈希（绝不传明文；单台模式必填）",
    )
    imp.add_argument(
        "--from-file",
        metavar="路径|-",
        help="批量导入文件（传 - 从标准输入读取）：支持 JSON 数组"
        "或每行 <name> <prefix> <token_hash>",
    )
    imp.set_defaults(func=command(_import_credentials))


def _one_form(args: argparse.Namespace, flag: str) -> None:
    """`--json` 和 `--token-only`、`--env` 是三种不同的输出格式，只能选一种。"""
    if args.json and getattr(args, flag.lstrip("-").replace("-", "_")):
        raise CliError("invalid_arguments", f"--json 和 {flag} 是两种输出格式，只能给一个")


def _validate_agent_name(name: str) -> str | None:
    """和控制面签发/导入接口、控制台同一条规则、同一个先后（#791）。"""
    unsafe = name_problem("Agent 的名称", name)
    if unsafe is not None:
        return unsafe
    if is_dot_segment(name):
        return dot_segment_message("Agent 的名称")
    if has_edge_whitespace(name):
        return edge_whitespace_message("Agent 的名称")
    if has_edge_quote(name):
        return edge_quote_message("Agent 的名称")
    if len(name) > _AGENT_NAME_MAX:
        return f"Agent 的名称不能超过 {_AGENT_NAME_MAX} 个字符"
    return None


def _issue(session: Session, args: argparse.Namespace) -> None:
    _one_form(args, "--token-only")
    bad = _validate_agent_name(args.name)
    if bad is not None:
        raise CliError("invalid_arguments", bad)
    issued = session.client.request(
        "POST", session.client.in_project(f"/agents/{segment(args.name)}/credentials"), body={}
    )
    token = issued["token"]
    if args.token_only:
        # 原值一行写到 stdout，别的话写到 stderr：管道里只有原值。
        write(token, session.out.stdout)
        prefix = issued["credential"]["prefix"]
        write(
            f"已为 {args.name} 签发凭据 {prefix}…（原值只显示这一次，已经写到 stdout）",
            session.out.stderr,
        )
        return
    script = session.client.shown_url("/install.sh")
    # 一行、放在子 shell 里：两行一起粘贴时，没有括号粘贴的终端（bash 5.1 之前）里
    # `read -rs` 会读走第二行，接着粘贴的凭据被当成命令执行并进 shell 历史；
    # `read` 失败时 `&&` 让安装不运行，装完交互 shell 里不留 SFLY_TOKEN。
    install = (
        "(read -rs SFLY_TOKEN && export SFLY_TOKEN && "
        f"curl -fsSL {script} | sh -s -- --name {_quote(args.name)})"
    )
    text = "\n".join(
        [
            f"已为 {args.name} 签发凭据 {issued['credential']['prefix']}…",
            "凭据（原值只显示这一次，控制面只存哈希，丢了只能重新签发）：",
            token,
            "装到这台 Agent 上，用环境变量传凭据（不要写在命令行参数里；"
            "运行之后粘贴上面的凭据、回车）：",
            f"  {install}",
            "批量或远程安装时用 --token-only 经管道交给远程的 read，"
            "见 sfly agent credentials issue --help",
        ]
    )
    session.out.emit({"name": args.name, **issued}, text)


def _quote(value: str) -> str:
    """shell 单引号写法（名字里有特殊字符时，打印出来的命令可以直接复制运行）。

    以 `=` 开头的也加引号：zsh 默认开 `EQUALS`，词首的 `=ls` 会被展开成 `/bin/ls`，
    名称就丢了（和页面 `credential-command.ts` 的 `shellQuote` 同一个判断，#791）。
    """
    if re.fullmatch(r"[A-Za-z0-9._/@:+=-]+", value) and not value.startswith("="):
        return value
    return "'" + value.replace("'", "'\\''") + "'"


def _credential_state(credential: dict[str, Any]) -> str:
    return "已吊销" if credential["revoked_at"] else "有效"


def _list_credentials(session: Session, args: argparse.Namespace) -> None:
    listing = session.client.get(
        session.client.in_project(f"/agents/{segment(args.name)}/credentials")
    )
    credentials_ = listing["credentials"]
    if credentials_:
        text = format_table(
            ["id", "前缀", "状态", "创建时间", "最后使用", "所属用户"],
            [
                [
                    c["id"],
                    c["prefix"] + "…",
                    _credential_state(c),
                    c["created_at"],
                    c["last_used_at"] or "从未使用",
                    c["user"] or "-",
                ]
                for c in credentials_
            ],
        )
    else:
        text = f"{args.name} 还没有凭据：sfly agent credentials issue {_quote(args.name)}"
    session.out.emit(credentials_, text)


def _revoke(session: Session, args: argparse.Namespace) -> None:
    session.client.request(
        "DELETE",
        session.client.in_project(f"/agents/{segment(args.name)}/credentials/{segment(args.id)}"),
    )
    session.out.emit(
        {"name": args.name, "id": args.id, "revoked": True},
        f"已吊销 {args.name} 的凭据 {args.id}：用它连着的连接已断开，之后它连不上来",
    )


def _import_credentials(session: Session, args: argparse.Namespace) -> int:
    return run_import(session, args, _validate_agent_name)


# ---------------------------------------------------------------- 注销


def _register_deregister(group: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    deregister = group.add_parser(
        "deregister",
        parents=[common_options()],
        help="注销一台 Agent：断开连接、吊销凭据、释放名字（历史记录保留）",
        description="注销名为 <名称> 的 Agent（要「管理」范围）：断开它当前的连接，"
        "吊销它的全部 Agent 凭据，释放这个名字——之后可以换一台机器用同一个名字，"
        "要用新签发的 Agent 凭据（credentials issue）回来：共享令牌和不带凭据的连接都不再接受，"
        "原来的机器连不上、不会把名字登记回去。"
        "它手上正在跑的任务按 Agent 失联处理"
        "（租约到期后以 agent_lost 重试）。"
        "和停用不同：停用保留登记和凭据、随时可以恢复；注销不可恢复，"
        "同名的下一次登记是一台新 Agent。运行记录、事件和审计不跟着消失。"
        "已经注销、或者名字不存在时是 404（退出码 2）。",
    )
    deregister.add_argument("name", metavar="名称", help="Agent 的名称")
    deregister.set_defaults(func=command(_deregister))


def _deregister(session: Session, args: argparse.Namespace) -> None:
    session.client.request("DELETE", session.client.in_project(f"/agents/{segment(args.name)}"))
    session.out.emit(
        {"name": args.name, "deregistered": True},
        f"已注销 {args.name}：连接已断开、凭据已吊销，名字可以再用了；历史记录还留着",
    )


# ---------------------------------------------------------------- 我的开发 Agent


def _register_dev(group: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    register_dev = group.add_parser(
        "register-dev",
        parents=[common_options()],
        help="在开发机上注册我的开发 Agent（名字由控制面生成：dev-<登录名>-<主机>）",
        description="为这台开发机注册一台属于你的开发 Agent："
        "名字由控制面按 dev-<登录名>-<主机> 生成"
        "（登录名来自你的登录，不能自己给名字），凭据记在你名下。"
        "要先登录（sfly login）或设置 SFLY_API_TOKEN"
        "（没有时退出码 5）。同一个人在同一个项目里用同一个主机名只能注册一次，名字被占用时"
        "退出码 6：换 --host，或者先 sfly agent revoke-dev <名字>。"
        "凭据原值只显示这一次；--env 往 stdout 写两行 SFLY_AGENT_NAME=…、SFLY_TOKEN=…"
        "（安装脚本读它写进 agent.env，"
        "原值不经过命令行参数）。安装开发机用 install.sh --dev，它会替你调用这条命令。",
    )
    register_dev.add_argument(
        "--host",
        metavar="主机名",
        help="名字里「主机」那一段：小写字母、数字、连字符，最长 32 个字符"
        "（默认取本机的主机名，不带域名，不合格的字符换成连字符）",
    )
    register_dev.add_argument(
        "--env",
        action="store_true",
        help="stdout 写两行 SFLY_AGENT_NAME=…、SFLY_TOKEN=…（给安装脚本读）；不能和 --json 一起用",
    )
    register_dev.set_defaults(func=command(_register_dev_agent))

    revoke_dev = group.add_parser(
        "revoke-dev",
        parents=[common_options()],
        help="吊销我的开发 Agent 的凭据",
        description="吊销名为 <名称> 的开发 Agent 的凭据：要是你自己的，或者有「管理」范围。"
        "吊销之后同一个人可以重新注册（register-dev）。",
    )
    revoke_dev.add_argument("name", metavar="名称", help="开发 Agent 的名称（dev-<登录名>-<主机>）")
    revoke_dev.set_defaults(func=command(_revoke_dev))


def default_host() -> str:
    """本机的主机名，规整成开发 Agent 名字里「主机」那一段：不带域名、小写、只留字母数字和连字符、
    不以连字符开头或结尾、最长 32 个字符；规整之后是空的返回空串。"""
    host = socket.gethostname().split(".")[0].lower()
    host = re.sub(r"[^a-z0-9-]", "-", host)[:_HOST_MAX].strip("-")
    return host


def _register_dev_agent(session: Session, args: argparse.Namespace) -> int:
    _one_form(args, "--env")
    check_address(session.client.server)
    # 没有登录凭据：用专门的退出码告诉调用方（安装脚本据此决定走 sfly login 还是失败），不发请求。
    if not session.client.token:
        session.out.error(
            CliError(
                "not_logged_in",
                "没有登录凭据：注册开发 Agent 要用你自己的身份（登录或个人令牌）",
                next="sfly login（脚本里设环境变量 SFLY_API_TOKEN）",
            )
        )
        return EXIT_NOT_LOGGED_IN
    host = args.host if args.host is not None else default_host()
    if not host:
        raise CliError(
            "invalid_host",
            f"取不到合格的主机名（本机主机名是 {socket.gethostname()!r}）",
            next="sfly agent register-dev --host <主机名>",
        )
    try:
        created = session.client.request(
            "POST", session.client.in_project("/dev-agents"), body={"host": host}
        )
    except CliError as error:
        if error.code != "dev_agent_exists":
            raise
        session.out.error(
            CliError(
                error.code,
                error.message,
                next="sfly agent register-dev --host <另一个主机名>（install.sh 里是 --dev-host）；"
                "名字是你自己以前注册的开发 Agent 时，先 sfly agent revoke-dev <上面的名字>",
            )
        )
        return EXIT_NAME_TAKEN
    name, token = created["name"], created["token"]
    if args.env:
        write(f"SFLY_AGENT_NAME={name}", session.out.stdout)
        write(f"SFLY_TOKEN={token}", session.out.stdout)
        write(f"已注册开发 Agent {name}（凭据只写到 stdout 这一次）", session.out.stderr)
        return 0
    text = "\n".join(
        [
            f"已注册开发 Agent {name}",
            "凭据（原值只显示这一次，控制面只存哈希，丢了要先 sfly agent revoke-dev 再重新注册）：",
            token,
            "写进 agent.env（SFLY_AGENT_NAME、SFLY_TOKEN）后启动 Agent；"
            "install.sh --dev 会替你做这些",
        ]
    )
    session.out.emit(created, text)
    return 0


def _revoke_dev(session: Session, args: argparse.Namespace) -> None:
    session.client.request("DELETE", session.client.in_project(f"/dev-agents/{segment(args.name)}"))
    session.out.emit(
        {"name": args.name, "revoked": True},
        f"已吊销开发 Agent {args.name} 的凭据：之后可以重新注册（sfly agent register-dev）",
    )
