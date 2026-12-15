"""放行名单里的环境变量名（scripts/doc-references.allow，#1123）：条数钉死，每条都写理由。

名单是给人看的：文档里写一个代码里不用的名字，必须在名单上写清哪份文档、为什么故意提到它。
这条测试钉住环境变量那一类的条数——名单要多一条，就得改这里的数字，改的时候在 PR 里说明
是哪份文档、为什么要提这个名字，名单不会悄悄变长。
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ALLOW = ROOT / "scripts" / "doc-references.allow"

_spec = importlib.util.spec_from_file_location("doc_env", ROOT / "scripts" / "doc_env.py")
assert _spec is not None and _spec.loader is not None
doc_env = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(doc_env)

# 环境变量名这一类的放行条数：docs/ARCHITECTURE.md 与 docs/guide/platform-cli.md 各一条
# SFLY_NICKNAME（#494），原因写在名单上。多一条要同时改这里。
ENV_NAME_ENTRIES = 2


def env_name_entries() -> list[tuple[int, list[str]]]:
    """名单里引用一栏是环境变量名的行：（行号，三段「文件 | 名字 | 原因」）。"""
    found: list[tuple[int, list[str]]] = []
    for number, raw in enumerate(ALLOW.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = [part.strip() for part in line.split("|", 2)]
        if len(parts) == 3 and doc_env.NAME.fullmatch(parts[1]):
            found.append((number, parts))
    return found


def test_the_env_name_allow_list_has_exactly_two_entries() -> None:
    found = env_name_entries()

    assert len(found) == ENV_NAME_ENTRIES, (
        "环境变量名的放行条数变了。多一条要在 PR 里写清是哪份文档、为什么故意提一个代码里"
        "不用的名字，并同时改 ENV_NAME_ENTRIES——这不是修好检查，是名单真该这么长。现在有：\n"
        + "\n".join(f"scripts/doc-references.allow:{number} {parts[1]}" for number, parts in found)
    )


def test_every_env_name_allow_entry_says_why() -> None:
    for number, parts in env_name_entries():
        assert all(parts), (
            f"scripts/doc-references.allow:{number} 只写了名字不够："
            "写成「文件 | 名字 | 原因」，原因说清哪份文档为什么故意提这个名字。"
        )
