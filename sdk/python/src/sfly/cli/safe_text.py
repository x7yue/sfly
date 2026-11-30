"""命令行打印服务端的文字之前先过一遍（#670）：控制字符、终端的转义序列、看不见的字符不到终端上。

服务端的文字里有客户端自己报的、没有人看过的：「经 ……」的名称、昵称、Agent 报的名称和
版本，节点写进日志的内容，库里升级之前存下的旧值。它们原样打到终端上，一个转义序列就能
改写屏幕上已经显示的内容、改窗口标题、藏起一段话；读命令行输出的 AI 助手读到的是同一段
文字，看不见的字符能往它的上下文里塞话。所以这里统一处理：

- **只整段去掉两种序列：CSI（颜色、光标移动、清屏……，`ESC [` 或 U+009B 开头）和两个字节的
  ESC 序列。** 它们的参数只能是数字和标点，吃不了任意文字：一个没写完的 CSI 最多带走紧跟着的一小段
  数字和标点再加一个字符，而且只在同一行里（`[0-?]*[ -/]*[@-~]?` 不含换行）。
- **串序列（OSC、DCS、SOS、PM、APC，7 位 `ESC ]` 等和 8 位 U+009D 等的写法）不整段去掉。** 它们的
  正文可以是任意文字：整段去掉就等于给了写的人一把删别人文字的工具（在 JSON 里记录之间没有换行，
  一个节点写一个开头、另一个节点写一个结尾，夹在中间的别人的记录就没了）。开头和结尾像别的不该到
  终端的字符一样写成看得见的 `\\uXXXX`，正文留着：终端收不到能用的序列，没有东西被藏掉；日志里合法的
  超链接、改标题会显示成带转义的原文，难看但没有东西被藏掉；
- 剩下的控制字符、双向文字的控制字符、零宽空格这类看不见的字符、孤立的代理码元，写成
  看得见的 `\\uXXXX`（不悄悄吞掉，读的人看得出这里原来有东西）；换行和制表符保留
  （多行的文字要用）；
- 正文是 JSON 的（`sfly api` 在终端上显示的响应和事件流里 `data:` 的内容）走 `dump_json_safe`：
  只转义、不删任何东西，解析回来和原文相等（见 `json_text_safe`）。

字符表和 `packages/schema/src/text-safety.ts` 的 `REJECTED_NAME_CHARACTER` 是同一张（名字
写入时拒绝的就是这些），测试从那个文件里读出来逐个码位对照，不会各改各的。零宽连接符、
零宽不连字符和变体选择符不在表里：表情和波斯文、印地文要用。
"""

from __future__ import annotations

import json
import re

from sfly.name_rule import (
    _EXCEPTION,
    _UNSAFE,
    UNSAFE_RANGES,
    misplaced_exceptions,
)

# 表和位置规则在 `sfly.name_rule`（节点运行时也用），这里照旧能导入。
__all__ = [
    "UNTRUSTED_CLOSE",
    "UNTRUSTED_OPEN",
    "UNSAFE_RANGES",
    "dump_json_safe",
    "json_text_safe",
    "misplaced_exceptions",
    "plain",
    "plain_json",
    "printable",
    "untrusted",
    "untrusted_json",
]

# 和 text-safety.ts 同一张表的码位范围：C0、DEL、C1，行分隔符和段分隔符，默认可忽略的码位
# （去掉零宽连接符、零宽不连字符、变体选择符），盲文空白，行间注释的锚点和埃及象形文字的格式控制，
# 孤立的代理码元。

# 多行的文字（日志、摘要）要保留的两个控制字符。
_KEEP = frozenset("\t\n")


