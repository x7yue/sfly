"""章节引用（第 2 类检查）：`docs/SEMANTICS.md §3.4` 指向的标题要存在。

写法只有一种：文档的仓库路径、空格、`§`、章节号；一组沿用前面的文档（`§1.2、§2.4`），
每个号都要写 `§`。三份文档自己里面，裸的 `§4.1` 指本文档。`第 4.1 节` 这类写法统一成 `§`。
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from doc_finding import Finding

if TYPE_CHECKING:
    from check_doc_references import Repo

# 章节号标题检查的三份文档（标题写成 `## 4. …`、`### 4.1 …`）。
NUMBERED_DOCS = ("docs/SEMANTICS.md", "docs/ARCHITECTURE.md", "docs/DESIGN-SYSTEM.md")
DOC_NAMES = "SEMANTICS|ARCHITECTURE|DESIGN-SYSTEM"
SECTION_NUMBER = r"\d+(?:\.\d+)*"
SECTION_SIGN = re.compile(rf"§ ?({SECTION_NUMBER})")
# 一组引用里没写 § 的号：`§4.1、4.2` 的后一个。
PLAIN_NUMBER = re.compile(rf"{SECTION_NUMBER}(?![.\d])")
CANONICAL_BEFORE = re.compile(rf"(docs/(?:{DOC_NAMES})\.md) $")
LOOSE_BEFORE = re.compile(rf"((?:docs/)?(?P<stem>{DOC_NAMES})(?:\.md)?`?\s*(?:的\s*)?)$")
# 两个 § 之间的空档：「、」「，」「,」，前面可以带「标题」或「第 N 条」。
LIST_SEPARATOR = re.compile(r"(?:「[^」]*」|\s?第\s?\d+(?:\.\d+)?\s?条)?[、，,]\s?")
# 别的规范的章节（RFC 9110 §15.5.20、ADR 0024 §2）不是这三份文档的。
EXTERNAL_BEFORE = re.compile(r"(?:\b(?:RFC|ADR)\s?-?\d+|docs/adr/[\w./-]+\.md)`?\s*(?:的\s*)?$")
# `第 4.1 节`、`第 3.3、3.4 节`、`见 7.4 节`；「4.2 节点包格式」里的「节点」不算。
SECTION_WORD = re.compile(
    rf"第\s?{SECTION_NUMBER}(?:[、,]\s?{SECTION_NUMBER})*\s?节(?!点)"
    rf"|(?<![\w.])\d+\.\d+\s?节(?!点)"
)
SECTION_WORD_AFTER_DOC = re.compile(
    rf"(?:docs/)?(?P<stem>{DOC_NAMES})(?:\.md)?`?\s?(?:的\s?)?(?P<word>{SECTION_WORD.pattern})"
)
AGREED_FORM = "文档的仓库路径、空格、§、章节号"


def version_key(number: str) -> tuple[int, ...]:
    return tuple(int(part) for part in number.split("."))


def section_hints(repo: Repo, doc: str, num: str) -> list[str]:
    """不存在的章节号：列出现有的小节。不给「第几条」的改法：那种写法检查不核对。"""
    numbers = repo.section_numbers(doc)
    parts = num.split(".")
    for size in range(len(parts) - 1, 0, -1):  # 有标题的最长前缀
        prefix = ".".join(parts[:size])
        if prefix not in numbers:
            continue
        children = [n for n in numbers if n.startswith(prefix + ".") and n.count(".") == size]
        if children:
            return [f"§{prefix} 下的小节是 {'、'.join(sorted(children, key=version_key))}。"]
        return [f"§{prefix} 没有再分的小节。"]
    chapters = sorted((n for n in numbers if "." not in n), key=int)
    if not chapters:
        return [f"{doc} 里没有带章节号的标题。"]
    return [f"{doc} 有 §{chapters[0]} 到 §{chapters[-1]} 章。"]


def unqualified_hints(repo: Repo, num: str) -> list[str]:
    """没写文档的引用：不替人猜是哪份，列出三份里哪几份有这个章节号。"""
    having = [doc for doc in NUMBERED_DOCS if num in repo.section_numbers(doc)]
    if not having:
        return [
            f"三份文档（{'、'.join(NUMBERED_DOCS)}）里都没有章节号 {num}，先确认引用的是哪份文档。"
        ]
    if len(having) == 1:
        return [f"三份文档里只有 {having[0]} 有 §{num}：引用的是它时，写成 `{having[0]} §{num}`。"]
    return [
        f"三份文档里 {'、'.join(having)} 都有 §{num}：写成 `<引用的那份文档的仓库路径> §{num}`"
        f"（{AGREED_FORM}）。"
    ]


def read_chain(text: str, start: int) -> tuple[list[str], list[tuple[int, str]], int]:
    """从一处 `§4.1` 往后读一组：[号]、[(没写 § 的号结束位置, 号)]、整组结束位置。"""
    first = SECTION_SIGN.match(text, start)
    if first is None:  # 调用方只在 SECTION_SIGN.search 找到的位置上调它
        return [], [], start
    nums = [first.group(1)]
    bare: list[tuple[int, str]] = []
    end = first.end()
    while sep := LIST_SEPARATOR.match(text, end):
        if sign := SECTION_SIGN.match(text, sep.end()):
            nums.append(sign.group(1))
            end = sign.end()
        elif plain := PLAIN_NUMBER.match(text, sep.end()):
            bare.append((plain.end(), plain.group(0)))
            nums.append(plain.group(0))
            end = plain.end()
        else:
            break
    return nums, bare, end


def check_sections_in_line(repo: Repo, path: str, number: int, text: str) -> list[Finding]:
    findings: list[Finding] = []
    local_doc = path if path in NUMBERED_DOCS else None
    pos = 0
    while m := SECTION_SIGN.search(text, pos):
        nums, bare, end = read_chain(text, m.start())
        pos = end
        before = text[: m.start()]
        if EXTERNAL_BEFORE.search(before):
            continue
        doc: str | None
        if canonical := CANONICAL_BEFORE.search(before):
            doc = canonical.group(1)
        elif loose := LOOSE_BEFORE.search(before):
            doc = f"docs/{loose.group('stem')}.md"
            written = text[m.start() - len(loose.group(1)) : end]
            findings.append(
                Finding(
                    path,
                    number,
                    written,
                    f"章节引用 {written} 的写法不统一。",
                    [f"写成 `{doc} {signs(nums)}`（{AGREED_FORM}）。"],
                )
            )
        elif local_doc:
            doc = local_doc
        else:
            doc = None
            findings.append(
                Finding(
                    path,
                    number,
                    f"§{nums[0]}",
                    f"章节引用 §{nums[0]} 没有写明是哪份文档，检查不了。",
                    unqualified_hints(repo, nums[0]),
                )
            )
        if doc:
            for num in nums:
                if num not in repo.section_numbers(doc):
                    ref = f"{doc} §{num}"
                    message = f"{ref} 指向的章节不存在：{doc} 里没有标题 {num}。"
                    findings.append(
                        Finding(path, number, ref, message, section_hints(repo, doc, num))
                    )
        for stop, num in bare:
            written = text[m.start() : stop]
            where = f"{doc} {signs(nums)}" if doc else signs(nums)
            findings.append(
                Finding(
                    path,
                    number,
                    written,
                    f"{written} 里 {num} 前面也要写 §。",
                    [f"写成 `{where}`（{AGREED_FORM}）。"],
                )
            )
    findings.extend(check_section_words(path, number, text, local_doc))
    return findings


def signs(nums: list[str]) -> str:
    return "、".join(f"§{n}" for n in nums)


def check_section_words(path: str, number: int, text: str, local_doc: str | None) -> list[Finding]:
    """`第 4.1 节`、`7.4 节` 这类写法：三份文档自己里面和写了文档路径的地方都统一成 §。"""
    findings: list[Finding] = []
    covered: list[tuple[int, int]] = []
    for m in SECTION_WORD_AFTER_DOC.finditer(text):
        doc = f"docs/{m.group('stem')}.md"
        written = m.group(0)
        fixed = f"{doc} {to_section_sign(m.group('word'))}"
        message = f"章节引用 {written} 的写法不统一。"
        findings.append(
            Finding(path, number, written, message, [f"写成 `{fixed}`（{AGREED_FORM}）。"])
        )
        covered.append(m.span())
    if local_doc:
        for m in SECTION_WORD.finditer(text):
            if any(start <= m.start() < end for start, end in covered):
                continue
            fixed = to_section_sign(m.group(0))
            message = f"文档里的章节引用 {m.group(0)} 的写法不统一。"
            hint = f"写成 `{fixed}`（本文档里的章节引用用 §，不写「第 N 节」）。"
            findings.append(Finding(path, number, m.group(0), message, [hint]))
    return findings


def to_section_sign(word: str) -> str:
    numbers = re.findall(SECTION_NUMBER, word)
    return "、".join(f"§{n}" for n in numbers)
