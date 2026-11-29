"""`sfly project`：我能进的项目（#499，ADR 0029「用户、项目与角色」）。

- `sfly project list`：列出我能进的项目（我是成员的；平台管理员看到全部），带我的角色，
  标出命令现在用的是哪一个；
- `sfly project use <项目>`：换掉登录时记下的项目（只改本机凭据文件里这台控制面的那一条）。

命令用哪个项目：`--project` > `SFLY_PROJECT` > 登录时记下的 > `default`（`Client.from_options`）。
`sfly login` 登录时记下一个项目（`choose_at_login`）：上次记的还能进就留着它，只能进一个就是它，
几个时在终端里问，不在终端里（脚本）时取 `default`（能进的话）或第一个。
"""

from __future__ import annotations

import argparse
from collections.abc import Callable
from typing import Any

from sfly.cli import credentials
from sfly.cli.client import PROJECT_ENV, ApiError, Client
from sfly.cli.errors import CliError
from sfly.cli.output import add_limit_option, apply_limit, format_table, more_note
from sfly.cli.safe_text import printable
from sfly.cli.session import Session, command, common_options

ROLE_LABELS = {"read_only": "只读", "editor": "编辑者", "project_admin": "项目管理员"}
NO_PROJECT = "你还没有加入任何项目：请平台管理员或项目管理员把你加进项目"
_SOURCES = {
    "option": "命令行的 --project",
    "env": f"环境变量 {PROJECT_ENV}",
    "login": "登录时记下的",
    "default": "默认",
}


def register(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = sub.add_parser(
        "project",
        help="项目：列出我能进的项目，换命令默认用的项目",
        description="命令操作哪个项目：环境变量 SFLY_PROJECT，其次 sfly login 时记下的项目，"
        "都没有时是 default。退出码：成功 0，命令出错 2。",
    )
    group = parser.add_subparsers(dest="project_command", required=True)

    listing = group.add_parser(
        "list",
        parents=[common_options()],
        help="列出我能进的项目和我的角色，* 是命令现在用的项目",
        description="列出我是成员的项目（平台管理员看到全部），按标识排序，带我的角色；"
        "* 标出命令现在用的项目，最后一行写明它是从哪里来的。"
        "超过 --limit 时提示还有多少个。"
        "--json 输出项目的数组，每项的 current 表示是不是命令现在用的。",
    )
    add_limit_option(listing)
    listing.set_defaults(func=command(_list))

    using = group.add_parser(
        "use",
        parents=[common_options()],
        help="换掉登录时记下的项目（之后的命令默认用它）",
        description="把 <项目> 记进本机凭据文件里这台控制面的那一条，之后的命令默认用它"
        "（SFLY_PROJECT 设了时仍以它为准）。项目要在 sfly project list 里；要先 sfly login。",
    )
    # 不叫 project：平台命令的公共选项 --project 也落在 args.project 上。
    using.add_argument(
        "target", metavar="项目", help="项目标识（sfly project list 的「项目」一列）"
    )
    using.set_defaults(func=command(_use))


def _projects(client: Client) -> list[dict[str, Any]]:
    """能进的项目（全部，不截断：判断能不能进某个项目要看全）。
    响应不是约定的形状时抛 `CliError`。"""
    listing = client.get("/projects")
    projects = listing.get("projects") if isinstance(listing, dict) else None
    if not isinstance(projects, list) or not all(
        isinstance(p, dict) and isinstance(p.get("id"), str) for p in projects
    ):
        raise CliError("bad_response", "控制面返回的项目列表不是约定的形状（GET /projects）")
    return projects


def role_label(project: dict[str, Any]) -> str:
    role = project.get("role")
    return ROLE_LABELS.get(role, str(role)) if role else "平台管理员（不是成员）"


def _list(session: Session, args: argparse.Namespace) -> None:
    client = session.client
    projects = _projects(client)
    source = f"命令现在用的项目：{client.project}（{_SOURCES[client.project_source]}）"
    if all(p["id"] != client.project for p in projects):
        source += "，但你不在这个项目里：sfly project use <项目> 换一个"
    if not projects:
        session.out.emit([], NO_PROJECT, note=source)
        return
    shown, hidden = apply_limit(projects, args.limit)
    rows = [{**p, "current": p["id"] == client.project} for p in shown]
    text = format_table(
        ["", "项目", "显示名", "我的角色"],
        [
            [
                "*" if p["current"] else "",
                printable(p["id"]),
                printable(str(p.get("display_name", ""))),
                role_label(p),
            ]
            for p in rows
        ],
    )
    more = more_note(hidden, len(projects), "个项目")
    session.out.emit(rows, text, note=source if more is None else f"{more}\n{source}")


def _use(session: Session, args: argparse.Namespace) -> None:
    client = session.client
    stored = credentials.load(client.server)
    if stored is None:
        raise CliError(
            "not_logged_in",
            "本机没有登录这台控制面：项目记在 sfly login 存下的凭据里",
            next="sfly login",
        )
    # 用这次要改的那个登录自己的令牌去问它能进哪些项目：
    # 命令这次的身份可能是 SFLY_API_TOKEN，别人的。
    ids = [p["id"] for p in _projects(Client(client.server, token=stored.token))]
    if args.target not in ids:
        known = "、".join(ids) if ids else "（没有）"
        raise CliError(
            "project_not_found",
            f"本机登录的 {stored.login_name} 不能进项目 {printable(args.target)}："
            f"他能进的是 {known}",
            next="sfly project list",
        )
    if not credentials.set_project(client.server, stored.token_id, args.target):
        raise CliError(
            "login_changed",
            "本机这台控制面的登录在这期间变了（登出了或换了登录），没有记下项目",
            next=f"sfly project use {args.target}",
        )
    note = None
    if client.project_source == "env":
        note = f"环境变量 {PROJECT_ENV}={client.project} 仍然优先：去掉它之后才用 {args.target}"
    session.out.emit(
        {"project": args.target},
        f"之后的命令默认用项目 {args.target}（本机登录的 {stored.login_name}）",
        note=note,
    )


Ask = Callable[[list[dict[str, Any]], str], str]


def choose_at_login(
    client: Client, previous: str | None, ask: Ask | None
) -> tuple[str | None, list[dict[str, Any]] | None]:
    """登录时记下哪个项目，和能进的项目（控制面没有列项目的接口时都是 None）。
    `previous` 是上次登录记的；`ask(projects, default)` 在终端里让人选，不在终端里为 None。
    别的失败（连不上、响应不对）抛出，由 `sfly login` 说明没记下项目。"""
    try:
        projects = _projects(client)
    except ApiError as error:
        if error.status == 404:
            return None, None
        raise
    ids = [p["id"] for p in projects]
    if not ids:
        return None, projects
    if previous in ids:
        return previous, projects
    default = "default" if "default" in ids else ids[0]
    if len(ids) == 1 or ask is None:
        return default, projects
    return ask(projects, default), projects