# 整段去掉的转义序列，7 位（ESC 开头）和 8 位（U+009B）的写法都认，只有两种（#691 复审）：
# 串序列（OSC、DCS、SOS、PM、APC）的正文可以是任意文字，整段去掉能删别人的记录，不在这里，
# 留给第二遍写成 `\\uXXXX`。下面两种的参数只能是数字和标点：一个没写完的 CSI 最多带走后面紧跟的
# 一小段（`0-?` 的数字和标点、` -/` 的中间字节）再加一个字符，不含换行，所以只在同一行里；
# 两个字节的 ESC 序列只带走一个字符。
_ESCAPE_SEQUENCE = re.compile(
    "|".join(
        [
            # CSI（光标移动、清屏、颜色……）：参数和中间字节有界，结尾字节可以缺。
            r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?",
            # 其它 ESC 序列（两个字节，或带中间字节）；
            # 串序列的开头（] P X ^ _）和 CSI 的开头（[）不在这里。
            r"\x1b[ -/]*[0-OQ-WYZ\\`a-~]",
        ]
    )
)


def _hex_escape(char: str) -> str:
    code = ord(char)
    return f"\\u{code:04x}" if code <= 0xFFFF else f"\\U{code:08x}"


def _escape_misplaced(text: str) -> str:
    if _EXCEPTION.search(text) is None:
        return text
    bad = misplaced_exceptions(text)
    if not bad:
        return text
    pieces: list[str] = []
    last = 0
    for index in bad:
        pieces.append(text[last:index])
        pieces.append(_hex_escape(text[index]))
        last = index + 1
    pieces.append(text[last:])
    return "".join(pieces)


def _escaped(match: re.Match[str]) -> str:
    char = match.group()
    return char if char in _KEEP else _hex_escape(char)


def printable(text: str) -> str:
    """服务端的文字打到终端之前：整段去掉的只有 CSI 和两个字节的 ESC 序列（颜色、光标移动、清屏），
    其余不该到终端的字符（含串序列的开头和结尾、位置不对的零宽连接符这类）写成 `\\uXXXX`，
    文字都留着。"""
    return _UNSAFE.sub(_escaped, _escape_misplaced(_ESCAPE_SEQUENCE.sub("", text)))


# ---------------------------------------------------------------- 不可信内容的边界（#425）

#: 不可信内容的开始、结束标记：`⟦` U+27E6、`⟧` U+27E7（数学用的白方括号）。日志和说明文字里
#: 几乎不会出现，终端里各占一格（表格按显示宽度对齐不受影响）。
UNTRUSTED_OPEN = "\u27e6"
UNTRUSTED_CLOSE = "\u27e7"
_MARKER = re.compile("[\u27e6\u27e7]")


def _escape_markers(text: str) -> str:
    return _MARKER.sub(lambda m: _hex_escape(m.group()), text)


def plain(text: str) -> str:
    """来自数据、但在文本输出里不加标记的文字（名称、ID、普通参数的值……）的写法（#425）：
    在**自己的边界上**过 `printable`，再把 `⟦`、`⟧` 写成 `\\u27e6`、`\\u27e7`。名称可以不包，
    但不能和 CLI 生成的标记同形：一个叫 `a⟧` 的场景名原样拼进标题，读的人（和 AI 助手）
    分不出哪个 `⟧` 是真的结束。

    只能用在一个字段上，不能用在拼好的整段输出上：整段里真的标记和数据里的分不开。"""
    return _escape_markers(printable(text))


def plain_json(value: object) -> str:
    """来自数据、不加标记的 JSON 值（入口参数、预设参数的值）：精简 JSON（`dump_json_safe`），
    字符串里的 `⟦`、`⟧` 写成 JSON 的转义 `\\u27e6`、`\\u27e7`（解析回来不变）。这两个字符在 JSON
    的语法里不出现，只能在字符串里。"""
    return _escape_markers(dump_json_safe(value))


