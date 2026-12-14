"""名字的那张表和位置规则。

和 `packages/schema/src/text-safety.ts` 的 `REJECTED_NAME_CHARACTER`、`nameProblem` 是同一份规则。
节点运行时（`sfly.artifacts`：保存产物时检查名字，#700）和命令行（`sfly.cli.safe_text`：打印服务端的
文字之前处理，#670）共用这一份。不放在 `sfly.cli` 下：导入 `sfly.cli` 会把整个命令行一起拉进来。
字符表和 TS 的那张逐个码位对照（`tests/test_cli_safe_text.py`），位置规则用
`packages/schema/test/name-position-cases.json` 两头对照。
"""

from __future__ import annotations

import re

UNSAFE_RANGES: tuple[tuple[int, int], ...] = (
    (0x00, 0x1F),
    (0x7F, 0x9F),
    (0xAD, 0xAD),
    (0x34F, 0x34F),
    (0x61C, 0x61C),
    (0x115F, 0x1160),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x200B, 0x200B),
    (0x200E, 0x200F),
    (0x2028, 0x202E),
    (0x2060, 0x206F),
    (0x2800, 0x2800),
    (0x3164, 0x3164),
    (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0),
    (0xFFF0, 0xFFFB),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
    (0xD800, 0xDFFF),
)
_UNSAFE = re.compile("[" + "".join(f"\\U{lo:08x}-\\U{hi:08x}" for lo, hi in UNSAFE_RANGES) + "]")

# 零宽连接符、零宽不连字符、变体选择符：不在表里（表情和波斯文、印地文要用），但名字的规则要求
# 它们紧跟在一个看得见的字符后面（`packages/schema/src/text-safety.ts` 的 `nameProblem`），
# 这里照同一条规则：不合位置的写成 `\\uXXXX`。
_EXCEPTION = re.compile("[\u200c\u200d\ufe00-\ufe0f]")
_ZERO_WIDTH_JOINER = "\u200d"


def _is_white_space(char: str) -> bool:
    """Unicode 的 White_Space 属性：`str.isspace()` 另外还认 U+001C–U+001F（在表里，单独处理）。"""
    return char.isspace() and not "\x1c" <= char <= "\x1f"


def _is_exception(char: str) -> bool:
    return _EXCEPTION.fullmatch(char) is not None


def _is_visible_base(char: str) -> bool:
    """看得见的字符：不在表里、不是三个例外、不是空白。

    空白之后的状态和开头一样，例外不能挂在空白上。"""
    return (
        char != ""
        and _UNSAFE.fullmatch(char) is None
        and not _is_exception(char)
        and not _is_white_space(char)
    )


def misplaced_exceptions(text: str) -> list[int]:
    """文字里位置不对的零宽连接符、零宽不连字符、变体选择符的下标（从 0 起）。

    和 `nameProblem` 同一条规则（`packages/schema/test/name-position-cases.json` 两头对照）：
    它们必须紧跟在一个看得见的字符后面；零宽连接符前面也可以是紧跟在看得见的字符后面的那一个
    变体选择符（表情序列）；不能在开头、不能连着出现、不能接在空白后面；变体选择符一个字符后面
    最多一个，它后面只能接零宽连接符。结尾的例外照旧放行。
    """
    found: list[int] = []
    for match in _EXCEPTION.finditer(text):
        index = match.start()
        previous = text[index - 1] if index > 0 else ""
        if _is_visible_base(previous):
            continue
        after_variation = (
            match.group() == _ZERO_WIDTH_JOINER
            and "\ufe00" <= previous <= "\ufe0f"
            and index > 1
            and _is_visible_base(text[index - 2])
        )
        if not after_variation:
            found.append(index)
    return found


# 「第几个字符」怎么数，跟在每一条说出位置的报错后面（和 TS 的 `POSITION_NOTE` 同一句）。
_POSITION_NOTE = "（第几个字符按码位数，从去掉首尾空白之后的第一个算起）"
# 原样检查、不去首尾空白的名字（产物的名称）的说法（和 TS 的 `POSITION_FROM_START` 同一句）。
POSITION_FROM_START = "（第几个字符按码位数，从名称的第一个字符算起）"

# 名字首尾的空白：Unicode 的 White_Space 里不在表里的那些，写明码位（#936 第 3 轮）。
# 和 TS 的 `NAME_EDGE_WHITESPACE` 是同一份（测试从 TS 那边读出来对照）。不用 `str.strip()`：
# 它去掉 U+001C–U+001F、U+0085 这些表里的字符（JS 的 `trim()` 又是另一组），
# 先 strip 再过表就在首尾给它们开了口子。
EDGE_WHITESPACE: frozenset[int] = frozenset(
    (
        0x0020, 0x00A0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
        0x2008, 0x2009, 0x200A, 0x202F, 0x205F, 0x3000,
    )
)  # fmt: skip


