#!/usr/bin/env python3
"""文档里的引用有没有失效（`pnpm lint:docs` 的一部分，规则见 CODING_STANDARDS.md「文档」
和 AGENTS.md「Agent skills」）。拦八类：

1. Markdown 里反引号写的仓库路径不存在。只有以仓库顶层目录名或根目录文件名开头的才算仓库路径
   （`apps/web/src/lib/api.ts`、`README.md`）；`task.json`、`out/…`、`~/.sfly/…` 这类运行时才有的
   不查，带 `*`、`<…>`、`{a,b}`、`…`、`X.Y.Z` 的占位写法不查，被 .gitignore 忽略的（构建产物）不查，
   代码块里的不查。可以带 `:行号` 或 `#符号`。
2. 章节引用（`docs/SEMANTICS.md §3.4`）指向的标题不存在。写法只有一种：文档的仓库路径、空格、
   `§`、章节号；一组沿用前面的文档（`docs/SEMANTICS.md §1.2、§2.4`）；章节里的某一条写在后面
   （`§4 第 6 条`）。SEMANTICS、ARCHITECTURE、DESIGN-SYSTEM 三份文档自己里面，裸的 `§4.1` 指本文档。
   源码注释里的也查。
3. Markdown 相对链接指向的文件或标题（锚点）不存在。
4. 仓库自带的 skill（AGENTS.md）：真实文件在 `.agents/skills/<名称>/`（要有 SKILL.md），
   `.claude/skills/<名称>` 是指向它的软链接（`../../.agents/skills/<名称>`），两边一一对应：缺软链、
   软链指错、断链（skill 删掉或改过名）、`.claude/skills` 里放了真实目录或普通文件，都报；报错里
   以 `$ ` 开头的行是修复命令，可以照着执行。AGENTS.md「Agent skills」的列表和目录也一一对应：
   有目录却没有列出来的、列了却没有目录的、同一个列了两遍的都报。列表项是短横线（或 `*`）加
   反引号里的名字，后面跟 `:`、`：` 或 `—` 的说明；缩进、名字里的 `_`、`.`、非 ASCII 都认。
   skill 的问题不能放行。
5. Markdown 正文和代码块里的 `pnpm <名字>` 不是 pnpm 的命令，也不是根目录、文件所在包或 `--filter`
   写的包的 script；`sfly <命令> <子命令>` 不在命令行的子命令表里（`sdk/python/src` 的
   `sfly.cli.build_parser()`）。规则在 scripts/doc_commands.py。放行时引用原文写报错里的命令原文。
6. README、docs/ARCHITECTURE.md、docs/guide/、apps/*/README.md、evals/**/README.md 里手写的
   「方法 + 路径」（`POST /runs/:id/cancel`）不在控制面的契约里（规则在
   scripts/doc_routes.py）。放行时引用原文写报错里的「方法 路径」。
7. 代码和文档里 `biome-ignore lint/plugin/<名称>` 指的规则要有 `biome-plugins/<名称>.grit`。
   规则按文件名认：改名之后这些注释什么都不拦，也不会报错。不能放行。
8. 文档里的环境变量名（`SFLY_*`）要在仓库里 Markdown 之外的文件里出现过；只比名字存在，
   不查默认值和单位。占位写法（`SFLY_*`、`SFLY_<名称>`）不算名字；规则和口径见
   scripts/doc_env.py，放行时引用原文写名字。

不查：`docs/adr`、`docs/research`（旧名照旧保留）、`docs/perf/<版本>/`（历史报告）、生成的代码、
测试夹具；符号链接的 .md 只查链接指向的那份。没有可用的 git 时说明跳过了检查，退出码 0
（和 ADR 检查一样降级）。

确实要写一个不存在的引用时，在 `scripts/doc-references.allow` 加一行 `文件 | 引用原文 | 原因`
（原因必填；引用不再需要放行时，这一行也会报错，要删掉）。放行名单只管文档引用（第 1–6、8 类）：
skill 和 biome 规则名的问题必须改掉，写进放行名单也不认。每处失效的引用报：文件和行、引用原文、
能猜出来的正确写法。失败时退出码 1。

已知的盲点（查不出，不会报错）：章节号存在但指错了节；顶层目录整个改名后旧名开头的路径（顶层名取自
现在的仓库）；顶层名大小写写错的路径；`./` 开头的路径；`§4.1、4.2` 里没有 `§` 的后一个号。
已知的误报（会报错，要放行或改写）：碰巧以顶层目录名开头的运行时路径（写进放行名单）；三份文档里
指别的文档的「第 N 节」也会被要求改成 `§N`；没有围栏的缩进代码块（缩进 4 格以上、前面是空行）里的
链接和反引号路径会被当正文检查（改成带围栏的代码块，或写进放行名单）。
已知的问题：`git rev-parse` 因别的原因失败（例如 safe.directory 拒绝）时，也说成「不是 git 工作区」
并跳过检查。
"""