def untrusted(text: str, *, indent: str = "") -> str:
    """来自运行和场景、平台不能担保内容的文字（日志、节点输出、错误信息、动作的字段、说明和备注……）
    在文本输出里的唯一写法（#425）：`⟦内容⟧`。所有命令都经这个函数输出这类文字，标记只在这里生成。

    - 内容先在**自己的边界上**过 `printable`（转义序列、看不见的字符写成 `\\uXXXX`；位置不对的
      零宽连接符从内容自己的开头算，不受前面拼着的 `⟦` 影响）；
    - 再把内容里的 `⟦`、`⟧` 写成 `\\u27e6`、`\\u27e7`（`plain`）：内容里出现结束标记的字面量，
      也不会让后面的内容落到标记之外，标记以内再出现的 `⟧` 一定是真的结束；
    - 内容有多行时，后面的行前面加上 `indent`（和周围的缩进对齐），行尾的空白去掉；标记包住整段，
      结束标记接在最后一行的末尾。

    `--json` 不经这里：JSON 的字段本身就是边界（`docs/guide/platform-cli.md`「输出约定」）。"""
    body = plain(text)
    if "\n" in body:
        first, *rest = body.split("\n")
        body = "\n".join([first.rstrip(), *(f"{indent}{line}".rstrip() for line in rest)])
    return f"{UNTRUSTED_OPEN}{body}{UNTRUSTED_CLOSE}"


def _indented_json(value: object, level: int) -> str:
    pad = "  " * (level + 1)
    if isinstance(value, str):
        return _json_string(value)
    if isinstance(value, dict):
        if not value:
            return "{}"
        items = [
            f"{pad}{_json_string(_json_key(k))}: {_indented_json(v, level + 1)}"
            for k, v in value.items()
        ]
        return "{\n" + ",\n".join(items) + "\n" + "  " * level + "}"
    if isinstance(value, (list, tuple)):
        if not value:
            return "[]"
        items = [f"{pad}{_indented_json(v, level + 1)}" for v in value]
        return "[\n" + ",\n".join(items) + "\n" + "  " * level + "]"
    return json.dumps(value)


def untrusted_json(value: object) -> str:
    """一个别人写的 JSON 值（节点输出）写成缩进两格的 JSON 文本，给 `untrusted` 整块包住（#425）：
    排版和 `json.dumps(indent=2, ensure_ascii=False)` 一样，但**每个字符串（键和值）在它自己的
    边界上**处理：表里的字符和位置不对的零宽连接符写成 JSON 的转义（`_json_string`）。先整段
    `json.dumps` 再处理的话，字符串开头的零宽连接符前面已经是引号，位置规则就判断不到了。"""
    return _indented_json(value, 0)


def _json_escaped(match: re.Match[str]) -> str:
    return _json_escape_char(match.group())


def _json_escape_char(char: str) -> str:
    code = ord(char)
    if code <= 0xFFFF:
        return f"\\u{code:04x}"
    code -= 0x10000
    return f"\\u{0xD800 + (code >> 10):04x}\\u{0xDC00 + (code & 0x3FF):04x}"


def json_safe(dumped: str) -> str:
    """一段 JSON 文本里，字符串中不该到终端的字符写成 JSON 的转义（`\\uXXXX`，补充平面的写成
    代理对）：解析回来和原来一模一样。JSON 本身只转义 U+0000–U+001F，其余的（U+0080–U+009F、
    双向控制字符……）不处理的话照样原样打到终端上。位置不对的零宽连接符这类在字符串里才分得出
    位置，由 `dump_json_safe` 处理。"""
    return _UNSAFE.sub(_json_escaped, dumped)


_JSON_SHORT_ESCAPES = {
    '"': '\\"',
    "\\": "\\\\",
    "\n": "\\n",
    "\r": "\\r",
    "\t": "\\t",
    "\b": "\\b",
    "\f": "\\f",
}


