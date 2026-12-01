#!/usr/bin/env python3
"""术语检查（`pnpm lint:docs` 的一部分）：GLOSSARY.md 里不用的说法不再出现在仓库里。

两部分：

1. secret 参数的旧说法（GLOSSARY.md「secret 参数」）：「敏感」「保密」「机密」。界面、命令行、文档、
   报错、代码注释和测试里，这个概念只写「secret」（参数、值、环境变量）。「敏感」只有
   `INSENSITIVE_PHRASES` 里的固定搭配（`大小写不敏感` 这类，说的是大小写、空白，不是参数）不算；
   别的「不敏感」（「不敏感参数」「这个参数不敏感」）照报。这几个是单字搭配的常用词，所以词表
   （`DEPRECATED`）写在本脚本里。
2. GLOSSARY.md 每个词条 `_Checked_:` 行列的说法（#440 CHK-12）：
   它们是同一个词条 `_Avoid_:` 里的一部分，
   只收多字、没有别的意思的；用了就报，写成词条的名字。`_Checked_` 里的说法不在这个词条的 `_Avoid_`
   里、或者只有一个字时，GLOSSARY.md 本身报错。要再守一个说法：把它加进那个词条的 `_Checked_` 行
   （先把仓库里现有的改掉）。

查 `git ls-files` 列出的文件（工作区里的内容）：新建、还没 `git add` 的文件本机查不到，推送前钩
子和 CI 里会查。不查：`GLOSSARY.md`（不用的说法就写在那里）、`docs/adr/`（历史决定，不改写）、
`docs/research/`、`docs/prototype/`、`docs/perf/`（历史材料）、本脚本和它的测试；二进制文件、读
不出 UTF-8 的文件。

确实要写这些词（别的意思）时，在 `scripts/terms.allow` 加一行 `文件 | 原文 | 原因`：原文是那一
行里的一段话，必须含被报的那个词，只放过落在这段话里的那一处（同一行里别的旧说法照报）；原文里不
能有 `|`（表格行取不含 `|` 的一段）；原因必填。不再需要放行时这一行也会报错，要删掉。能改写的先
改写。失败时退出码 1。
"""

from __future__ import annotations

import functools
import re
import subprocess
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ALLOW_FILE = "scripts/terms.allow"
USE = "secret（参数、值、环境变量）"


@dataclass(frozen=True)
class Deprecated:
    """一个旧说法：正则，和不算的固定搭配（这个词在这些搭配里是别的意思）。"""

    pattern: re.Pattern[str]
    fixed: tuple[str, ...] = ()


# 「敏感」在这些固定搭配里说的是大小写、空白，不是参数。新加一种写法要在这里列出来，
# 别的「不敏感」照报。
INSENSITIVE_PHRASES = ("大小写不敏感", "大小写、连字符、空白不敏感")
DEPRECATED: tuple[Deprecated, ...] = (
    Deprecated(re.compile("敏感"), INSENSITIVE_PHRASES),
    Deprecated(re.compile("保密")),
    Deprecated(re.compile("机密")),
)
# 不查的路径前缀和文件。
SKIPPED_PREFIXES = ("docs/adr/", "docs/research/", "docs/prototype/", "docs/perf/")
SKIPPED_FILES = {
    "GLOSSARY.md",
    "scripts/check_terms.py",
    "scripts/tests/test_check_terms.py",
    ALLOW_FILE,
}


GLOSSARY = "GLOSSARY.md"
ENTRY = re.compile(r"^\*\*(.+?)\*\*(?:（[^）]*）)?:\s*$")


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    text: str
    word: str
    column: int
    raw: str
    #: 该怎么写。
    use: str


def glossary_terms(text: str) -> tuple[dict[str, str], list[str]]:
    """`_Checked_` 列的说法 → 它所在词条的名字；以及 GLOSSARY.md 本身写法不对的说明。"""
    terms: dict[str, str] = {}
    problems: list[str] = []
    entry: str | None = None
    avoid: set[str] = set()
    for number, line in enumerate(text.splitlines(), start=1):
        if heading := ENTRY.match(line):
            entry, avoid = heading.group(1), set()
        elif line.startswith("_Avoid_:"):
            items = re.split(r"[、；]", line.removeprefix("_Avoid_:"))
            avoid = {re.sub(r"（[^）]*）", "", item).strip() for item in items}
        elif line.startswith("_Checked_:"):
            for word in (w.strip() for w in line.removeprefix("_Checked_:").split("、")):
                where = f"{GLOSSARY}:{number}"
                if entry is None or word not in avoid:
                    problems.append(f"{where}：_Checked_ 里的「{word}」不在这个词条的 _Avoid_ 里")
                elif len(word) < 2:
                    problems.append(f"{where}：_Checked_ 只收多字的说法，「{word}」只有一个字")
                elif word in terms:
                    problems.append(f"{where}：「{word}」已经在「{terms[word]}」的 _Checked_ 里")
                else:
                    terms[word] = entry
    return terms, problems


