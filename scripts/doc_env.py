"""文档里的环境变量名（`SFLY_*`）要真的是代码里用的那一个（#1123，文档引用的第 8 类）。

口径是「名字存在」：文档里写的每个 `SFLY_*` 名字，要在仓库里 Markdown 之外的文件里出现过——控制面
（`apps/server/src/config/env-settings.ts`）、Agent（`agent/src`）、命令行（`sdk/python/src`）、部署文件
（`deploy/`）和脚本都在这批文件里，从代码扫，不手抄清单。只比名字，不比默认值、单位、是否必填；
反过来「代码读的每个变量文档都写了」也不查（#1123 定的第 1 种口径）。

占位写法不算名字，不查：`SFLY_*`、`SFLY_<名称>`、`SFLY_…`、`SFLY_名称` —— 它们不是某一个变量，
示例里、描述用户项目时这样写，一眼看出是占位。正则只认 `SFLY_` 加字母、数字、下划线，并且以字母或
数字结尾，这些写法结尾不是字母或数字，自然不算。确实要让文档写一个代码里没有的字面名字时，在
`scripts/doc-references.allow` 加一行「文件 | 名字 | 原因」。

已知的盲点（查不出，不会报错）：名字只剩在某个代码文件的注释或测试夹具里也算「有」（代码已经不读了，
检查看不出来）；只出现在别的 Markdown 里的不算；大小写写错的名字（`SFLY_home`）按不存在报，
提示里给出大小写对的写法。
"""

from __future__ import annotations

import difflib
import re
from collections.abc import Callable, Iterable, Iterator

# `SFLY_` 加字母、数字、下划线，以字母或数字结尾；前面不能紧挨这些字符（`MY_SFLY_HOME` 里的不算）。
NAME = re.compile(r"(?<![A-Za-z0-9_])SFLY_[A-Za-z0-9_]*[A-Za-z0-9](?![A-Za-z0-9_])")
# 文档模板的占位（`{{SFLY_VERSION}}`）：里面的名字不是某个变量。
TEMPLATE = re.compile(r"\{\{[^{}]*\}\}")


def names_in(text: str) -> Iterable[str]:
    """文字里的环境变量名（按出现的顺序，可以重复）。"""
    return NAME.findall(TEMPLATE.sub(" ", text))


def guesses(name: str, known: set[str]) -> list[str]:
    """可能想写的名字：大小写写错的、和它相近的。"""
    upper = name.upper()
    case = [upper] if upper != name and upper in known else []
    close = difflib.get_close_matches(name, sorted(known), 3, 0.6)
    return list(dict.fromkeys(case + close))[:3]


def check_line(known: set[str], line: str) -> Iterable[tuple[str, str, list[str]]]:
    """这一行里对不上的名字：（名字，说明，猜的写法）。"""
    for name in dict.fromkeys(NAME.findall(TEMPLATE.sub(" ", line))):
        if name in known:
            continue
        hints = [f"是不是 {guess}？" for guess in guesses(name, known)]
        yield (
            name,
            f"文档里的环境变量 {name} 在代码里没有："
            "控制面、Agent、命令行和部署文件里都没有这个名字。",
            hints,
        )


def problems(
    files: Iterable[str],
    is_source: Callable[[str], bool],
    read: Callable[[str], list[str]],
) -> Iterator[tuple[str, int, str, str, list[str]]]:
    """对不上的名字：（文件，行号，名字，说明，猜的写法）。

    `files`、`is_source`、`read` 来自 `check_doc_references.Repo`：被查的 Markdown 里写的名字，
    要在同一批被查的、Markdown 之外的文件里出现过。`read` 在第一次遍历时读的是代码文件，
    第二次遍历时读的是文档。
    """
    known: set[str] = set()
    for path in files:
        if path.endswith(".md") or not is_source(path):
            continue
        known.update(names_in("\n".join(read(path))))
    for path in sorted(files):
        if not (path.endswith(".md") and is_source(path)):
            continue
        for number, line in enumerate(read(path), 1):
            for name, message, hints in check_line(known, line):
                yield path, number, name, message, hints
