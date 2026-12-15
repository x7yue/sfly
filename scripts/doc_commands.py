"""文档里写的 `pnpm <名字>`、`sfly <命令> <子命令> <参数>` 要真的能运行
（#801、#415、#1151，`check_doc_references.py` 的第 5 类）。

Markdown 正文和代码块里每一处 `pnpm`，跳过它的选项，取后面的名字
（`pnpm run <名字>` 取 run 后面的）。名字要是 pnpm 自带的命令、根目录 `package.json` 的 script、
文件所在包（最近的有 `package.json` 的上级目录）的 script；写了 `--filter <包>`（`-F`）时查那个包。
名字只认字母开头的词：`pnpm 10`、`用 pnpm 安装` 不算命令。
`--filter` 写的不是包名（通配、路径）时查不了，不报。

`sfly` 后面的词逐级对着命令行的命令表（`sfly.cli.build_parser()`，规则和口径见
sdk/python/src/sfly/cli/__init__.py）查：命令和子命令的名字、每个命令的选项（`--名字`，带不带值
按 argparse 里的定义）、位置参数有几个。命令名和参数只认小写字母开头的词：`sfly 命令行`、
`sfly Agent`、`sfly 0.5.0` 不算命令；`sfly-agent`、`/usr/local/bin/sfly`、`from sfly import node`
也不算。`<选项>`、`[可选的部分]`、`…` 这些占位写法出现后就不再往下查（参数是占位符时不算一个
参数，选项照查）。遇到中文、大写开头的词、引号外的话就停：那是正文在提这个命令，不是一条完整
的命令。同一条命令写在两处（`` `sfly x` 和 `sfly x --flag` ``）时各查各的；同一行里前一条命令的
选项不套到后一条上。
"""

from __future__ import annotations

import argparse
import difflib
import json
import posixpath
import re
import sys
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

# pnpm 自带的命令（pnpm 10，`pnpm help --all`）和它们的别名。
BUILTINS = frozenset(
    """
    add audit bin cache cat-file cat-index config create dedupe deploy dlx doctor env exec fetch
    find-hash help i import init install install-test it licenses link list ln ls outdated pack
    patch patch-commit patch-remove peers prune publish rb rebuild remove recursive restart rm root
    run self-update server setup start store t test un uninstall unlink up update upgrade why
    """.split()
)
# 后面跟着一个值的选项。
VALUE_OPTIONS = frozenset({"--filter", "-F", "--dir", "-C", "--workspace-dir", "--reporter"})
PNPM = re.compile(r"(?<![\w@/.-])pnpm(?=[ \t])")
TOKEN = re.compile(r"[^\s`'\"]+")
NAME = re.compile(r"^[A-Za-z][\w:.-]*")
# `from sfly import node` 是 Python 的导入，不是命令。
SFLY = re.compile(r"(?<![\w@/.-])(?<!from )(?<!import )sfly(?=[ \t])")
SFLY_NAME = re.compile(r"^[a-z][a-z0-9-]*")
# 命令名后面可以紧跟的标点（再往后是别的话）。
AFTER_NAME = ("", ")", "、", "，", "。", "；", "）", "|")
# 命令行的命令表：命令 → 它的子命令、选项、位置参数。
CommandTree = dict[str, "CommandTree"]

# —— sfly 命令的切词 ——
# 引号里的算一个词（`--params '{"name": "世界"}'` 是一个值）。
SFly_TOKEN = re.compile(r"'[^']*'|\"[^\"]*\"|[^\s'\"]+")
# 值两边的括号、引号、「…」（`<运行>`、`[目录]`、`「名字」`）。
EDGES = "[]()（）「」"
# 值末尾的标点（后面是正文）。
TAILS = "…。，,;；:：|"
# 命令到这里就结束了：管道、重定向、注释、行内换行。
DELIMITERS = {"|", "&&", ";", "#", "→", "\\"}
PLACEHOLDER = re.compile(r"<[^<>]*>")
CJK = re.compile(r"[㐀-鿿＀-￯　-〿]")
VERSION = re.compile(r"v?\d+(?:\.\d+)+")
CLI_SOURCE = "sdk/python/src"


