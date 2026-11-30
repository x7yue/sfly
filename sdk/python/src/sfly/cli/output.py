"""平台命令的输出约定：默认精简文本，`--json` 输出 JSON；错误写到 stderr；列表有条数上限。

- 结果写到 stdout：文本，或（`--json`）一行精简 JSON，列表类是数组、单个对象是对象；
- 错误写到 stderr：文本是「错误：原因」加可选的「下一步：命令」，`--json` 时是一行
  `{"error": {"code", "message", "next"}}`（没有下一步时 `next` 为 null）；
- 提示（例如列表被截断）：文本时是 stdout 的最后一行，`--json` 时写到 stderr，stdout 保持纯 JSON。

命令行写到终端的东西都经这里的写出函数（`write`、`write_json`、`write_bytes`）：文本的最后一步换上不可信内容的
标记（`seal`，#425），JSON 去掉标记的记号。别的模块不直接 `print`、不直接写 stdout/stderr
（`tests/test_cli_output_exits.py` 扫描源码）。
"""

from __future__ import annotations

import argparse
import re
import sys
import unicodedata
from collections.abc import Sequence
from typing import IO, Any, TypeVar

from sfly.cli.errors import CliError
from sfly.cli.safe_text import dump_json_safe, printable, seal, shown_width_text, strip_markers

T = TypeVar("T")

# 列表类命令默认最多输出的条数（`--limit` 可调）。
DEFAULT_LIMIT = 50


class Output:
    def __init__(
        self, *, json_mode: bool, stdout: IO[str] | None = None, stderr: IO[str] | None = None
    ) -> None:
        self.json_mode = json_mode
        self._stdout = stdout
        self._stderr = stderr

    @property
    def stdout(self) -> IO[str]:
        return self._stdout or sys.stdout

    @property
    def stderr(self) -> IO[str]:
        return self._stderr or sys.stderr

    def emit(self, value: Any, text: str, *, note: str | None = None) -> None:
        """输出结果：`--json` 时是 `value` 的 JSON，否则是 `text`。`note` 是一行提示：
        文本时接在最后，`--json` 时写到 stderr。"""
        if self.json_mode:
            write_json(value, self.stdout)
            if note:
                write(printable(note), self.stderr)
            return
        # 服务端的文字（名称、昵称、日志、错误信息……）打到终端之前先过一遍（safe_text.py，#670）。
        write(printable(text if note is None else f"{text}\n{note}"), self.stdout)

    def error(self, error: CliError) -> None:
        """输出错误（写到 stderr）。"""
        if self.json_mode:
            body = {"code": error.code, "message": error.message, "next": error.next}
            hints = getattr(error, "hints", None)
            if hints is not None:
                body["details"] = hints
            write_json({"error": body}, self.stderr)
            return
        write(printable(f"错误：{error.message}"), self.stderr)
        if error.next:
            write(printable(f"下一步：{error.next}"), self.stderr)


def write(
    text: object, file: IO[str] | None = None, *, end: str = "\n", flush: bool = False
) -> None:
    """命令行写一段文字（默认写到 stdout；不是字符串的像 `print` 一样取 `str`）的唯一出口：
    最后一步换上不可信内容的标记（`seal`，#425）。文字过不过 `printable` 由调用方决定
    （本地生成的文字不用过）。"""
    target = file or sys.stdout
    target.write(seal(str(text)) + end)
    if flush:
        target.flush()


def write_json(value: Any, file: IO[str] | None = None) -> None:
    """一行精简 JSON（`dump_json`）。JSON 的字段本身就是边界：
    去掉 `untrusted()` 的记号，不加标记。"""
    (file or sys.stdout).write(strip_markers(dump_json(value)) + "\n")


def write_bytes(chunk: bytes, file: IO[str], *, flush: bool = False) -> None:
    """`sfly api` 不是写到终端时，把控制面的响应体原样（字节）写出（没有 buffer 时按 UTF-8 解码）：
    不是命令行拼的文字，没有 `untrusted()` 的记号，也不加标记。"""
    buffer = getattr(file, "buffer", None)
    if buffer is not None:
        buffer.write(chunk)
        if flush:
            buffer.flush()
    else:
        file.write(chunk.decode("utf-8", "replace"))
        if flush:
            file.flush()


def dump_json(value: Any) -> str:
    """精简 JSON：一行，不转义中文；不该到终端的字符（C1 控制字符、双向控制字符、看不见的字符、
    孤立的代理码元）写成 JSON 的转义，解析回来不变（#670，见 safe_text.py）。"""
    return dump_json_safe(value)


