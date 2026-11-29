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
from sfly.cli.home import sfly_home

PROJECTS_DIR = "projects"


def record_path(server: str) -> Path:
    digest = hashlib.sha256(server.rstrip("/").encode()).hexdigest()[:32]
    return sfly_home() / PROJECTS_DIR / f"{digest}.json"


def recorded(server: str, stored: credentials.StoredCredential | None) -> str | None:
    """这个登录（`stored`）记下的项目；没有登录、没记、记的是别的登录（`token_id` 不同）、
    文件坏了时为 None。"""
    if stored is None:
        return None
    try:
        data = json.loads(record_path(server).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("token_id") != stored.token_id:
        return None
    project = data.get("project")
    return project if isinstance(project, str) and project else None


def record(server: str, token_id: str, project: str) -> None:
    """给 `token_id` 这个登录记下项目（整份替换这台控制面的记录）。"""
    credentials.write_private_json(
        record_path(server),
        {"server": server.rstrip("/"), "token_id": token_id, "project": project},
    )
