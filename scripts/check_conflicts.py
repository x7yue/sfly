#!/usr/bin/env python3
"""合并冲突标记的检查（`pnpm lint:conflicts`，#882）：跟踪的文本文件里不该留下冲突标记。

Git 合错了会把这些行写进工作区，提交上去之后只有人眼能发现，所以放进 `pnpm lint`：

1. 以 `<<<<<<< ` 开头的行；
2. 以 `>>>>>>> ` 开头的行；
3. 单独一行 `=======`，并且它上面的最近一个标记是 `<<<<<<<`（分界行；没有和它配对的
   `=======` 可能是 Markdown 的标题下划线，不算）。

Markdown（`.md`）里 ``` 或 ~~~ 围起来的代码块中的行不算：文档里会写冲突标记当示例。

查 `git ls-files` 列出的文件。不查：本脚本和它的测试、二进制文件、读不出 UTF-8 的文件
（和 `check_terms.py` 一样）。`--check` 之外的参数当作要查的文件列表，不传时查全部。

有问题时逐条写出「文件:行」和那一行，退出码 1。
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
START = re.compile(r"^<{7} ")
SEPARATOR = re.compile(r"^={7}\s*$")
END = re.compile(r"^>{7} ")
FENCE = re.compile(r"^ {0,3}(?P<char>`{3,}|~{3,})")
# 不查的文件：本脚本和它的测试里有意写着这些标记。
SKIPPED_FILES = {"scripts/check_conflicts.py", "scripts/tests/test_check_conflicts.py"}


def tracked_files(root: Path) -> dict[str, str]:
    names = subprocess.run(
        ["git", "ls-files", "-z"], cwd=root, capture_output=True, check=True
    ).stdout.decode("utf-8")
    files: dict[str, str] = {}
    for name in filter(None, names.split("\0")):
        try:
            files[name] = (root / name).read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
    return files


def fenced_lines(lines: list[str]) -> list[bool]:
    """每一行是不是在 ``` 或 ~~~ 围起来的代码块里（含围栏本身）。"""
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


def problems_in(path: str, text: str, markdown: bool = False) -> list[str]:
    lines = text.splitlines()
    fenced = fenced_lines(lines) if markdown else [False] * len(lines)
    found: list[str] = []
    unclosed = False
    for number, (line, in_fence) in enumerate(zip(lines, fenced, strict=True), 1):
        if in_fence:
            continue
        where = f"{path}:{number}"
        if START.match(line):
            found.append(f"{where}: 冲突的开始标记「{line}」")
            unclosed = True
        elif END.match(line):
            found.append(f"{where}: 冲突的结束标记「{line}」")
            unclosed = False
        elif SEPARATOR.match(line) and unclosed:
            found.append(f"{where}: 冲突的分界行「{line}」")
    return found


def main(argv: list[str]) -> int:
    if argv:
        files = {}
        for name in argv:
            path = Path(name)
            path = path if path.is_absolute() else ROOT / path
            try:
                files[str(path.relative_to(ROOT))] = path.read_text(encoding="utf-8")
            except ValueError:
                files[str(path)] = path.read_text(encoding="utf-8")
            except (UnicodeDecodeError, OSError):
                continue
    else:
        try:
            files = tracked_files(ROOT)
        except (subprocess.CalledProcessError, FileNotFoundError):
            print("冲突标记检查：不是 git 工作区（或没有 git），跳过", file=sys.stderr)
            return 0
    found: list[str] = []
    for name, text in sorted(files.items()):
        if name in SKIPPED_FILES:
            continue
        found += problems_in(name, text, markdown=name.endswith(".md"))
    for problem in found:
        print(problem, file=sys.stderr)
    if found:
        print(f"冲突标记检查：{len(found)} 处要删掉（合错了，把冲突解决完再提交）", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
