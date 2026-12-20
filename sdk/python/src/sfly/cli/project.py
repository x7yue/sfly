"""`sfly project`：我能进的项目（#499，ADR 0029「用户、项目与角色」）。

- `sfly project list`：列出我能进的项目（我是成员的；平台管理员看到全部），带我的角色，
  标出命令现在用的是哪一个；
- `sfly project use <项目>`：换掉登录时记下的项目（记在 `project_record.py` 的文件里，
不改凭据文件）。

命令用哪个项目：`--project` > `SFLY_PROJECT` > 登录时记下的 > `default`（`Client.from_options`）。
`sfly login` 登录时记下一个项目（{@link record_at_login}）：上次记的还能进就留着它，
只能进一个就是它，
几个时在终端里问，不在终端里（脚本）时取 `default`（能进的话）或第一个。

控制面回的项目列表在入口（{@link _projects}）一次解析成固定形状 {@link ProjectEntry}，
后面只用它，不再碰原始的字典。
"""

from __future__ import annotations

import argparse
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

from sfly.cli import credentials, project_record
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
        description="命令操作哪个项目：命令行的 --project、环境变量 SFLY_PROJECT，"
        "其次 sfly login 时记下的项目，都没有时是 default。退出码：成功 0，命令出错 2。",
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
        description="把 <项目> 记成本机登录的这台控制面默认用的项目，之后的命令默认用它"
        "（设了 --project 或 SFLY_PROJECT 时仍以它们为准）。项目要在 sfly project list 里；"
        "要先 sfly login。",
    )
    using.add_argument(
        "target", metavar="项目", help="项目标识（sfly project list 的「项目」一列）"
    )
    using.set_defaults(func=command(_use))


@dataclass(frozen=True)
class ProjectEntry:
    """控制面列出的一个项目，只取命令行用到的三项，类型都验过。"""

    id: str
    display_name: str
    role: str | None
    """我在这个项目里的角色；平台管理员不是成员时为 None。"""

    def as_json(self) -> dict[str, Any]:
        return {"id": self.id, "display_name": self.display_name, "role": self.role}


def _projects(client: Client) -> list[ProjectEntry]:
    """能进的项目（全部，不截断：判断能不能进某个项目要看全）。
    响应不是约定的形状（三项任何一项类型不对）时抛 `CliError`。"""
    listing = client.get("/projects")
    raw = listing.get("projects") if isinstance(listing, dict) else None
    if not isinstance(raw, list):
        raise CliError("bad_response", "控制面返回的项目列表不是约定的形状（GET /projects）")
    entries = []
    for item in raw:
        fields = item if isinstance(item, dict) else {}
        id_, name, role = fields.get("id"), fields.get("display_name"), fields.get("role")
        # `role` 字段必须在（packages/schema/src/http/projects.ts）：
        # 缺了不是「平台管理员不是成员」。
        if not (isinstance(id_, str) and id_ and isinstance(name, str)) or not (
            "role" in fields and (role is None or isinstance(role, str))
        ):
            raise CliError(
                "bad_response", "控制面返回的项目列表里有一项不是约定的形状（GET /projects）"
            )
        entries.append(ProjectEntry(id=id_, display_name=name, role=role))
    return entries


def role_label(project: ProjectEntry) -> str:
    if project.role is None:
        return "平台管理员（不是成员）"
    return ROLE_LABELS.get(project.role) or printable(project.role)