_VIA_LABELS = {"claude-code": "Claude Code", "codex": "Codex"}
# 「经 …」的名称合格的写法（和 `packages/schema/src/text-safety.ts` 的 `VIA_NAME_PATTERN` 一样）：
# 控制面写入时只收这样的名称，库里升级之前存下的旧值不合格的显示成「未知」。
_VIA_NAME = re.compile(r"[A-Za-z0-9._+-]{1,64}")


def via_label(name: str | None) -> str | None:
    """「经哪个 AI 编程助手」的显示名：`claude-code` → Claude Code，`codex` → Codex，
    不合格的名称（含请求头里有 agent/ 但名称不合格时控制面存下的占位值 `?`，和库里升级之前存下的
    旧值）→ 未知，其他合格的原样；没有（None）时为 None。界面上的显示和这里一致。"""
    if name is None:
        return None
    if _VIA_NAME.fullmatch(name) is None:
        return "未知"
    return _VIA_LABELS.get(name, name)


def actor_label(name: str, via: str | None) -> str:
    """`昵称`，经 AI 编程助手时是 `昵称 经 Claude Code`。"""
    return f"{name} 经 {via_label(via)}" if via else name


def session_label(ref: dict[str, Any]) -> str:
    """控制面给的会话（`{id, title}`）：`「<标题>」（<ID>）`。标题是会话的第一句话，别人写的文字，
    和别的服务端文字一样在输出时过一遍（`Output.emit`）；带上 ID，好拿去接着用。"""
    return f"「{ref['title']}」（{ref['id']}）"


def positive_int(text: str) -> int:
    """argparse 的 `type=`：正整数。"""
    try:
        value = int(text)
    except ValueError:
        raise argparse.ArgumentTypeError(f"需要正整数，收到 {text!r}") from None
    if value < 1:
        raise argparse.ArgumentTypeError(f"需要正整数，收到 {text!r}")
    return value


def add_limit_option(parser: argparse.ArgumentParser, default: int = DEFAULT_LIMIT) -> None:
    """列表类命令的 `--limit`。"""
    parser.add_argument(
        "--limit",
        type=positive_int,
        default=default,
        help=f"最多输出多少条（默认 {default}）",
    )


def apply_limit(items: Sequence[T], limit: int) -> tuple[list[T], int]:
    """取前 `limit` 条，返回（要输出的条目，没有输出的条数）。"""
    return list(items[:limit]), max(len(items) - limit, 0)


def more_note(
    hidden: int, total: int, noun: str, *, max_limit: int | None = None, narrow: str = ""
) -> str | None:
    """被截断时的提示：还有多少条、怎么看更多；没有被截断时为 None。
    接口一次最多返回 `max_limit` 条、而总数超过它时，`--limit` 再大也看不全，
    提示 `narrow`（缩小范围的办法）。"""
    if hidden <= 0:
        return None
    base = f"还有 {hidden} {noun}没有显示（共 {total} {noun}）"
    if max_limit is not None and total > max_limit:
        return f"{base}，--limit 最大 {max_limit}，更早的{narrow}"
    return f"{base}，加 --limit {total} 查看全部"


# 候选列表（节点、任务……）最多列出多少个。
_MAX_CANDIDATES = 30


def candidate_list(items: Sequence[str]) -> str:
    """错误信息里的候选列表：每个缩进两格，去重，超过 30 个时写还有多少个；没有时写（没有）。"""
    unique = list(dict.fromkeys(items))
    if not unique:
        return "  （没有）"
    shown = "\n".join(f"  {item}" for item in unique[:_MAX_CANDIDATES])
    more = len(unique) - _MAX_CANDIDATES
    return shown + (f"\n  ……还有 {more} 个" if more > 0 else "")


def format_table(headers: Sequence[str], rows: Sequence[Sequence[str]]) -> str:
    """对齐的文本表格：列之间两个空格，按显示宽度对齐（中文占两格），行尾不留空白。"""
    table = [list(headers), *map(list, rows)]
    widths = [max(display_width(row[i]) for row in table) for i in range(len(headers))]
    lines = []
    for row in table:
        cells = [
            cell + " " * (width - display_width(cell))
            for cell, width in zip(row, widths, strict=True)
        ]
        lines.append("  ".join(cells).rstrip())
    return "\n".join(lines)


def display_width(text: str) -> int:
    """终端里的显示宽度：中文等全角字符占两格。按写出之后的样子算
    （`untrusted()` 的记号是一格的标记，数据里的 `⟦⟧` 写成六格的转义）。"""
    return sum(
        2 if unicodedata.east_asian_width(char) in "WF" else 1 for char in shown_width_text(text)
    )