def without_edge_whitespace(text: str) -> str:
    """去掉首尾 `EDGE_WHITESPACE` 里的空白（只去这些，表里的字符留着）。"""
    start, end = 0, len(text)
    while start < end and ord(text[start]) in EDGE_WHITESPACE:
        start += 1
    while end > start and ord(text[end - 1]) in EDGE_WHITESPACE:
        end -= 1
    return text[start:end]


def has_edge_whitespace(text: str) -> bool:
    """名字首尾有没有 `EDGE_WHITESPACE` 里的空白（和 TS 的 `hasEdgeWhitespace` 同一个判断，#791）。

    Agent 读 `agent.env` 时会去掉每个值两侧的空白：签发凭据时若不拒，
    Hello 报的名字就和凭据上的对不上。
    """
    return without_edge_whitespace(text) != text


# 名字首尾的引号：Agent 读 `agent.env` 时会把成对的首尾引号剥掉（`agent/src/home.rs` 的
# `parse_env_file`），`'abc'` 报上来是 `abc`，`''` 直接变成空值丢掉（#791）。和 TS 的
# `hasEdgeQuote` 同一个判断。
EDGE_QUOTES: frozenset[str] = frozenset(("'", '"'))


def has_edge_quote(text: str) -> bool:
    """名字首尾有没有引号（和 TS 的 `hasEdgeQuote` 同一个判断，#791）。

    签发凭据时若不拒，Hello 报的名字就和凭据上的对不上；中间的引号（`a'b`）不受影响。
    """
    return bool(text) and (text[0] in EDGE_QUOTES or text[-1] in EDGE_QUOTES)


def is_dot_segment(name: str) -> bool:
    """按名字放进请求路径的名字不能是 `.` 或 `..`（和 TS 的 `isDotSegment` 同一个判断，#791）：
    路径里的这两段会被浏览器和 HTTP 客户端规范化掉，按名字定位不到它。"""
    return name in (".", "..")


def dot_segment_message(what: str) -> str:
    """`is_dot_segment` 的说明，和 TS 的 `dotSegmentMessage` 同一句。"""
    return f"{what}不能是 . 或 ..（放进请求路径会被改写成别的路径）"


def edge_whitespace_message(what: str) -> str:
    """`has_edge_whitespace` 的说明，和 TS 的 `edgeWhitespaceMessage` 同一句。

    测试从 TS 源码读出来对照（`tests/test_name_rule.py`）。"""
    return (
        f"{what}首尾不能有空白（Agent 读 agent.env 时会去掉两侧空白，连接时报的名字和凭据对不上）"
    )


def edge_quote_message(what: str) -> str:
    """`has_edge_quote` 的说明，和 TS 的 `edgeQuoteMessage` 同一句。

    测试从 TS 源码读出来对照（`tests/test_name_rule.py`）。"""
    return (
        f"{what}首尾不能是引号（Agent 读 agent.env 时会剥掉成对的首尾引号，"
        "连接时报的名字和凭据对不上）"
    )


def first_problem(text: str) -> tuple[str, int] | None:
    """名字里第一个不合格的地方，没有时是 None。

    返回 (`"rejected"` 或 `"misplaced"`, 下标从 0 起)，或 (`"no_visible"`, -1)。

    和 TS 的 `nameProblem` 同一个判断：表里的字符和位置不对的零宽连接符、零宽不连字符、变体选择符
    按位置先后取第一个；都没有时整段要有至少一个看得见的字符（空串不算问题）。
    """
    rejected = next((i for i, char in enumerate(text) if _UNSAFE.fullmatch(char)), None)
    misplaced = next(iter(misplaced_exceptions(text)), None)
    if rejected is not None and (misplaced is None or rejected <= misplaced):
        return ("rejected", rejected)
    if misplaced is not None:
        return ("misplaced", misplaced)
    if text and not any(_is_visible_base(char) for char in text):
        return ("no_visible", -1)
    return None


def describe_problem(
    what: str, kind: str, position: int, char: str, note: str = _POSITION_NOTE
) -> str:
    """不合格的字符写成一句话，`position` 从 1 起（和 TS 的 `describeNameProblem` 同样的说法）。

    `note` 说「第几个字符」从哪里数起；原样检查的名字（产物的名称）传 `POSITION_FROM_START`。"""
    where = f"{what}的第 {position} 个字符是 U+{ord(char):04X}："
    if kind == "rejected":
        return f"{where}名字里不能有控制字符、双向文字的控制字符和零宽空格这类看不见的字符{note}"
    return (
        f"{where}零宽连接符、零宽不连字符和变体选择符只能紧跟在一个看得见的字符后面"
        "（不能在名字开头，不能连着出现，不能接在空白后面；变体选择符后面只能接零宽连接符）"
        f"{note}"
    )


def name_problem(what: str, text: str) -> str | None:
    """名字里第一个不合格的地方写成一句话，没有时是 None。

    说法和 TS 的 `describeNameProblem` 一样。

    `what` 是「产物的名称」这样的主语。
    """
    found = first_problem(text)
    if found is None:
        return None
    kind, index = found
    if kind == "no_visible":
        return f"{what}里没有看得见的字符"
    return describe_problem(what, kind, index + 1, text[index])
