"""登录时记下的项目（#499）：`sfly login` 记、`sfly project use` 换，
命令在没有 `SFLY_PROJECT` 时用它。

记在凭据文件之外：每台控制面一个文件 `$SFLY_HOME/projects/<地址的哈希>.json`，
内容 `{server, token_id, project}`，整份原子替换
（先写临时文件再换名，`credentials.write_private_json`）。
读的时候只有 `token_id` 和凭据文件里这台控制面此刻的登录相同才用，
对不上（登出了、换了登录）就当没记。所以：
- 改项目不碰凭据文件，不可能让一条已经登出的登录回来，任何平台都不用加锁；
- 登出不用管它，留下的记录 `token_id` 对不上，自然失效；重新登录也不会把旧登录的项目带给新登录；
- 每个文件只有整份替换，没有读改写，两条命令同时写只是后写的那个生效。

命令行里取「登录时记下的项目」都经 {@link recorded}：`Client.from_options`、`sfly project list`、
`sfly project use`、`sfly login`（读上次的当提示）。
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from sfly.cli import credentials
from sfly.cli.errors import CliError
from sfly.cli.home import sfly_home

PROJECTS_DIR = "projects"


def record_path(server: str) -> Path:
    digest = hashlib.sha256(server.rstrip("/").encode()).hexdigest()[:32]
    return sfly_home() / PROJECTS_DIR / f"{digest}.json"


class RecordUnreadable(CliError):
    """记录文件在，却读不了（权限不够、不是文件、内容不是约定的形状）。不能当成「没记过」：
    那样命令会悄悄换成 `default`，作用到另一个项目上；登录时还会把它覆盖掉。"""

    def __init__(self, path: Path, reason: str) -> None:
        super().__init__(
            "project_record_unreadable",
            f"读不了本机记下的项目（{path}：{reason}）",
            next=f"修好这个文件的权限，或者删掉它（rm {path}）再 sfly project use <项目>；"
            "这一次也可以用环境变量 SFLY_PROJECT 指定项目",
        )


class RecordUnwritable(CliError):
    """记录文件写不了。"""

    def __init__(self, path: Path, error: OSError) -> None:
        super().__init__(
            "project_record_unwritable",
            f"写不了本机的项目记录（{path}：{error.strerror or error}）",
            next="修好 $SFLY_HOME/projects 目录的权限后再 sfly project use <项目>",
        )


def recorded(server: str, stored: credentials.StoredCredential | None) -> str | None:
    """这个登录（`stored`）记下的项目；没有登录、没记过（文件不存在）、
    记的是别的登录（`token_id` 不同）时为 None。
    文件在却读不了、内容不对时抛 {@link RecordUnreadable}，不当成没记过。"""
    if stored is None:
        return None
    path = record_path(server)
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except OSError as error:
        raise RecordUnreadable(path, error.strerror or str(error)) from None
    except UnicodeDecodeError:
        raise RecordUnreadable(path, "不是 UTF-8 文本") from None
    try:
        data = json.loads(text)
    except ValueError:
        raise RecordUnreadable(path, "不是合法的 JSON") from None
    # 形状要完整：每个字段都查，缺了或类型不对都不当成「没记过」（不管 token_id 对不对得上）。
    if not isinstance(data, dict):
        raise RecordUnreadable(path, "内容不是约定的形状")
    server_field, token_id, project = data.get("server"), data.get("token_id"), data.get("project")
    if not (
        isinstance(server_field, str)
        and isinstance(token_id, str)
        and isinstance(project, str)
        and project
    ):
        raise RecordUnreadable(path, "内容不是约定的形状")
    if token_id != stored.token_id:
        return None
    return project


def record(server: str, token_id: str, project: str) -> None:
    """给 `token_id` 这个登录记下项目（整份替换这台控制面的记录）。
    写不了时抛 {@link RecordUnwritable}。"""
    path = record_path(server)
    try:
        credentials.write_private_json(
            path, {"server": server.rstrip("/"), "token_id": token_id, "project": project}
        )
    except OSError as error:
        raise RecordUnwritable(path, error) from None
