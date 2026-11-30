#!/usr/bin/env python3
"""没人用的文件、依赖和多余的导出（`pnpm lint:knip`，#431）：跑 knip，逐条写出位置和怎么改。

knip 从各包的入口（package.json 的 scripts、exports，vitest、playwright 的配置）
顺着 import 找用到的东西，报出没被用到的文件、依赖、导出，没写进 package.json 的依赖、命令
和解析不了的 import，以及同一个值的两个导出名。
配置在仓库顶层的 `knip.jsonc`。

放行（确实要留着、knip 又看不到谁在用的）：写进 `knip.jsonc`，
**上一行写注释说明是谁在用它**（这里检查）：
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
        "可选的 peer 依赖没有被用到",
        "从 package.json 删掉",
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

# 放行的配置项：上一行要有注释。
EXEMPTION_KEY = re.compile(
    r'^\s*"(entry|ignore|ignoreFiles|ignoreDependencies|ignoreBinaries|ignoreUnresolved)"\s*:'
)


def exemption_problems(text: str, path: str = CONFIG) -> list[str]:
    """`knip.jsonc` 里放行的配置项（entry、ignore……）上一行要有注释，写明是谁在用、为什么留。"""
    problems = []
    lines = text.splitlines()
    for number, line in enumerate(lines, start=1):
        key = EXEMPTION_KEY.match(line)
        if key is None:
            continue
        above = lines[number - 2].strip() if number > 1 else ""
        if not above.startswith("//"):
            problems.append(
                f"{path}:{number}:1: 放行的 {key.group(1)} 没有写原因。"
                "在它上一行写 // 注释，说明是谁在用它（Dockerfile、脚本、动态 import……）、"
                "为什么 knip 看不到"
            )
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
