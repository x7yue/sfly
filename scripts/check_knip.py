#!/usr/bin/env python3
"""没人用的文件、依赖和多余的导出（`pnpm lint:knip`，#431）：跑 knip，逐条写出位置和怎么改。

knip 从各包的入口（package.json 的 scripts、exports，vitest、playwright 的配置）
顺着 import 找用到的东西，报出没被用到的文件、依赖、导出，没写进 package.json 的依赖、命令
和解析不了的 import，以及同一个值的两个导出名。
配置在仓库顶层的 `knip.jsonc`。

放行（确实要留着、knip 又看不到谁在用的）：写进 `knip.jsonc`，**每一项紧挨着的上一行写注释，
说明是谁在用它**（这里检查：数组里的每一项各要一条有内容的注释，见 `exemption_problems`）：
- 文件：被别的程序拿去用的（Dockerfile 打包、Python 交给 pi、tsc 只做类型检查、
  按目录动态 import）写进那个包的 `entry`；
  不是代码的样例写进 `ignore`。
- 依赖：不装在仓库里、由镜像或 Dockerfile 提供的写进 `ignoreDependencies`；
  系统命令写进 `ignoreBinaries`。

用法：`check_knip.py [--directory 目录]`（目录默认仓库顶层，测试用）。
有问题时逐条写出「文件:行:列: 什么问题。怎么改」，退出码 1；没有问题时不输出，退出码 0。
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CONFIG = "knip.jsonc"

# knip 的问题类别 → 说明和怎么改。
FIXES: dict[str, tuple[str, str]] = {
    "files": (
        "没有被任何入口用到的文件",
        "确实没人用就删掉；被别的程序拿去用（Dockerfile、脚本、按目录动态 import）的，"
        f"写进 {CONFIG} 那个包的 entry，上一行注释写明谁在用",
    ),
    "dependencies": (
        "package.json 里的依赖没有被用到",
        "从 package.json 删掉（再 pnpm install 更新锁文件）；"
        f"确实要留的写进 {CONFIG} 的 ignoreDependencies 并写原因",
    ),
    "devDependencies": (
        "package.json 里的开发依赖没有被用到",
        "从 package.json 删掉（再 pnpm install 更新锁文件）；"
        f"确实要留的写进 {CONFIG} 的 ignoreDependencies 并写原因",
    ),
    "optionalPeerDependencies": (
        "代码用到了只声明成可选 peer 依赖的包",
        "可选的 peer 依赖说的是没有它也能用：按实际用法改声明。"
        "运行时一定要用的移到 dependencies（或者去掉 peerDependenciesMeta 里的 optional），"
        "只在构建、测试里用的移到 devDependencies；"
        "确实可以没有它的，把 import 改成运行时判断有没有再加载",
    ),
    "unlisted": (
        "用到了 package.json 里没有写的依赖",
        "加进这个包的 package.json；由镜像或 Dockerfile 提供、不装在仓库里的写进 "
        f"{CONFIG} 的 ignoreDependencies 并写原因",
    ),
    "binaries": (
        "用到了 package.json 里没有写的命令",
        f"加上提供它的依赖；系统命令（uv、flock 这类）写进 {CONFIG} 的 ignoreBinaries 并写原因",
    ),
    "unresolved": (
        "import 的路径解析不了",
        "改对路径；只是注释或字符串里像 import 的写法，换个写法",
    ),
    "exports": (
        "导出了但别的文件没有用到",
        "只在本文件用的去掉 export；去掉之后本文件里也没人用的，连同定义一起删掉",
    ),
    "types": (
        "导出的类型别的文件没有用到",
        "只在本文件用的去掉 export；去掉之后没人用的类型一起删掉",
    ),
    "nsExports": ("命名空间里的导出没有被用到", "去掉 export"),
    "nsTypes": ("命名空间里的类型没有被用到", "去掉 export"),
    "enumMembers": ("枚举成员没有被用到", "删掉这个成员"),
    "namespaceMembers": ("命名空间成员没有被用到", "删掉这个成员"),
    "duplicates": (
        "同一个值有几个导出名",
        "只留一个名字，用的地方都改成它",
    ),
    "catalog": ("pnpm-workspace.yaml 的 catalog 里的项没有被用到", "从 catalog 删掉"),
    "catalogReferences": ("catalog: 引用的项在 pnpm-workspace.yaml 里没有", "补上或改对名字"),
    "subpaths": ("package.json 的子路径导出没有被用到", "删掉这个子路径"),
}

# knip.jsonc 里起放行作用的配置项（在哪一层都算：顶层、workspaces 下的各包）。
# 值是数组的，数组里每一项是一条放行；是对象的（rules、ignoreIssues），每个成员是一条
# （rules 里只有不是 "error" 的算）；别的值整个是一条。
EXEMPTION_KEYS = frozenset(
    {
        "entry",
        "ignore",
        "ignoreFiles",
        "ignoreDependencies",
        "ignoreBinaries",
        "ignoreUnresolved",
        "ignoreMembers",
        "ignoreWorkspaces",
        "ignoreIssues",
        "ignoreExportsUsedInFile",
        "rules",
    }
)

TOKEN = re.compile(
    r"""(?P<line_comment>//[^\n]*)"""
    r"""|(?P<block_comment>/\*.*?\*/)"""
    r"""|(?P<string>"(?:[^"\\\n]|\\.)*")"""
    r"""|(?P<punct>[{}\[\]:,])"""
    r"""|(?P<scalar>[^\s{}\[\]:,"/]+)"""
    r"""|(?P<space>\s+)""",
    re.DOTALL,
)


