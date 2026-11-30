"""失败原因的一行：任务错误信息的摘要，命令行摘要里「错误：…」那一行用它。

规则与网页、控制面一致（`packages/schema/src/run-failures.ts` 的 `errorHeadline`），两边共用用例表
`testdata/error-headline-cases.json`：

- 取错误信息里第一行有内容的文字，去掉首尾空白；
- 行首是异常的模块路径（`sfly_std.assert_.AssertionFailed: x`）时去掉它，取 `AssertionFailed: x`；
- 这一行以冒号（半角 `:` 或全角 `：`）结尾、下一行紧接着有内容（不是空行，也不是堆栈的开头）时，
  把下一行接上去：全角冒号后直接接，半角冒号后隔一个空格，只接一行。

只管这一行摘要：完整的错误信息原样保留（`--json` 里是原文），没有并进摘要的各行照旧显示在它下面。
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from sfly.cli.safe_text import untrusted

#: 行首的异常模块路径：小写字母、数字、下划线的名字加点，后面是首字母大写的异常类名，
#: 类名之后是冒号或行尾。
_MODULE_PATH = re.compile(r"^(?:[a-z_][a-z0-9_]*\.)+(?=[A-Z][A-Za-z0-9_.]*(?::|$))")
#: 堆栈的开头：异常信息之后接它，不算异常信息的下一行。
_TRACEBACK = "Traceback (most recent call last)"
_LINE_BREAK = re.compile(r"\r\n|\r|\n")
#: 去掉首尾的空白，BOM 也算：和 JS 的 `trim()` 一致（Python 的 `strip()` 不去 BOM）。
_TRIM = re.compile(r"^[\s\ufeff]+|[\s\ufeff]+$")


def _trim(text: str) -> str:
    return _TRIM.sub("", text)


def split_error(message: str) -> tuple[str, list[str]]:
    """（失败原因的一行，没有并进这一行的各行原文）；没有错误信息时是 `("", [])`。"""
    lines = _LINE_BREAK.split(message.rstrip())
    at = next((i for i, line in enumerate(lines) if _trim(line)), None)
    if at is None:
        return "", []
    headline = _MODULE_PATH.sub("", _trim(lines[at]))
    used = at + 1
    following = _trim(lines[used]) if used < len(lines) else ""
    if headline.endswith((":", "：")) and following and not following.startswith(_TRACEBACK):
        headline += following if headline.endswith("：") else f" {following}"
        used += 1
    return headline, lines[used:]


def error_headline(message: str) -> str:
    """失败原因的一行。"""
    return split_error(message)[0]


def error_location(error: Mapping[str, Any]) -> str | None:
    """错误里节点失败时出错的位置（`error.location`，「模块.函数 第 N 行」）。

    旧版本的控制面没有这个键，升级之前的任务、不是节点自己出错的失败是 null：都是 None。
    """
    location = error.get("location")
    return location if isinstance(location, str) and location else None


def location_line(location: str) -> str:
    """出错位置写在文本里的样子：位置是节点的代码报的，在不可信内容的标记以内（#425）。"""
    return f"出错位置：{untrusted(location)}"


def error_text(message_lines: list[str], location: str | None, *, indent: str) -> str:
    """整段错误信息和出错位置的文本：位置放在失败原因的各行之后、堆栈之前（没有堆栈时放在末尾），
    `sfly run show` 这样的地方整段错误信息都打出来，位置不能埋在堆栈后面。

    错误信息是节点写的：失败原因的各行、堆栈各自包在不可信内容的标记以内（#425），「出错位置：」是
    命令行自己的文字，在两段之间、标记以外。多行的后面各行和第一行之后的各段前面加 `indent`；
    第一行不加，由调用方接在自己的前缀后面。"""
    at = next(
        (i for i, line in enumerate(message_lines) if _trim(line).startswith(_TRACEBACK)),
        len(message_lines),
    )
    if location is None:
        at = len(message_lines)
    head, tail = message_lines[:at], message_lines[at:]
    # 失败原因和堆栈之间的空行：位置紧接着失败原因，空行留在位置和堆栈之间（标记以外，一行）。
    gap = bool(head) and not _trim(head[-1])
    while head and not _trim(head[-1]):
        head.pop()
    gap = gap or (bool(tail) and not _trim(tail[0]))
    while tail and not _trim(tail[0]):
        tail.pop(0)
    parts: list[str] = []
    if head or location is None:
        parts.append(untrusted("\n".join(head), indent=indent))
    if location is not None:
        parts.append(location_line(location))
    joined = f"\n{indent}".join(parts)
    if tail:
        joined += ("\n\n" if gap else "\n") + indent + untrusted("\n".join(tail), indent=indent)
    return joined
