#!/usr/bin/env python3
"""单个文件不超过 1000 行（`pnpm lint:lines`，#844）。

查的是仓库里（git 跟踪的）手写的代码，测试也算：按扩展名选（见 `CODE_SUFFIXES`），
跳过生成的代码（`GENERATED`：协议、API 客户端、数据库迁移由工具生成，改源头不改它们）。
数据（json 用例表、性能报告）、锁文件、文档不按扩展名选进来，不查。

超过的逐个写出「文件: N 行」和怎么改，退出码 1；都没超时不输出，退出码 0。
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

# 手写代码的扩展名。
CODE_SUFFIXES = frozenset(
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


def code_files(root: Path) -> list[str]:
    """git 跟踪的、要查的文件（相对 `root` 的路径）。"""
    listed = subprocess.run(
        ["git", "ls-files", "-z"], cwd=root, capture_output=True, check=True
    ).stdout.decode()
    return sorted(
        path
        for path in listed.split("\0")
        if path and PurePosixPath(path).suffix in CODE_SUFFIXES and not path.startswith(GENERATED)
    )


def line_count(path: Path) -> int:
    with path.open("rb") as file:
        return sum(1 for _ in file)


def too_long(root: Path) -> list[tuple[str, int]]:
    """超过上限的文件和行数，最长的在前。"""
    found = []
    for path in code_files(root):
        file = root / path
        if not file.is_file():  # 已经删掉、还没提交的
            continue
        lines = line_count(file)
        if lines > LIMIT:
            found.append((path, lines))
    return sorted(found, key=lambda item: (-item[1], item[0]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--directory", type=Path, default=REPO)
    args = parser.parse_args(argv)
    found = too_long(args.directory)
    for path, lines in found:
        print(
            f"{path}: {lines} 行，超过 {LIMIT} 行的上限。"
            "按职责（源码）或主题（测试）拆成几个文件，不为凑行数切"
        )
    if found:
        print(
            f"lint:lines：{len(found)} 个文件超过 {LIMIT} 行"
            "（规则见 scripts/check_file_lines.py 开头）"
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