class Token:
    def __init__(self, kind: str, text: str, line: int, col: int, end_line: int) -> None:
        self.kind, self.text, self.line, self.col, self.end_line = kind, text, line, col, end_line
        # 紧挨在它前面的注释（中间没有别的记号、没有空行）。
        self.comments: list[Token] = []


def tokens_of(text: str) -> list[Token]:
    found: list[Token] = []
    pending: list[Token] = []
    position = 0
    while position < len(text):
        match = TOKEN.match(text, position)
        if match is None:
            raise ValueError(f"{CONFIG} 第 {text.count(chr(10), 0, position) + 1} 行读不懂")
        kind = match.lastgroup or ""
        value = match.group()
        line = text.count("\n", 0, position) + 1
        col = position - (text.rfind("\n", 0, position) + 1) + 1
        token = Token(kind, value, line, col, line + value.count("\n"))
        position = match.end()
        if kind == "space":
            continue
        if kind in ("line_comment", "block_comment"):
            # 和前面的注释之间隔了空行就不算连着。
            if pending and token.line > pending[-1].end_line + 1:
                pending = []
            pending.append(token)
            continue
        # 注释要一直连到这个记号的上一行（或同一行）。
        if pending and pending[-1].end_line >= token.line - 1:
            token.comments = pending
        pending = []
        found.append(token)
    return found


def reason_of(token: Token) -> str:
    text = " ".join(
        c.text.removeprefix("//").removeprefix("/*").removesuffix("*/") for c in token.comments
    )
    return text.strip()