@dataclass
class Command:
    """命令行的一级：子命令、选项（选项 → 值的个数，None 不定）、位置参数（名字和容量）。"""

    subs: dict[str, Command] = field(default_factory=dict)
    opts: dict[str, int | None] = field(default_factory=dict)
    pos: list[tuple[str, int | None]] = field(default_factory=list)


def arity(nargs: object) -> int | None:
    """argparse 的 nargs 要几个值：写法同 argparse（None、`?` 是一个，`*`、`+` 不定）。"""
    if nargs in ("*", "+") or nargs is argparse.REMAINDER:
        return None
    if nargs is None or nargs == "?":
        return 1
    if isinstance(nargs, int):
        return nargs
    return 1


def command_tree(parser: argparse.ArgumentParser) -> Command:
    """argparse 的解析器 → 命令表（`subcommands()` 那种只取名字的表不够：还要选项和位置参数）。"""
    node = Command()
    for action in parser._actions:
        if isinstance(action, argparse._SubParsersAction):
            node.subs = {name: command_tree(child) for name, child in action.choices.items()}
        elif action.option_strings:
            for name in action.option_strings:
                node.opts[name] = arity(action.nargs)
        else:
            node.pos.append((action.dest, arity(action.nargs)))
    return node


def sfly_commands() -> Command:
    """这个仓库里的命令行（sdk/python/src，不是装在环境里的那份）的命令表。"""
    source = Path(__file__).resolve().parent.parent / CLI_SOURCE
    sys.path.insert(0, str(source))
    from sfly.cli import build_parser

    return command_tree(build_parser())


class Packages:
    """仓库里的 package.json：目录 → scripts，包名 → 目录。"""

    def __init__(self, files: Iterable[str], read: Callable[[str], str]) -> None:
        self.scripts: dict[str, set[str]] = {}
        self.dirs: dict[str, str] = {}
        for path in files:
            if posixpath.basename(path) != "package.json" or "node_modules/" in path:
                continue
            try:
                data = json.loads(read(path))
            except ValueError:
                continue
            directory = posixpath.dirname(path)
            self.scripts[directory] = set(data.get("scripts", {}))
            if isinstance(data.get("name"), str):
                self.dirs[data["name"]] = directory

    def package_of(self, path: str) -> str | None:
        directory = posixpath.dirname(path)
        while directory:
            if directory in self.scripts:
                return directory
            directory = posixpath.dirname(directory)
        return None


def commands(line: str) -> Iterable[tuple[str, str | None, str]]:
    """一行里的每一处 pnpm：（名字，`--filter` 写的包，命令原文）。"""
    for match in PNPM.finditer(line):
        tokens = TOKEN.findall(line[match.end() :])
        package: str | None = None
        i = 0
        while i < len(tokens) and tokens[i].startswith("-"):
            option = tokens[i].split("=", 1)[0]
            if option in VALUE_OPTIONS and "=" not in tokens[i]:
                if option in ("--filter", "-F") and i + 1 < len(tokens):
                    package = tokens[i + 1]
                i += 2
            else:
                if option in ("--filter", "-F"):
                    package = tokens[i].split("=", 1)[1]
                i += 1
        if i >= len(tokens):
            continue
        name = NAME.match(tokens[i])
        if not name or tokens[i][name.end() :][:1] not in AFTER_NAME:
            continue
        if name.group(0) == "run" and i + 1 < len(tokens) and (script := NAME.match(tokens[i + 1])):
            name = script
        shown = " ".join(["pnpm", *tokens[:i], name.group(0)])
        yield name.group(0), package, shown


def check_line(packages: Packages, path: str, line: str) -> Iterable[tuple[str, str, list[str]]]:
    """这一行里对不上的命令：（命令原文，说明，猜的写法）。"""
    root = packages.scripts.get("", set())
    for name, package, shown in commands(line):
        if name in BUILTINS:
            continue
        if package is not None:
            directory = packages.dirs.get(package)
            if directory is None:
                continue
            known, where = packages.scripts[directory], f"{package} 的 package.json"
        else:
            own = packages.package_of(path)
            known = root | (packages.scripts.get(own, set()) if own else set())
            where = f"根目录和 {own}/ 的 package.json" if own else "根目录的 package.json"
        if name in known:
            continue
        hints = [
            f"是不是 pnpm {g}？" for g in difflib.get_close_matches(name, sorted(known), 3, 0.6)
        ]
        yield shown, f"`{shown}`：{name} 不是 pnpm 的命令，也不在{where}的 scripts 里", hints


