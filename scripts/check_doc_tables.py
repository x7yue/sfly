#!/usr/bin/env python3
"""文档里的表格必须有分隔行（`pnpm lint:docs` 的一部分，#1052）。

Markdown 表格在空行处结束：一张表中间多了空行，后面几行就成了没有表头的孤立 `|` 行，
渲染出来不是表格，评审时也不好发现。这里查的是「连续的 `|` 行组成的块」里有没有一行分隔行
（`| --- |` 这种，允许 `:` 和空格），没有就报出文件、行号和那一行的样子。

不查：`docs/adr/`、`docs/research/`（历史材料）、`docs/perf/<版本>/`（历史报告）、
e2e 的文档夹具（和 `check_doc_references.py` 一样）；``` 和 ~~~ 围起来的代码块里的行不算。
看的是工作区里的内容，新建、还没 `git add` 的文件本机查不到。
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKIPPED_PREFIXES = (
    "docs/adr/",
    "docs/research/",
    "apps/web/e2e/docs-fixture/",
    "apps/web/e2e/docs-typography-fixture/",
)
SKIPPED_PATTERNS = (re.compile(r"^docs/perf/[^/]+/"),)
# 表格行：最多缩进 3 个空格再写 `|`（再深就是缩进代码块）。
ROW = re.compile(r"^ {0,3}\|")
# 分隔行：`| --- | :---: |`，允许两头和单元格里的空格。
SEPARATOR = re.compile(r"^ {0,3}\|(?: *:?-+:? *\|)+ *$")
FENCE = re.compile(r"^ {0,3}(?P<char>`{3,}|~{3,})")


def tracked_docs(root: Path) -> list[str]:
    names = subprocess.run(
        ["git", "ls-files", "-z", "*.md"], cwd=root, capture_output=True, check=True
    ).stdout.decode("utf-8")
    return [
        name
        for name in filter(None, names.split("\0"))
        if not name.startswith(SKIPPED_PREFIXES)
        and not any(pattern.match(name) for pattern in SKIPPED_PATTERNS)
    ]


def fenced_lines(lines: list[str]) -> list[bool]:
    inside: list[bool] = []
    open_fence: str | None = None
    for line in lines:
        fence = FENCE.match(line)
        if open_fence is None:
            if fence:
                open_fence = fence.group("char")[0]
                inside.append(True)
            else:
                inside.append(False)
        else:
            inside.append(True)
            if fence and fence.group("char")[0] == open_fence:
                open_fence = None
    return inside


def problems_in(path: str, text: str) -> list[str]:
    lines = text.splitlines()
    fenced = fenced_lines(lines)
    found: list[str] = []
    index = 0
    while index < len(lines):
        if fenced[index] or not ROW.match(lines[index]):
            index += 1
            continue
        start = index
        while index < len(lines) and not fenced[index] and ROW.match(lines[index]):
            index += 1
        block = lines[start:index]
        if not any(SEPARATOR.match(line) for line in block):
            found.append(
                f"{path}:{start + 1}: 表格没有分隔行（`| --- |` 那一行），"
                f"后面 {len(block)} 行不会是表格；是不是中间多了空行？"
            )
    return found


def check(root: Path, names: list[str]) -> list[str]:
    problems: list[str] = []
    for name in names:
        try:
            text = (root / name).read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        problems += problems_in(name, text)
    return problems


def main() -> int:
    try:
        names = tracked_docs(ROOT)
    except (subprocess.CalledProcessError, FileNotFoundError):
        print("文档表格检查：不是 git 工作区（或没有 git），跳过", file=sys.stderr)
        return 0
    problems = check(ROOT, names)
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        print(f"文档表格检查：{len(problems)} 处要补分隔行", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