def _json_string(text: str) -> str:
    """一个字符串写成 JSON：和 `json.dumps(ensure_ascii=False)` 一样，另外表里的字符和位置不对的
    零宽连接符这类写成转义。"""
    misplaced = set(misplaced_exceptions(text))
    pieces = ['"']
    for index, char in enumerate(text):
        if char in _JSON_SHORT_ESCAPES:
            pieces.append(_JSON_SHORT_ESCAPES[char])
        elif index in misplaced or _UNSAFE.fullmatch(char) is not None:
            pieces.append(_json_escape_char(char))
        else:
            pieces.append(char)
    pieces.append('"')
    return "".join(pieces)


def _json_key(key: object) -> str:
    if isinstance(key, str):
        return key
    if key is True:
        return "true"
    if key is False:
        return "false"
    if key is None:
        return "null"
    if isinstance(key, (int, float)):
        return json.dumps(key)
    raise TypeError(f"keys must be str, int, float, bool or None, not {type(key).__name__}")


class _Raw:
    """已经写好的一段 JSON 文本（括号、逗号、键）。"""

    __slots__ = ("text",)

    def __init__(self, text: str) -> None:
        self.text = text


class _Leave:
    """一个容器写完了：从「正在写的容器」里去掉它（查循环引用用）。"""

    __slots__ = ("container",)

    def __init__(self, container: int) -> None:
        self.container = container


def _json_text(value: object) -> str:
    """把一个值写成精简 JSON，字符串走 `_json_string`。不递归（嵌套多深都行，标准库那条路也是）：
    用一个栈，先进后出，所以按相反的顺序压。"""
    pieces: list[str] = []
    stack: list[object] = [value]
    open_containers: set[int] = set()
    while stack:
        item = stack.pop()
        if isinstance(item, _Raw):
            pieces.append(item.text)
        elif isinstance(item, _Leave):
            open_containers.discard(item.container)
        elif isinstance(item, str):
            pieces.append(_json_string(item))
        elif isinstance(item, (dict, list, tuple)):
            if id(item) in open_containers:
                raise ValueError("Circular reference detected")
            open_containers.add(id(item))
            entries: list[tuple[_Raw | None, object]]
            if isinstance(item, dict):
                opening, closing = "{", "}"
                entries = [(_Raw(f"{_json_string(_json_key(k))}:"), v) for k, v in item.items()]
            else:
                opening, closing = "[", "]"
                entries = [(None, v) for v in item]
            pieces.append(opening)
            stack.append(_Raw(closing))
            stack.append(_Leave(id(item)))
            for index in range(len(entries) - 1, -1, -1):
                key, entry = entries[index]
                stack.append(entry)
                if key is not None:
                    stack.append(key)
                if index > 0:
                    stack.append(_Raw(","))
        else:
            pieces.append(json.dumps(item))
    return "".join(pieces)


def dump_json_safe(value: object) -> str:
    """精简 JSON：一行，不转义中文；表里的字符和位置不对的零宽连接符这类写成 JSON 的转义，
    解析回来和原来一模一样。

    先用标准库写；没有零宽连接符这类（绝大多数输出）时只过一遍 `json_safe`，快；有的时候
    才自己写（不递归），因为它们该不该转义要看在字符串里的位置，在已经写好的 JSON 文本里分不出
    哪个引号是字符串的开头。"""
    dumped = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if _EXCEPTION.search(dumped) is None:
        return json_safe(dumped)
    return _json_text(value)


def json_text_safe(text: str) -> str | None:
    """正文是一段 JSON 文本时，写成安全的 JSON：表里的字符和位置不对的零宽连接符这类写成
    JSON 的转义，**不删任何东西**（不去掉任何转义序列，包括颜色），输出解析回来和原文相等。
    `sfly api` 在终端上显示控制面的响应和事件流里的 `data:` 用它：这些 JSON 是一行，记录之间没有
    换行，任何「整段去掉」都能删掉夹在中间的别人的记录。不是合法的 JSON（解析不了，或者嵌套
    太深）时返回 None，调用方按普通文字处理（`printable`）。"""
    try:
        value = json.loads(text)
    except (ValueError, RecursionError):
        return None
    return dump_json_safe(value)