from __future__ import annotations

import argparse
import difflib
import os
import posixpath
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from urllib.parse import unquote

sys.path.insert(0, str(Path(__file__).resolve().parent))
import doc_commands
import doc_env
import doc_routes

ROOT = Path(__file__).resolve().parent.parent
ALLOW_FILE = "scripts/doc-references.allow"
CLI_SOURCE = "sdk/python/src"  # 命令行的源码（第 5 类从它取 sfly 的子命令表）。
CHECKER_FILES = (
    "scripts/check_doc_references.py",  # 检查器和它的测试里故意写着不存在的名字。
    "scripts/doc_commands.py",
    "scripts/doc_env.py",
    "scripts/doc_routes.py",
    "scripts/tests/test_check_doc_references.py",
    "scripts/tests/test_doc_agent_text.py",
    "scripts/tests/test_doc_references_allow.py",
    ALLOW_FILE,
)
# 章节号标题检查的三份文档（标题写成 `## 4. …`、`### 4.1 …`）。
NUMBERED_DOCS = ("docs/SEMANTICS.md", "docs/ARCHITECTURE.md", "docs/DESIGN-SYSTEM.md")
# 不检查的位置：历史材料、生成物、测试夹具（以及检查自己和它的测试里故意写错的例子）。
EXCLUDED_PREFIXES = (
    "docs/adr/",
    "docs/research/",
    "apps/web/e2e/docs-fixture/",
    "apps/web/e2e/docs-typography-fixture/",
    "packages/client/src/generated/",
    "packages/proto/src/gen/",
    "sdk/python/src/sfly/schemas/",
)
EXCLUDED_PATTERNS = (re.compile(r"^docs/perf/[^/]+/"),)

DOC_NAMES = "SEMANTICS|ARCHITECTURE|DESIGN-SYSTEM"
SECTION_NUMBER = r"\d+(?:\.\d+)*"
SECTION_SIGN = re.compile(rf"§ ?({SECTION_NUMBER})")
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
HEADING_NUMBER = re.compile(r"^#{2,6}\s+(\d+(?:\.\d+)*)\.?\s")
HEADING = re.compile(r"^#{1,6}\s+(.*?)\s*#*\s*$")
FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
CODE_SPAN = re.compile(r"(`+)(.+?)(?<!`)\1(?!`)")
INLINE_LINK = re.compile(
    r"!?\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]*>|[^)\s]+)(?:\s+(?:\"[^\"]*\"|'[^']*'))?\s*\)"
)
LINK_DEFINITION = re.compile(r"^\s{0,3}\[(?!\^)[^\]]+\]:\s*(<[^>]*>|\S+)")
PATH_SPAN = re.compile(r"[A-Za-z0-9_.@+\-/]+(?::\d+(?:-\d+)*)*(?:#\S*)?")
PLACEHOLDERS = ("...", "X.Y.Z")
URL_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.\-]*:")


@dataclass
class Finding:
    path: str
    line: int
    ref: str  # 放行时写的引用原文
    message: str
    hints: list[str] = field(default_factory=list)  # 以「$ 」开头的是可以照着执行的命令
    kind: str = "ref"  # ref：文档引用；skill、plugin：skill 列表、biome 规则名（不能放行）


