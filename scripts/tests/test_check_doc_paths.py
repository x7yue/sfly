"""文档里的反引号路径（#1151）：`./` 开头按仓库根核对，顶层目录改过名、删掉了、
大小写写错都会报。用的是 test_check_doc_references.py 的临时仓库。"""

from __future__ import annotations

import importlib.util
import os
import subprocess
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location(
    "test_check_doc_references", Path(__file__).with_name("test_check_doc_references.py")
)
assert _spec is not None and _spec.loader is not None
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)
check, git, put = base.check, base.git, base.put


def head(repo: Path) -> str:
    """当前提交的短号：用例要确认提示里写的是哪个提交。"""
    done = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "--short", "HEAD"],
        env=base.ENV,
        capture_output=True,
        text=True,
        check=True,
    )
    return done.stdout.strip()


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    root: Path = base.make_repo(tmp_path)
    return root


# —— 反引号里的仓库路径 ——


def test_backticked_path_that_exists_passes(repo: Path) -> None:
    put(repo, {"README.md": "引擎在 `apps/server/src/engine/engine.ts`，目录 `agent/src/`。\n"})

    assert check(repo).returncode == 0


def test_backticked_path_that_does_not_exist_fails_with_file_line_and_how_to_fix(
    repo: Path,
) -> None:
    put(repo, {"docs/guide/notes.md": "# 笔记\n\n第一行\n见 `apps/server/src/engine/nope.ts`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "docs/guide/notes.md:4" in result.stderr
    assert "apps/server/src/engine/nope.ts" in result.stderr
    assert "scripts/doc-references.allow" in result.stderr


def test_missing_path_suggests_a_tracked_file_with_the_same_name(repo: Path) -> None:
    put(repo, {"README.md": "引擎在 `apps/server/src/engine.ts`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "apps/server/src/engine/engine.ts" in result.stderr


def test_missing_path_suggests_the_new_name_after_a_rename(repo: Path) -> None:
    put(repo, {"agent/src/old_name.rs": "// x\n"})
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "add")
    git(repo, "mv", "agent/src/old_name.rs", "agent/src/new_name.rs")
    git(repo, "commit", "-m", "rename")
    put(repo, {"README.md": "见 `agent/src/old_name.rs`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "agent/src/new_name.rs" in result.stderr


def test_runtime_paths_that_do_not_start_with_a_repo_top_level_name_are_not_checked(
    repo: Path,
) -> None:
    put(
        repo,
        {
            "README.md": (
                "节点读 `task.json`，写 `out/result.json`，Agent 在 `~/.sfly/agent/`，"
                "日志在 `/var/log/sfly.log`，目录 `std/` 以外的 `node.py`。\n"
            )
        },
    )

    assert check(repo).returncode == 0


def test_paths_that_start_with_a_dot_slash_are_checked_after_the_dot(repo: Path) -> None:
    put(repo, {"README.md": "语义在 `./docs/SEMANTICS.md`，代码在 `./agent/src/logs.rs:3`。\n"})

    assert check(repo).returncode == 0


def test_a_dot_slash_path_that_does_not_exist_fails(repo: Path) -> None:
    put(repo, {"README.md": "看 `./docs/GONE.md`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "README.md:1: 引用的路径 ./docs/GONE.md 不存在。" in result.stderr


def test_a_dot_slash_runtime_path_is_not_checked(repo: Path) -> None:
    put(repo, {"README.md": "数据目录空着时用 `./data`，缓存写在 `./.cache/sfly`。\n"})

    assert check(repo).returncode == 0


def test_a_top_level_directory_that_was_renamed_fails_and_says_where_it_went(repo: Path) -> None:
    put(repo, {"evals/assistant/README.md": "# 评测\n"})
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "add")
    git(repo, "mv", "evals", "tools")
    git(repo, "commit", "-m", "rename")
    put(repo, {"README.md": "评测见 `evals/assistant/README.md`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "引用的路径 evals/assistant/README.md 不存在：顶层目录已经不在。" in result.stderr
    assert "改名为 tools/assistant/README.md" in result.stderr


def test_a_top_level_directory_that_was_deleted_fails_and_names_the_commit(repo: Path) -> None:
    put(repo, {"evals/assistant/README.md": "# 评测\n"})
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "add")
    git(repo, "rm", "-r", "--quiet", "evals")
    git(repo, "commit", "-m", "drop")
    put(repo, {"README.md": "评测见 `evals/assistant/README.md`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "引用的路径 evals/assistant/README.md 不存在：顶层目录已经不在。" in result.stderr
    assert f"在 {head(repo)} 删除了" in result.stderr


def test_a_deleted_top_level_directory_still_names_the_commit_for_a_file_it_never_had(
    repo: Path,
) -> None:
    put(repo, {"evals/assistant/README.md": "# 评测\n"})
    git(repo, "add", "-A")
    git(repo, "commit", "-m", "add")
    git(repo, "rm", "-r", "--quiet", "evals")
    git(repo, "commit", "-m", "drop")
    put(repo, {"README.md": "见 `evals/other/nope.md`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "引用的路径 evals/other/nope.md 不存在：顶层目录已经不在。" in result.stderr
    assert f"顶层目录 evals 在 {head(repo)} 删除了。" in result.stderr


def test_a_top_level_name_in_the_wrong_case_fails_and_shows_the_right_one(repo: Path) -> None:
    put(repo, {"README.md": "引擎在 `Apps/server/src/engine/engine.ts`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert (
        "引用的路径 Apps/server/src/engine/engine.ts 不存在：顶层名字大小写不对。" in result.stderr
    )
    assert "是不是 apps/server/src/engine/engine.ts？" in result.stderr


def test_wildcards_and_placeholders_are_not_checked(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": (
                "`docs/guide/*.md`、`docs/<页面>.md`、`apps/{web,server}/src`、"
                "`docs/perf/X.Y.Z/`、`agent/src/…`、`agent/src/...`、`agent/src/x?.rs`。\n"
            )
        },
    )

    assert check(repo).returncode == 0


def test_line_number_and_symbol_suffixes_are_ignored_but_the_path_is_still_checked(
    repo: Path,
) -> None:
    put(repo, {"README.md": "`apps/server/src/engine/engine.ts:12-30`、`agent/src/logs.rs#run`\n"})
    assert check(repo).returncode == 0

    put(repo, {"README.md": "`apps/server/src/engine/gone.ts:12`\n"})
    result = check(repo)

    assert result.returncode == 1
    assert "apps/server/src/engine/gone.ts:12" in result.stderr


def test_paths_that_git_ignores_are_build_output_and_not_checked(repo: Path) -> None:
    put(repo, {"README.md": "产物在 `apps/server/dist/client`、`apps/web/dist/`、`out/server`。\n"})

    assert check(repo).returncode == 0


def test_code_blocks_and_spans_with_spaces_are_not_checked(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": (
                "```text\napps/server/src/engine/gone.ts\n`agent/src/gone.rs`\n```\n\n"
                "命令 `pnpm test apps/server/src/engine/gone.ts`。\n"
            )
        },
    )

    assert check(repo).returncode == 0


def test_adr_and_research_keep_their_old_names(repo: Path) -> None:
    put(
        repo,
        {
            "docs/adr/0001-first.md": (
                "见 `apps/server/src/removed.ts`，docs/SEMANTICS.md §9.9，[x](gone.md)\n"
            ),
            "docs/research/survey.md": "见 `agent/src/removed.rs`\n",
        },
    )

    assert check(repo).returncode == 0


def test_a_markdown_file_that_is_a_symlink_is_not_reported_twice(repo: Path) -> None:
    put(repo, {"docs/guide/page.md": "见 `apps/server/src/engine/nope.ts`。\n"})
    (repo / "agent" / "src").mkdir(parents=True, exist_ok=True)
    os.symlink("../../docs/guide/page.md", repo / "agent" / "src" / "copy.md")

    result = check(repo)

    assert result.returncode == 1
    assert result.stderr.count("apps/server/src/engine/nope.ts 不存在") == 1


def test_a_new_file_that_is_not_added_yet_counts_for_paths_and_references(repo: Path) -> None:
    git(repo, "add", "-A")
    put(
        repo,
        {
            "agent/src/fresh.rs": "// docs/SEMANTICS.md §4.1\n",
            "README.md": "见 `agent/src/fresh.rs`。\n",
        },
    )
    assert check(repo, stage=False).returncode == 0

    put(repo, {"agent/src/fresh.rs": "// docs/SEMANTICS.md §4.9\n"})
    result = check(repo, stage=False)

    assert result.returncode == 1
    assert "agent/src/fresh.rs:1" in result.stderr