def _list(session: Session, args: argparse.Namespace) -> None:
    client = session.client
    projects = _projects(client)
    source = f"命令现在用的项目：{client.project}（{_SOURCES[client.project_source]}）"
    if all(p.id != client.project for p in projects):
        source += "，但你不在这个项目里：sfly project use <项目> 换一个"
    if not projects:
        session.out.emit([], NO_PROJECT, note=source)
        return
    shown, hidden = apply_limit(projects, args.limit)
    text = format_table(
        ["", "项目", "显示名", "我的角色"],
        [
            ["*" if p.id == client.project else "", p.id, p.display_name, role_label(p)]
            for p in shown
        ],
    )
    rows = [{**p.as_json(), "current": p.id == client.project} for p in shown]
    more = more_note(hidden, len(projects), "个项目")
    session.out.emit(rows, text, note=source if more is None else f"{source}\n{more}")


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
    ids = [p.id for p in _projects(Client(client.server, token=stored.token))]
    if args.target not in ids:
        known = "、".join(ids) if ids else "（没有）"
        raise CliError(
            "project_not_found",
            f"本机登录的 {stored.login_name} 不能进项目 {printable(args.target)}："
            f"他能进的是 {known}",
            next="sfly project list",
        )
    project_record.record(client.server, stored.token_id, args.target)
    note = None
    if client.project_from_env:
        note = f"环境变量 {PROJECT_ENV}={client.project} 仍然优先：去掉它之后才用 {args.target}"
    session.out.emit(
        {"project": args.target},
        f"之后的命令默认用项目 {args.target}（本机登录的 {stored.login_name}）",
        note=note,
    )


Ask = Callable[[list[ProjectEntry], str], str | None]


@dataclass(frozen=True)
class LoginProject:
    """登录时记项目这一步的结果（可选的一步，不往外抛）。

    - `recorded`：记下了 `project`；
    - `unsupported`：控制面没有列项目的接口（旧版本，404），什么都不说；
    - `no_projects`：一个项目都不能进；
    - `failed`：没记下，`message` 写原因（连不上、响应不对、写文件失败、选的时候中断……）。
    """

    outcome: Literal["recorded", "unsupported", "no_projects", "failed"]
    project: str | None = None
    message: str | None = None
    unreadable_next: str | None = None
    """记下的项目读不了（{@link project_record.RecordUnreadable}）时的补救办法：
    这时不指定项目的命令也会拒绝，不是「先用 default」。"""

    def unrecorded(self) -> dict[str, str] | None:
        """`sfly login --json` 的 `project_unrecorded`：没记下项目的原因；记下了、
        旧控制面时为 None。"""
        if self.outcome in ("recorded", "unsupported") or self.message is None:
            return None
        return {"code": self.outcome, "message": self.message}


def record_at_login(
    client: Client,
    token_id: str,
    previous: Callable[[], str | None],
    ask: Ask | None,
) -> LoginProject:
    """登录时记下一个项目。`previous()` 读上次那个登录记的项目（只当提示，读也在兜底里）；
    `ask(projects, default)` 在终端里让人选，
    不在终端里为 None。令牌已经存好、旧令牌已经吊销，
    所以这一步的任何错误（含选的时候按 Ctrl-C）都只变成「没记下」。"""
    try:
        return _record_at_login(client, token_id, previous(), ask)
    except KeyboardInterrupt:
        return LoginProject("failed", message="记项目时中断了")
    except project_record.RecordUnreadable as error:
        return LoginProject("failed", message=error.message, unreadable_next=error.next)
    except CliError as error:
        return LoginProject("failed", message=error.message)
    except OSError as error:
        return LoginProject("failed", message=f"写不了本机的项目记录：{error}")
    except Exception as error:
        return LoginProject("failed", message=f"内部错误（{type(error).__name__}）")


def _record_at_login(
    client: Client, token_id: str, previous: str | None, ask: Ask | None
) -> LoginProject:
    try:
        projects = _projects(client)
    except ApiError as error:
        if error.status == 404:
            return LoginProject("unsupported")
        raise
    ids = [p.id for p in projects]
    if not ids:
        return LoginProject("no_projects", message=NO_PROJECT)
    default = "default" if "default" in ids else ids[0]
    if previous in ids:
        chosen: str | None = previous
    elif len(ids) == 1 or ask is None:
        chosen = default
    else:
        chosen = ask(projects, default)
    if chosen is None:
        return LoginProject("failed", message="没有选项目")
    project_record.record(client.server, token_id, chosen)
    return LoginProject("recorded", project=chosen)