def run_git(*args: str, ok: tuple[int, ...] = (0,)) -> subprocess.CompletedProcess[str]:
    """运行 git；退出码不在 ok 里时直接报错退出，免得 git 出了问题却当成「没有任何引用」通过。"""
    result = subprocess.run(
        ["git", "-C", str(ROOT), "-c", "core.quotepath=false", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if result.returncode not in ok:
        detail = result.stderr.strip() or f"退出码 {result.returncode}"
        sys.exit(f"check_doc_references：git {' '.join(args[:2])} 失败：{detail}")
    return result


class Repo:
    """git 已跟踪的文件（以索引为准，不受本机有没有构建产物影响）。"""

    def __init__(self) -> None:
        self.files: set[str] = set()
        self.symlinks: set[str] = set()
        self.dirs: set[str] = set()
        for entry in run_git("ls-files", "-s", "-z").stdout.split("\0"):
            if entry:
                meta, _, path = entry.partition("\t")
                self.files.add(path)
                if meta.startswith("120000"):
                    self.symlinks.add(path)
        # 新建、还没 git add 的文件也算：提交前跑 `pnpm lint` 就能看到它们。
        for path in run_git("ls-files", "-o", "--exclude-standard", "-z").stdout.split("\0"):
            if path:
                self.files.add(path)
                if (ROOT / path).is_symlink():
                    self.symlinks.add(path)
        for path in self.files:
            parts = path.split("/")
            for i in range(1, len(parts)):
                self.dirs.add("/".join(parts[:i]))
        self.top = {path.split("/")[0] for path in self.files}
        # 符号链接指向的文件 → 指向它的链接路径。
        # 文件里的相对链接，从这些位置读也算数（随 SDK 发布的 skill 就是这样）。
        self.aliases: dict[str, list[str]] = {}
        for link in self.symlinks:
            try:
                destination = os.readlink(ROOT / link)
            except OSError:  # 已经删掉、还没从索引里去掉，或者不是符号链接了
                continue
            target = posixpath.normpath(posixpath.join(posixpath.dirname(link), destination))
            if target in self.files:
                self.aliases.setdefault(target, []).append(link)
        self._headings: dict[str, set[str]] = {}
        self._slugs: dict[str, list[str]] = {}
        self._history: dict[str, tuple[str, str, str]] | None = None

    def exists(self, path: str, _depth: int = 0) -> bool:
        if path in self.files or path in self.dirs:
            return True
        # 经目录软链接的路径（.claude/skills/<名称>/SKILL.md）：换成链接指向的位置再找。
        parts = path.split("/")
        for size in range(len(parts) - 1, 0, -1):
            prefix = "/".join(parts[:size])
            if prefix in self.symlinks and _depth < 8:
                try:
                    destination = os.readlink(ROOT / prefix)
                except OSError:
                    return False
                resolved = posixpath.normpath(
                    posixpath.join(posixpath.dirname(prefix), destination, *parts[size:])
                )
                return not resolved.startswith("..") and self.exists(resolved, _depth + 1)
        return False

    def is_ignored(self, path: str) -> bool:
        """被 .gitignore 忽略（构建产物、本地目录）：不在仓库里是正常的。"""
        result = run_git(
            "check-ignore", "--no-index", "--", path, path.rstrip("/") + "/", ok=(0, 1, 128)
        )
        return result.returncode == 0

    def is_source(self, path: str) -> bool:
        if path in self.symlinks or path in CHECKER_FILES or path.startswith(EXCLUDED_PREFIXES):
            return False
        return not any(pattern.match(path) for pattern in EXCLUDED_PATTERNS)

    def read_lines(self, path: str) -> list[str]:
        try:
            return (ROOT / path).read_text(encoding="utf-8-sig").split("\n")
        except (OSError, UnicodeDecodeError):
            return []

    def section_numbers(self, doc: str) -> set[str]:
        """文档里有标题的章节号（`## 4. …` → 4，`### 4.1 …` → 4.1）。"""
        if doc not in self._headings:
            numbers: set[str] = set()
            lines = self.read_lines(doc)
            for line, fenced in zip(lines, is_in_fence_state(lines), strict=True):
                if not fenced and (m := HEADING_NUMBER.match(line)):
                    numbers.add(m.group(1))
            self._headings[doc] = numbers
        return self._headings[doc]

    def anchors(self, path: str) -> list[str]:
        """Markdown 文件里标题的锚点（GitHub 的规则：小写、去标点、空格换成 -，重名加 -1、-2）。"""
        if path not in self._slugs:
            slugs: list[str] = []
            seen: dict[str, int] = {}
            lines = self.read_lines(path)
            for line, fenced in zip(lines, is_in_fence_state(lines), strict=True):
                m = None if fenced else HEADING.match(line)
                if not m:
                    continue
                slug = slugify(m.group(1))
                count = seen.get(slug, 0)
                seen[slug] = count + 1
                slugs.append(slug if count == 0 else f"{slug}-{count}")
            self._slugs[path] = slugs
        return self._slugs[path]

    def history(self) -> dict[str, tuple[str, str, str]]:
        """历史里改名或删除过的路径：旧路径 → (R 或 D, 新路径, 提交)，取最近的一次。"""
        if self._history is None:
            self._history = {}
            log = run_git(
                "log", "--diff-filter=RD", "-M", "--name-status", "--format=%x00%h", ok=(0, 128)
            )
            commit = ""
            for line in log.stdout.splitlines():
                if line.startswith("\0"):
                    commit = line[1:]
                    continue
                kind, *paths = line.split("\t")
                if kind.startswith("R") and len(paths) == 2:
                    self._history.setdefault(paths[0], ("R", paths[1], commit))
                elif kind == "D" and len(paths) == 1:
                    self._history.setdefault(paths[0], ("D", "", commit))
        return self._history

    def where_did_it_go(self, path: str) -> list[str]:
        """缺失的路径可能的正确写法：改名之后的位置、被删除的提交、同名的文件。"""
        path = path.rstrip("/")
        hints: list[str] = []
        for old, (kind, new, commit) in self.history().items():
            if old != path and not old.startswith(path + "/"):
                continue
            if kind == "R":
                suffix = old[len(path) :]
                moved = new[: -len(suffix)] if suffix and new.endswith(suffix) else new
                if self.exists(moved):
                    hints.append(f"在 {commit} 改名为 {moved}")
                    break
            elif old == path:
                hints.append(f"在 {commit} 删除了")
                break
        name = PurePosixPath(path).name
        same_name = sorted(
            candidate
            for candidate in self.files | self.dirs
            if candidate.rsplit("/", 1)[-1] == name and candidate != path
        )
        if same_name:
            shown = "、".join(same_name[:3]) + ("……" if len(same_name) > 3 else "")
            hints.append(f"仓库里同名的有：{shown}")
        return hints


def slugify(heading: str) -> str:
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", heading)
    text = re.sub(r"<[^>]+>", "", text).replace("`", "").replace("*", "")
    return re.sub(r"[^\w\- ]", "", text.lower()).replace(" ", "-")


def is_in_fence_state(lines: list[str]) -> list[bool]:
    """每一行是不是在代码块里（围栏行本身也算）。"""
    states: list[bool] = []
    marker = ""
    for line in lines:
        m = FENCE.match(line)
        if marker:
            states.append(True)
            if m and m.group(1)[0] == marker[0] and len(m.group(1)) >= len(marker):
                marker = ""
        elif m:
            states.append(True)
            marker = m.group(1)
        else:
            states.append(False)
    return states


# —— 1 和 3：Markdown 里的反引号路径和相对链接 ——


def check_markdown(repo: Repo, path: str) -> list[Finding]:
    findings: list[Finding] = []
    lines = repo.read_lines(path)
    for number, (line, fenced) in enumerate(zip(lines, is_in_fence_state(lines), strict=True), 1):
        if fenced:
            continue
        for span in CODE_SPAN.finditer(line):
            finding = check_path_span(repo, path, number, span.group(2).strip())
            if finding:
                findings.append(finding)
        masked = CODE_SPAN.sub(lambda m: " " * len(m.group(0)), line)
        targets = [m.group(1) for m in INLINE_LINK.finditer(masked)]
        if definition := LINK_DEFINITION.match(masked):
            targets.append(definition.group(1))
        for target in targets:
            finding = check_link(repo, path, number, target.strip("<>"))
            if finding:
                findings.append(finding)
    return findings


def check_path_span(repo: Repo, path: str, number: int, span: str) -> Finding | None:
    if not PATH_SPAN.fullmatch(span) or any(p in span for p in PLACEHOLDERS):
        return None
    target = re.split(r"[:#]", span, maxsplit=1)[0]
    if target.split("/")[0] not in repo.top or repo.exists(target.rstrip("/")):
        return None
    if repo.is_ignored(target):
        return None
    return Finding(
        path,
        number,
        span,
        f"引用的路径 {span} 不存在。",
        repo.where_did_it_go(target),
    )


def resolve_link(base: str, file_part: str) -> str | None:
    """相对 base 目录解析链接的文件部分；指到仓库外面时是 None。"""
    parts: list[str] = []
    for part in (PurePosixPath(base) / file_part).parts:
        if part == "..":
            if not parts:
                return None
            parts.pop()
        elif part != ".":
            parts.append(part)
    return "/".join(parts)


def check_link(repo: Repo, path: str, number: int, target: str) -> Finding | None:
    if not target or URL_SCHEME.match(target) or target.startswith(("/", "//")):
        return None
    file_part, _, anchor = target.partition("#")
    file_part = unquote(file_part.partition("?")[0])
    anchor = unquote(anchor)
    destination = path
    if file_part:
        bases = [
            posixpath.dirname(path),
            *(posixpath.dirname(a) for a in repo.aliases.get(path, [])),
        ]
        resolved = [d for base in bases if (d := resolve_link(base, file_part)) is not None]
        found = next((d for d in resolved if d and repo.exists(d.rstrip("/"))), None)
        if found is None:
            if not resolved:
                return Finding(path, number, target, f"链接 {target} 指到了仓库外面。")
            if any(not d or repo.is_ignored(d) for d in resolved):
                return None
            return Finding(
                path,
                number,
                target,
                f"链接 {target} 指向的文件不存在。",
                repo.where_did_it_go(resolved[0]),
            )
        destination = found
    if anchor and destination.endswith(".md") and destination in repo.files:
        slugs = repo.anchors(destination)
        if anchor.lower() not in slugs:
            where = "本文件" if destination == path else destination
            hints = []
            if close := difflib.get_close_matches(anchor.lower(), slugs, n=1):
                hints.append(f"也许是 #{close[0]}")
            if slugs:
                hints.append(f"{where} 里的标题有：{'、'.join('#' + s for s in slugs[:12])}")
            return Finding(
                path, number, target, f"链接 {target} 指向的标题不存在：没有 #{anchor}。", hints
            )
    return None


# —— 2：章节引用 ——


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


AGREED_FORM = "文档的仓库路径、空格、§、章节号"


def check_sections_in_line(repo: Repo, path: str, number: int, text: str) -> list[Finding]:
    findings: list[Finding] = []
    local_doc = path if path in NUMBERED_DOCS else None
    prev_end = -1
    chain_doc: str | None = None
    chain_external = False
    for m in SECTION_SIGN.finditer(text):
        num = m.group(1)
        before = text[: m.start()]
        continuation = prev_end >= 0 and LIST_SEPARATOR.fullmatch(text[prev_end : m.start()])
        if continuation and chain_external:
            prev_end = m.end()
            continue
        if not continuation and EXTERNAL_BEFORE.search(before):
            chain_doc, chain_external, prev_end = None, True, m.end()
            continue
        chain_external = False
        doc: str | None
        if continuation:
            doc = chain_doc  # 「docs/SEMANTICS.md §1.2、§2.4」：沿用前面的文档
        elif canonical := CANONICAL_BEFORE.search(before):
            doc = canonical.group(1)
        elif loose := LOOSE_BEFORE.search(before):
            doc = f"docs/{loose.group('stem')}.md"
            written = text[m.start() - len(loose.group(1)) : m.end()]
            findings.append(
                Finding(
                    path,
                    number,
                    written,
                    f"章节引用 {written} 的写法不统一。",
                    [f"写成 `{doc} §{num}`（{AGREED_FORM}）。"],
                )
            )
            chain_doc, prev_end = doc, m.end()
            continue
        elif local_doc:
            doc = local_doc
        else:
            doc = None
            findings.append(
                Finding(
                    path,
                    number,
                    f"§{num}",
                    f"章节引用 §{num} 没有写明是哪份文档，检查不了。",
                    unqualified_hints(repo, num),
                )
            )
        chain_doc, prev_end = doc, m.end()
        if doc and num not in repo.section_numbers(doc):
            ref = f"{doc} §{num}"
            message = f"{ref} 指向的章节不存在：{doc} 里没有标题 {num}。"
            findings.append(Finding(path, number, ref, message, section_hints(repo, doc, num)))
    findings.extend(check_section_words(path, number, text, local_doc))
    return findings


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


def check_sections(repo: Repo) -> list[Finding]:
    excluded = [f":(exclude){prefix.rstrip('/')}" for prefix in EXCLUDED_PREFIXES]
    excluded += [":(exclude,glob)docs/perf/*/**"]
    excluded += [f":(exclude){path}" for path in CHECKER_FILES]
    grep = run_git(
        "grep",
        "--no-color",
        "--untracked",
        "-n",
        "-I",
        "-E",
        "-e",
        "§",
        "-e",
        r"第 ?[0-9]",
        "-e",
        r"[0-9]\.[0-9]+ ?节",
        "--",
        ".",
        *excluded,
        ok=(0, 1),  # 1 是一处都没找到
    )
    findings: list[Finding] = []
    for entry in grep.stdout.split("\n"):
        path, _, rest = entry.partition(":")
        line, _, text = rest.partition(":")
        if path in repo.symlinks or not line.isdigit():
            continue
        findings.extend(check_sections_in_line(repo, path, int(line), text))
    return findings


# —— 4：仓库自带的 skill ——


def skill_names(repo: Repo, root: str) -> set[str]:
    """root 下的第一级名字（目录里有文件的目录、软链接、直接放在 root 下的普通文件）。"""
    return {
        path.split("/")[2] for path in repo.files if path.startswith(root) and path.count("/") >= 2
    }


def check_skills(repo: Repo) -> list[Finding]:
    """真实文件在 .agents/skills/<名称>/（要有 SKILL.md），.claude/skills/<名称> 是它的软链接。"""
    findings: list[Finding] = []
    agents = skill_names(repo, ".agents/skills/")
    claude = skill_names(repo, ".claude/skills/")

    def report(path: str, name: str, message: str, *hints: str) -> None:
        findings.append(Finding(path, 1, name, message, list(hints), kind="skill"))

    def link_command(name: str) -> str:
        return f"$ ln -sfn ../../.agents/skills/{name} .claude/skills/{name}"

    for name in sorted(claude):
        entry = f".claude/skills/{name}"
        if entry in repo.files and entry not in repo.symlinks:
            report(
                entry,
                name,
                f"{entry} 是普通文件：.claude/skills 里只能放指向 .agents/skills/<名称> 的软链接，"
                "这个文件不是。",
                "不需要它就删掉：",
                f"$ git rm -f {entry}",
            )
        elif entry not in repo.symlinks:
            if name in agents:
                report(
                    entry,
                    name,
                    f"{entry} 不是软链接，.agents/skills/{name} 也已经有了：真实文件只能有一份。",
                    f"把 {entry} 里需要的内容合并到 .agents/skills/{name}，再去掉它、建软链接：",
                    f"$ git rm -rf -q {entry}",
                    link_command(name),
                )
            else:
                report(
                    entry,
                    name,
                    f"{entry} 不是软链接：skill 的真实文件在 .agents/skills/{name}。",
                    "把真实文件挪到 .agents/skills，再建软链接：",
                    f"$ git mv {entry} .agents/skills/{name}",
                    link_command(name),
                )
        else:
            try:
                destination = os.readlink(ROOT / entry)
            except OSError:
                continue
            target = posixpath.normpath(posixpath.join(".claude/skills", destination))
            if target != f".agents/skills/{name}":
                hints = [link_command(name)] if name in agents else [f"$ git rm -f {entry}"]
                if name not in agents:
                    hints.insert(0, f".agents/skills/{name} 不存在，没有可指向的 skill：")
                report(
                    entry,
                    name,
                    f"{entry} 指向 {destination}，应该指向 ../../.agents/skills/{name}。",
                    *hints,
                )
            elif name not in agents:
                report(
                    entry,
                    name,
                    f"{entry} 指向的 .agents/skills/{name} 不存在（skill 删了或改了名）。",
                    "skill 已经不在了就去掉这个链接；改过名的，新名字的链接另行建立：",
                    f"$ git rm -f {entry}",
                )
    for name in sorted(agents):
        entry = f".agents/skills/{name}"
        if entry in repo.symlinks:
            report(entry, name, f"{entry} 是软链接：skill 的真实文件要放在这里。")
            continue
        if f"{entry}/SKILL.md" not in repo.files:
            report(entry, name, f"{entry}/SKILL.md 不存在：skill 要有 SKILL.md。")
        if name not in claude:  # 放了真实目录或文件的，上面已经报过
            report(
                entry,
                name,
                f".claude/skills/{name} 没有指向 {entry} 的软链接。",
                "建软链接：",
                link_command(name),
            )
    return findings


# —— 4b：AGENTS.md 的 skill 列表和 biome 规则名 ——


SKILL_BULLET = re.compile(r"^\s*[-*] `([^`\s]+)`\s*(?:$|[:：—–])")


def check_skill_index(repo: Repo) -> list[Finding]:
    """AGENTS.md「Agent skills」列的 skill 和 `.agents/skills/` 里的目录一一对应。

    只有 AGENTS.md 是自动加载的：没列出来的 skill 不会被想到，列了不存在的 skill 让人找不到东西。
    """
    if "AGENTS.md" not in repo.files:
        return []
    findings: list[Finding] = []
    listed: dict[str, int] = {}
    heading = 1
    in_section = False
    lines = repo.read_lines("AGENTS.md")
    for number, (line, fenced) in enumerate(zip(lines, is_in_fence_state(lines), strict=True), 1):
        if fenced:  # 代码块里的 `# 注释` 不是标题
            continue
        if line.startswith("#"):
            # 任意级别的标题都结束这一节：`### Issue tracker` 下面的列表不是 skill。
            in_section = line.strip() == "## Agent skills"
            if in_section:
                heading = number
            continue
        if not (in_section and (m := SKILL_BULLET.match(line))):
            continue
        name = m.group(1)
        if name in listed:
            findings.append(
                Finding(
                    "AGENTS.md",
                    number,
                    name,
                    f"AGENTS.md 把 skill {name} 列了两遍（第一次在第 {listed[name]} 行）。",
                    ["删掉多出来的这一行。"],
                    kind="skill",
                )
            )
        else:
            listed[name] = number
    present = skill_names(repo, ".agents/skills/")
    for name, number in sorted(listed.items()):
        if name not in present:
            findings.append(
                Finding(
                    "AGENTS.md",
                    number,
                    name,
                    f"AGENTS.md 列的 skill {name} 在 .agents/skills/ 里不存在（删了或改了名）。",
                    ["改过名的把它改成新名字；删掉的把这一行删掉。"],
                    kind="skill",
                )
            )
    for name in sorted(present - set(listed)):
        findings.append(
            Finding(
                "AGENTS.md",
                heading,
                name,
                f".agents/skills/{name} 不在 AGENTS.md 的 skill 列表里："
                "只有 AGENTS.md 是自动加载的，没列出来的 skill 不会被想到。",
                [f"在「Agent skills」里加一行：- `{name}`: <什么时候用它>"],
                kind="skill",
            )
        )
    return findings


PLUGIN_RULE = re.compile(r"lint/plugin/([A-Za-z0-9][A-Za-z0-9._-]*)")


def rule_name(raw: str) -> str:
    """`lint/plugin/` 后面写的规则名：句末的点不算，`.grit` 是文件路径、只取前面那一段。"""
    return (raw[: -len(".grit")] if raw.endswith(".grit") else raw).rstrip(".-_")


def check_plugin_rules(repo: Repo) -> list[Finding]:
    """`biome-ignore lint/plugin/<名称>` 指的规则要有 `biome-plugins/<名称>.grit`。

    规则按文件名认：改名之后这些注释什么都不拦，也不会报错。
    """
    rules = {
        path[len("biome-plugins/") : -len(".grit")]
        for path in repo.files
        if path.startswith("biome-plugins/") and path.endswith(".grit")
    }
    excluded = [f":(exclude){path}" for path in CHECKER_FILES]
    grep = run_git(
        "grep",
        "--no-color",
        "--untracked",
        "-n",
        "-I",
        "-E",
        "-e",
        r"lint/plugin/[A-Za-z0-9][A-Za-z0-9._-]*",
        "--",
        ".",
        *excluded,
        ok=(0, 1),  # 1 是一处都没找到
    )
    findings: list[Finding] = []
    for entry in grep.stdout.split("\n"):
        path, _, rest = entry.partition(":")
        line, _, text = rest.partition(":")
        if not line.isdigit() or not repo.is_source(path):
            continue
        for raw in PLUGIN_RULE.findall(text):
            name = rule_name(raw)
            if not name or name in rules:
                continue
            hints = ["规则改了名就改成新名字；规则删了就换掉这个 ignore（它现在什么都不拦）。"]
            if raw != name and raw.endswith(".grit"):
                hints.insert(0, "引用里只写规则名，不写 .grit 后缀。")
            message = f"这里写的 biome 规则 {name} 不存在：biome-plugins/{name}.grit 没有。"
            findings.append(Finding(path, int(line), name, message, hints, kind="plugin"))
    return findings


# —— 5：文档里的 pnpm 命令和 sfly 命令 ——


def check_pnpm_commands(repo: Repo) -> list[Finding]:
    if "package.json" not in repo.files:
        return []
    packages = doc_commands.Packages(repo.files, lambda p: "\n".join(repo.read_lines(p)))
    findings: list[Finding] = []
    for path in sorted(repo.files):
        if not (path.endswith(".md") and repo.is_source(path)):
            continue
        for number, line in enumerate(repo.read_lines(path), 1):
            for shown, message, hints in doc_commands.check_line(packages, path, line):
                findings.append(Finding(path, number, shown, message, hints))
    return findings


def sfly_commands() -> doc_commands.CommandTree:
    """这个仓库里的命令行（sdk/python/src，不是装在环境里的那份）的子命令表。"""
    sys.path.insert(0, str(ROOT / CLI_SOURCE))
    from sfly.cli import build_parser, subcommands

    def walk(parser: argparse.ArgumentParser) -> doc_commands.CommandTree:
        return {name: walk(child) for name, child in subcommands(parser).items()}

    return walk(build_parser())


def check_sfly_commands(repo: Repo) -> list[Finding]:
    if f"{CLI_SOURCE}/sfly/cli/__init__.py" not in repo.files:
        return []
    tree = sfly_commands()
    findings: list[Finding] = []
    for path in sorted(repo.files):
        if not (path.endswith(".md") and repo.is_source(path)):
            continue
        for number, line in enumerate(repo.read_lines(path), 1):
            for shown, message, hints in doc_commands.check_sfly_line(tree, line):
                findings.append(Finding(path, number, shown, message, hints))
    return findings


# —— 6：文档里手写的 HTTP 接口 ——


def check_http_routes(repo: Repo) -> list[Finding]:
    if doc_routes.CONTRACT not in repo.files:
        return []
    routes = doc_routes.load_routes(lambda p: "\n".join(repo.read_lines(p)))
    findings: list[Finding] = []
    for path in sorted(repo.files):
        if not (doc_routes.is_checked(path) and repo.is_source(path)):
            continue
        for number, line in enumerate(repo.read_lines(path), 1):
            for written, message, hints in doc_routes.check_line(routes, line):
                findings.append(Finding(path, number, written, message, hints))
    return findings


def check_env_names(repo: Repo) -> list[Finding]:
    return [Finding(*p) for p in doc_env.problems(repo.files, repo.is_source, repo.read_lines)]


# —— 放行 ——


def load_allow(repo: Repo) -> tuple[dict[tuple[str, str], int], list[Finding]]:
    entries: dict[tuple[str, str], int] = {}
    problems: list[Finding] = []
    for number, raw in enumerate(repo.read_lines(ALLOW_FILE), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = [part.strip() for part in line.split("|", 2)]
        if len(parts) != 3 or not all(parts):
            problems.append(
                Finding(
                    ALLOW_FILE,
                    number,
                    line,
                    "放行的写法是「文件 | 引用原文 | 原因」，三项都要有，原因不能省。",
                )
            )
            continue
        entries[(parts[0], parts[1])] = number
    return entries, problems


def git_unavailable_reason() -> str | None:
    """没装 git、或这里不是 git 工作区：返回原因；能用时是 None。"""
    try:
        result = subprocess.run(
            ["git", "-C", str(ROOT), "rev-parse", "--is-inside-work-tree"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as error:
        return f"运行 git 失败：{error}"
    if result.returncode != 0 or result.stdout.strip() != "true":
        return "这里不是 git 工作区"
    return None


def main() -> int:
    if reason := git_unavailable_reason():
        # 和 ADR 检查一样降级：说一声没查什么，不当成失败。
        print(f"没有可用的 git（{reason}），列不出仓库的文件：跳过文档引用检查。", file=sys.stderr)
        return 0
    repo = Repo()
    findings: list[Finding] = []
    for path in sorted(repo.files):
        if path.endswith(".md") and repo.is_source(path):
            findings.extend(check_markdown(repo, path))
    findings.extend(check_sections(repo))
    findings.extend(check_skills(repo))
    findings.extend(check_skill_index(repo))
    findings.extend(check_plugin_rules(repo))
    findings.extend(check_pnpm_commands(repo))
    findings.extend(check_sfly_commands(repo))
    findings.extend(check_http_routes(repo))
    findings.extend(check_env_names(repo))

    allowed, problems = load_allow(repo)
    used: set[tuple[str, str]] = set()
    # 放行行点名了 skill / biome 规则名的问题：这一行不认，单独报出来。
    blocked: dict[tuple[str, str], str] = {}
    remaining: list[Finding] = []
    for finding in findings:
        key = (finding.path, finding.ref)
        # 放行名单只管文档引用（第 1–6、8 类）：skill 和 biome 规则名的问题必须改掉。
        if finding.kind == "ref" and key in allowed:
            used.add(key)
        else:
            if finding.kind != "ref" and key in allowed:
                blocked.setdefault(key, finding.kind)
            remaining.append(finding)
    remaining.extend(problems)
    for (path, ref), number in allowed.items():
        if (path, ref) in used:
            continue
        if (path, ref) in blocked:
            remaining.append(
                Finding(
                    ALLOW_FILE,
                    number,
                    ref,
                    f"放行行 {ref}（{path}）不生效：skill 和 biome 规则名的问题不能放行，"
                    "删掉这一行，把问题本身改掉。",
                    kind=blocked[(path, ref)],
                )
            )
        else:
            remaining.append(
                Finding(
                    ALLOW_FILE,
                    number,
                    ref,
                    f"放行的引用 {ref}（{path}）已经没有了，这一行不再需要，删掉。",
                )
            )

    if not remaining:
        return 0
    remaining.sort(key=lambda f: (f.path, f.line, f.ref))
    for finding in remaining:
        print(f"{finding.path}:{finding.line}: {finding.message}", file=sys.stderr)
        for hint in finding.hints:
            print(f"  {hint}", file=sys.stderr)
    references = [f for f in remaining if f.kind == "ref"]
    skills = [f for f in remaining if f.kind == "skill"]
    if references:
        print(f"\n共 {len(references)} 处文档引用有问题。", file=sys.stderr)
        print(
            "  改写法见 CODING_STANDARDS.md「文档」。确实要这样写（例如描述用户项目里的路径）时，",
            file=sys.stderr,
        )
        example = next((f for f in references if f.path != ALLOW_FILE), None)
        entry = (
            f"{example.path} | {example.ref} | <原因>"
            if example
            else "<文件> | <引用原文> | <原因>"
        )
        print(f"  在 {ALLOW_FILE} 加一行（原因必填）：{entry}", file=sys.stderr)
    if skills:
        print(
            f"\n共 {len(skills)} 处 skill 有问题（目录布局和 AGENTS.md 的列表）。", file=sys.stderr
        )
        print("  规则见 AGENTS.md「Agent skills」；这一项不能放行。", file=sys.stderr)
    plugins = [f for f in remaining if f.kind == "plugin"]
    if plugins:
        print(f"\n共 {len(plugins)} 处 biome 规则名不存在。", file=sys.stderr)
        print(
            "  规则文件在 biome-plugins/<名称>.grit，改名时两边一起改；这一项不能放行。",
            file=sys.stderr,
        )
    return 1


if __name__ == "__main__":
    sys.exit(main())