def clean(token: str) -> str:
    """去掉值两边的括号、引号和末尾的标点。"""
    while token and token[0] in EDGES:
        token = token[1:]
    while token and token[-1] in EDGES + TAILS:
        token = token[:-1]
    return token


def command_text(line: str, start: int) -> str:
    """这一处 `sfly` 所在的那段命令：反引号里就到这段的结尾，正文里就到行尾。"""
    opened, closed = line.rfind("`", 0, start), line.find("`", start)
    return line[start:closed] if opened >= 0 and closed >= 0 else line[start:]


def option_hint(node: Command) -> list[str]:
    names = sorted(name for name in node.opts if name.startswith("--"))
    return [f"选项有：{'、'.join(names)}。"] if names else []


def check_sfly_text(tree: Command, text: str) -> Iterable[tuple[str, str, list[str]]]:
    """一段命令里对不上命令表的地方：（命令原文，说明，猜的写法）。"""
    node = tree
    words = ["sfly"]  # 认下来的命令名（说明里用）
    kept = ["sfly"]  # 认下来的词（报错时写命令原文）
    slot, used = 0, 0  # 走到第几个位置参数、它已经收下几个值
    tokens = SFly_TOKEN.findall(text)
    i = 0
    while i < len(tokens):
        raw, token = tokens[i], clean(tokens[i])
        if "…" in raw or token == "..." or token in DELIMITERS:
            return
        if not token:
            if raw in DELIMITERS:
                return
            i += 1
            continue
        if raw.startswith(("[", "{")):
            return
        if raw[0] in "<>" and ("/" in raw or not PLACEHOLDER.fullmatch(token)):
            return  # 重定向（`</dev/tty`），不是一条完整的命令
        if token.startswith("-") and len(token) > 1 and not token[1:2].isdigit():
            written = token.split("=", 1)[0]
            names = written.split("/") if "/" in written else [written]
            command = " ".join(words)
            if not all(name in node.opts for name in names):
                shown = " ".join([*words, token])
                yield shown, f"`{shown}`：{token} 不是 {command} 的选项", option_hint(node)
                return
            values = 0 if "=" in token else max((node.opts[name] or 0) for name in names)
            kept.extend(tokens[i : i + 1 + values])
            i += 1 + values
            continue
        if PLACEHOLDER.fullmatch(token):
            kept.append(token)
            i += 1  # `<运行>` 是一个参数值，但不用占它的位置
            continue
        capacity = node.pos[slot][1] if slot < len(node.pos) else 0
        if capacity is None or used < capacity:
            used += 1
            kept.append(token)
            i += 1
            continue
        slot, used = slot + 1, 0
        if slot < len(node.pos):
            continue  # 这一个位置参数也满了：从下一个重新算
        if token in node.subs:
            node, words = node.subs[token], [*words, token]
            kept.append(token)
            slot, used = 0, 0
            i += 1
            continue
        if CJK.search(token) or token[0].isupper() or VERSION.fullmatch(token):
            return  # 正文在提这个命令，后面的词不是参数
        command = " ".join(words)
        shown = " ".join([*kept, token])
        if node.subs:
            level = " 的命令" if node is tree else " 的子命令"
            hints = [
                f"是不是 {command} {g}？"
                for g in difflib.get_close_matches(token, sorted(node.subs), 1, 0.6)
            ]
            yield shown, f"`{shown}`：{token} 不是 {command}{level}", hints
            return
        places = "、".join(name for name, _ in node.pos)
        count = len(node.pos)
        if count:
            message = (
                f"`{shown}`：{token} 是多余的参数：{command} 只有 {count} 个位置参数（{places}）"
            )
        else:
            message = f"`{shown}`：{token} 是多余的参数：{command} 不接受位置参数"
        yield shown, message, []
        return


def check_sfly_line(tree: Command, line: str) -> Iterable[tuple[str, str, list[str]]]:
    """这一行里对不上命令表的 sfly 命令：（命令原文，说明，猜的写法）。"""
    for match in SFLY.finditer(line):
        yield from check_sfly_text(tree, command_text(line, match.end()))