def matches(line: str, terms: Mapping[str, str]) -> list[tuple[int, str, str]]:
    """一行里出现的不用的说法：（起点，原文，该怎么写），固定搭配里的不算。"""
    found: list[tuple[int, str, str]] = []
    for deprecated in DEPRECATED:
        excused = [
            (m.start(), m.end())
            for phrase in deprecated.fixed
            for m in re.finditer(re.escape(phrase), line)
        ]
        for match in deprecated.pattern.finditer(line):
            if not any(start <= match.start() and match.end() <= end for start, end in excused):
                found.append((match.start(), match.group(0), f"{USE}（{GLOSSARY}「secret 参数」）"))
    if terms:
        for match in _alternation(tuple(terms)).finditer(line):
            entry = terms[match.group(0)]
            found.append((match.start(), match.group(0), f"「{entry}」（{GLOSSARY}「{entry}」）"))
    return sorted(found)


@functools.cache
def _alternation(words: tuple[str, ...]) -> re.Pattern[str]:
    """所有 `_Checked_` 说法合成一个正则（长的在前），一行只扫一遍。"""
    return re.compile("|".join(re.escape(w) for w in sorted(words, key=len, reverse=True)))


def find_deprecated(files: Mapping[str, str], terms: Mapping[str, str]) -> list[Finding]:
    """`files`（仓库路径 → 内容）里出现的不用的说法，按路径、行号、位置排序。"""
    found: list[Finding] = []
    for path in sorted(files):
        if path in SKIPPED_FILES or path.startswith(SKIPPED_PREFIXES):
            continue
        for number, line in enumerate(files[path].splitlines(), start=1):
            for column, word, use in matches(line, terms):
                found.append(Finding(path, number, line.strip(), word, column, line, use))
    return found


def parse_allow(text: str, terms: Mapping[str, str]) -> tuple[list[tuple[str, str]], list[str]]:
    """放行名单：（文件，原文）的列表，和写法不对的行的说明。"""
    entries: list[tuple[str, str]] = []
    problems: list[str] = []
    for number, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = [part.strip() for part in line.split("|")]
        if len(parts) != 3 or not all(parts):
            problems.append(f"{ALLOW_FILE}:{number}：要写成「文件 | 原文 | 原因」，三项都不能空")
            continue
        if not matches(parts[1], terms):
            problems.append(
                f"{ALLOW_FILE}:{number}：原文「{parts[1]}」里没有不用的说法，不需要放行，删掉这一行"
            )
            continue
        entries.append((parts[0], parts[1]))
    return entries, problems


def is_allowed(finding: Finding, quote: str) -> bool:
    """这一处是不是落在这一行里的 `quote` 那一段话里。"""
    start = finding.raw.find(quote)
    while start != -1:
        if start <= finding.column and finding.column + len(finding.word) <= start + len(quote):
            return True
        start = finding.raw.find(quote, start + 1)
    return False


def check(files: Mapping[str, str], allow_text: str) -> list[str]:
    """检查，返回要报的问题（空表示通过）。"""
    terms, problems = glossary_terms(files.get(GLOSSARY, ""))
    allowed, allow_problems = parse_allow(allow_text, terms)
    problems += allow_problems
    used: set[tuple[str, str]] = set()
    for finding in find_deprecated(files, terms):
        key = next(
            (
                (path, quote)
                for path, quote in allowed
                if path == finding.path and is_allowed(finding, quote)
            ),
            None,
        )
        if key is not None:
            used.add(key)
            continue
        problems.append(
            f"{finding.path}:{finding.line}：「{finding.word}」是不用的说法，写成 {finding.use}"
            f"：{finding.text[:100]}"
        )
    for path, quote in allowed:
        if (path, quote) not in used:
            problems.append(
                f"{ALLOW_FILE}：放行的「{path} | {quote}」已经没有对应的内容，删掉这一行"
            )
    return problems


def tracked_files(root: Path) -> dict[str, str]:
    names = subprocess.run(
        ["git", "ls-files", "-z"], cwd=root, capture_output=True, check=True
    ).stdout.decode("utf-8")
    files: dict[str, str] = {}
    for name in filter(None, names.split("\0")):
        path = root / name
        try:
            files[name] = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
    return files


def main() -> int:
    root = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT
    try:
        files = tracked_files(root)
    except (subprocess.CalledProcessError, FileNotFoundError):
        print("术语检查：不是 git 工作区（或没有 git），跳过", file=sys.stderr)
        return 0
    allow = root / ALLOW_FILE
    problems = check(files, allow.read_text(encoding="utf-8") if allow.exists() else "")
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        print(f"术语检查：{len(problems)} 处不通过", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