def exemption_problems(text: str, path: str = CONFIG) -> list[str]:
    """`knip.jsonc` 里每一条放行（entry、ignore……数组里的每一项）都要有原因：
    紧挨在它上一行的、有内容的 `//` 注释，写明是谁在用、为什么 knip 看不到。
    数组只有一项、写在同一行时，注释写在属性名上一行也算；一行里写了几项的，除第一项外都没有原因。"""
    tokens = tokens_of(text)
    problems: list[str] = []
    index = 0

    def missing(key: str, item: Token) -> None:
        problems.append(
            f"{path}:{item.line}:{item.col}: 放行的 {key} 项 {item.text} 没有写原因。"
            "在它紧挨着的上一行写 // 注释（不能是空的），说明是谁在用它"
            "（Dockerfile、脚本、动态 import……）、为什么 knip 看不到；"
            "一个数组里的几项每项各写一行注释，一行里写了几项的拆成每行一项"
        )

    def value(key: str | None, key_token: Token | None) -> None:
        nonlocal index
        token = tokens[index]
        exempt = key in EXEMPTION_KEYS
        if token.text in ("[", "{"):
            closing = "]" if token.text == "[" else "}"
            index += 1
            first = True
            while tokens[index].text != closing:
                if tokens[index].text == ",":
                    index += 1
                    continue
                if token.text == "{":
                    member = tokens[index]
                    index += 2  # 属性名和冒号
                    if exempt:
                        target = tokens[index]
                        counted = key != "rules" or target.text != '"error"'
                        if counted and not covered(member, first, token, key_token):
                            missing(str(key), member)
                        skip()
                    else:
                        value(json.loads(member.text), member)
                else:
                    item = tokens[index]
                    if exempt and not covered(item, first, token, key_token):
                        missing(str(key), item)
                    skip()
                first = False
            index += 1
        else:
            if exempt and key_token is not None and not reason_of(key_token):
                missing(str(key), token)
            index += 1

    def covered(item: Token, first: bool, opening: Token, key_token: Token | None) -> bool:
        if reason_of(item):
            return True
        # 只有一项、和括号写在同一行：属性名上一行的注释说的就是它。
        return (
            first
            and item.line == opening.line
            and key_token is not None
            and bool(reason_of(key_token))
        )

    def skip() -> None:
        """跳过一个值（放行项本身的内容不再往里查）。"""
        nonlocal index
        depth = 0
        while True:
            text = tokens[index].text
            if text in ("[", "{"):
                depth += 1
            elif text in ("]", "}"):
                depth -= 1
            index += 1
            if depth == 0:
                return

    value(None, None)
    return problems


def report_problems(report: dict[str, object]) -> list[str]:
    """knip 的 JSON 报告（`--reporter json`）逐条写成「文件:行:列: 什么问题「名字」。怎么改」。"""
    problems = []
    issues = report.get("issues", [])
    assert isinstance(issues, list)
    for issue in issues:
        file = issue["file"]
        for kind, (what, fix) in FIXES.items():
            for item in issue.get(kind, []):
                # duplicates 是一组名字。
                entries = item if isinstance(item, list) else [item]
                names = "、".join(str(e["name"]) for e in entries)
                first = entries[0]
                where = f"{file}:{first.get('line', 1)}:{first.get('col', 1)}"
                if kind == "files":
                    problems.append(f"{where}: {what}。{fix}")
                else:
                    problems.append(f"{where}: {what}「{names}」。{fix}")
    return problems


def run(directory: Path) -> list[str]:
    problems = []
    config = directory / CONFIG
    if config.exists():
        problems += exemption_problems(config.read_text(encoding="utf-8"))
    done = subprocess.run(
        [
            "pnpm",
            "exec",
            "knip",
            "--no-progress",
            "--reporter",
            "json",
            "--directory",
            str(directory),
        ],
        cwd=REPO,
        capture_output=True,
        text=True,
    )
    # 有问题时 knip 退出码 1、报告照常在标准输出；别的退出码（配置写错、崩了）原样交出去。
    if done.returncode not in (0, 1):
        sys.stderr.write(done.stdout + done.stderr)
        raise SystemExit(done.returncode)
    problems += report_problems(json.loads(done.stdout))
    return problems


def main(argv: list[str]) -> int:
    directory = REPO
    if argv[:1] == ["--directory"] and len(argv) == 2:
        directory = Path(argv[1]).resolve()
    elif argv:
        sys.stderr.write("用法：check_knip.py [--directory 目录]\n")
        return 2
    problems = run(directory)
    for problem in problems:
        print(problem)
    if problems:
        print(
            f"\nknip：{len(problems)} 处问题"
            f"（配置和放行写法见 {CONFIG} 开头和 scripts/check_knip.py）"
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
