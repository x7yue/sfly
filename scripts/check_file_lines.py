#!/usr/bin/env python3
"""单个文件不超过 1000 行（`pnpm lint:lines`，#844）。

查的是仓库里（git 跟踪的）手写的文件，测试也算：按扩展名选（见 `CHECKED_SUFFIXES`），
跳过生成的代码（`GENERATED`：协议、API 客户端、数据库迁移由工具生成，改源头不改它们），
和按路径列出的几个不拆的文件（`EXCLUDED`，各写了原因）。
数据（json 用例表、性能报告）和锁文件不按扩展名选进来。

还没拆完的写在放行清单 `scripts/file-lines.allow` 里，一行一个：`文件 | 登记的行数 | 原因`。
检查卡这几条：
- 不在清单里的文件不许超过 1000 行；
- 清单里的文件不许超过登记的行数（只许变小）；
- 清单里的文件拆到 1000 行以内（或者删掉）了，这一行也要删掉；
- 清单的每一行都要写原因，同一个文件不许写两行。

有问题时逐条写出「文件: 什么问题。怎么改」，退出码 1；没有问题时不输出，退出码 0。
拆的时候按职责（源码）或主题（测试）拆成几个文件，不为了凑行数切，也不为了挪行数加一层只有一个调用方的抽象。

用法：`check_file_lines.py [--directory 目录]`（目录默认仓库顶层，测试用）。
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path, PurePosixPath

REPO = Path(__file__).resolve().parents[1]
LIMIT = 1000
ALLOW_FILE = "scripts/file-lines.allow"

# 手写文件的扩展名：代码、样式、SQL、TLA+ 模型，和文档。
CHECKED_SUFFIXES = frozenset(
    {
        ".ts",
        ".tsx",
        ".mts",
        ".cts",
        ".js",
        ".mjs",
        ".cjs",
        ".rs",
        ".py",
        ".sh",
        ".css",
        ".sql",
        ".tla",
        ".md",
        ".html",
    }
)

# 生成的代码所在的目录（相对仓库顶层）。
GENERATED = (
    # protobuf 生成的 TypeScript（`pnpm gen`）。
    "packages/proto/src/gen/",
    # 从 HTTP 契约生成的 API 客户端（`pnpm gen`）。
    "packages/client/src/generated/",
    # drizzle-kit 生成的数据库迁移和快照。
    "apps/server/drizzle/",
)

# 手写、但有意是一个文件的，不查（#844）。
EXCLUDED = {
    # SDK 参考：随 SDK 原样打进 sfly init 生成的 skill
    # （.agents/skills/sfly-node-dev/reference.md），要的就是一个文件；文档的结构归 #440。
    "docs/guide/sdk-reference.md",
    # 定稿的交互原型：单文件 HTML，PRODUCT.md、DESIGN-SYSTEM.md 按这个文件引用它，不再改。
    "docs/prototype/frontend-v2.html",
}


def checked_files(root: Path) -> list[str]:
    """git 跟踪的、要查的文件（相对 `root` 的路径）。"""
    listed = subprocess.run(
        ["git", "ls-files", "-z"], cwd=root, capture_output=True, check=True
    ).stdout.decode()
    return sorted(
        path
        for path in listed.split("\0")
        if path
        and PurePosixPath(path).suffix in CHECKED_SUFFIXES
        and not path.startswith(GENERATED)
        and path not in EXCLUDED
    )


def line_count(path: Path) -> int:
    with path.open("rb") as file:
        return sum(1 for _ in file)


def load_allow(root: Path) -> tuple[dict[str, int], list[str]]:
    """放行清单：文件 → 登记的行数；以及清单本身写得不对的地方。"""
    allowed: dict[str, int] = {}
    problems: list[str] = []
    file = root / ALLOW_FILE
    if not file.is_file():
        return allowed, problems
    for number, raw in enumerate(file.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        where = f"{ALLOW_FILE}:{number}"
        parts = [part.strip() for part in line.split("|")]
        if len(parts) != 3 or not parts[0] or not parts[1].isdigit():
            problems.append(f"{where}: 写法不对。一行一个：`文件 | 登记的行数 | 原因`")
            continue
        path, lines, reason = parts
        if not reason:
            problems.append(
                f"{where}: {path} 没有写原因。写明为什么还没拆（等哪个 PR、排在哪一批）"
            )
            continue
        if path in allowed:
            problems.append(f"{where}: {path} 写了两行。只留一行")
            continue
        allowed[path] = int(lines)
    return allowed, problems


def problems_in(root: Path) -> list[str]:
    allowed, problems = load_allow(root)
    # 符号链接不算（指向的那个文件自己会被查）：例如 SDK 里的 skill 文件链到 docs/guide 下的原文。
    counts = {
        path: line_count(root / path)
        for path in checked_files(root)
        if (root / path).is_file() and not (root / path).is_symlink()
    }
    for path, lines in sorted(counts.items(), key=lambda item: (-item[1], item[0])):
        registered = allowed.get(path)
        if registered is None:
            if lines > LIMIT:
                problems.append(
                    f"{path}: {lines} 行，超过 {LIMIT} 行的上限。"
                    "按职责（源码）或主题（测试）拆成几个文件，不为凑行数切"
                )
        elif lines > registered:
            problems.append(
                f"{path}: {lines} 行，比放行清单里登记的 {registered} 行还多。"
                f"没拆完的文件只许变小：把加的东西挪到别的文件，或者先拆它"
            )
    for path in sorted(allowed):
        now = counts.get(path)
        if now is None:
            problems.append(f"{ALLOW_FILE}: {path} 已经不在了（或者不查它）。删掉这一行")
        elif now <= LIMIT:
            problems.append(
                f"{ALLOW_FILE}: {path} 现在 {now} 行，已经在 {LIMIT} 行以内。删掉这一行"
            )
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--directory", type=Path, default=REPO)
    args = parser.parse_args(argv)
    problems = problems_in(args.directory)
    for problem in problems:
        print(problem)
    if problems:
        print(f"lint:lines：{len(problems)} 处问题（规则见 scripts/check_file_lines.py 开头）")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
