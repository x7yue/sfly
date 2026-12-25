"""推送前钩子（.githooks/pre-push）的分支名检查：推送的目标引用（remote_ref）要用约定的前缀。

团队成员都在名叫 cindy/<名字> 的本地分支上推送：`git push origin HEAD:<前缀>/<描述>`，
钩子看的是目标引用，不是本地分支名。
允许的前缀由 docs/agents/branching-and-release.md「分支命名」表的第一列定义，
钩子读这张表（不另写一份），另加 main 和 dev。
钩子后面的检查（依赖、生成代码、lint、类型检查）这里不跑：临时仓库里没有 node_modules，
通过分支名检查的推送会在「还没装依赖」那一步停下，以此区分「分支名通过」和「分支名被拒绝」。"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
HOOK = ".githooks/pre-push"
DOC = "docs/agents/branching-and-release.md"
ZERO = "0" * 40
SHA = "1" * 40
PASSED = "还没装依赖"  # 钩子里分支名检查之后的第一个检查，临时仓库里一定在这里停下。
REJECTED = "不合约定的前缀"
UNREADABLE = "读不懂"


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    subprocess.run(["git", "init", "-q", "-b", "main", str(tmp_path)], check=True, env=env)
    for rel in (HOOK, DOC):
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / rel, tmp_path / rel)
    return tmp_path


def push(
    repo: Path, *refs: str, local: str = "refs/heads/cindy/work"
) -> subprocess.CompletedProcess[str]:
    """按 git 给钩子的格式喂标准输入：`<本地引用> <本地提交> <远端引用> <远端提交>`。"""
    lines = "".join(f"{local} {SHA} {ref} {ZERO}\n" for ref in refs)
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    return subprocess.run(
        ["bash", str(repo / HOOK), "origin", "git@example.com:x/y.git"],
        input=lines,
        capture_output=True,
        text=True,
        cwd=repo,
        env=env,
    )


def table_rows(text: str) -> list[list[str]]:
    """「分支命名」一节里每个表格行的各列（去掉首尾空白）。按 | 切列，和钩子读表的办法不同。"""
    section = text.split("## 分支命名", 1)[1].split("\n## ", 1)[0]
    rows = []
    for line in section.splitlines():
        if line.strip().startswith("|"):
            rows.append([cell.strip() for cell in line.strip().strip("|").split("|")])
    return rows


def table_prefixes(text: str) -> list[str]:
    """表里每个数据行的前缀（第一列 `前缀/…` 的 `前缀/`）：跳过表头（第一列没有反引号）和分隔行。"""
    prefixes = []
    for cells in table_rows(text)[1:]:
        if set(cells[0]) <= set(":-"):
            continue
        assert cells[0].startswith("`") and cells[0].endswith("`"), cells
        prefixes.append(cells[0].strip("`").split("/", 1)[0] + "/")
    return prefixes


def prefixes_the_hook_reads(repo: Path) -> list[str]:
    """推一个一定不合约定的分支名，从报错「允许的前缀：…，另外 main 和 dev」里取出前缀。"""
    result = push(repo, "refs/heads/zzz-never-allowed")
    assert result.returncode == 1, result.stderr
    match = re.search(r"允许的前缀：(.*?)，另外 main 和 dev", result.stderr)
    assert match, result.stderr
    return match.group(1).split()


def doc_with_rows(*rows: str) -> str:
    return (
        "# 分支、PR 与发版\n\n## 分支命名\n\n"
        "| 前缀 | 用途 |\n|---|---|\n" + "\n".join(rows) + "\n\n## 下一节\n\n| 不是 | 分支命名 |\n"
    )


def test_the_hook_reads_every_row_of_the_real_table(repo: Path) -> None:
    text = (ROOT / DOC).read_text(encoding="utf-8")
    expected = table_prefixes(text)
    data_rows = [c for c in table_rows(text)[1:] if not set(c[0]) <= set(":-")]

    read = prefixes_the_hook_reads(repo)

    assert len(expected) == len(data_rows) >= 6
    assert len(read) == len(data_rows), f"表有 {len(data_rows)} 个数据行，钩子只读到 {read}"
    assert read == expected


@pytest.mark.parametrize(
    ("rows", "expected"),
    [
        (["| `fix/<描述>` | 修复 |", "| `chore/<描述>` | 工具链 |"], ["fix/", "chore/"]),
        # 对齐表格时补的空白：单元格里、行首缩进、竖线两边不留空格。
        (
            ["|   `fix/<描述>`    |   修复   |", "  | `chore/<描述>`\t| 工具链 |"],
            ["fix/", "chore/"],
        ),
        (["|`fix/<描述>`|修复|", "|  `chore/<描述>`  |"], ["fix/", "chore/"]),
        # 前缀里有连字符和数字；分隔行带对齐冒号。
        (["| `hot-fix/<描述>` | 紧急 |", "| `v2/<描述>` | 第二版 |"], ["hot-fix/", "v2/"]),
        (["| `fix/x` | 修复 |", "| `release/X.Y.Z` | 发版 |"], ["fix/", "release/"]),
    ],
    ids=["plain", "padding", "no-spaces", "hyphen-digit", "dotted-description"],
)
def test_the_hook_tolerates_how_the_table_is_formatted(
    repo: Path, rows: list[str], expected: list[str]
) -> None:
    (repo / DOC).write_text(doc_with_rows(*rows), encoding="utf-8")

    assert prefixes_the_hook_reads(repo) == expected
    assert REJECTED not in push(repo, f"refs/heads/{expected[0]}x").stderr


def test_the_header_and_an_aligned_separator_row_are_not_prefixes(repo: Path) -> None:
    doc = "## 分支命名\n\n| 前缀      | 用途 |\n| :-------- | ---: |\n| `fix/x` | 修复 |\n"
    (repo / DOC).write_text(doc, encoding="utf-8")

    assert prefixes_the_hook_reads(repo) == ["fix/"]


@pytest.mark.parametrize(
    "row",
    [
        "| `fix/<描述>` 或 `chore/<描述>` | 两个前缀写在一格 |",
        "| **`fix/<描述>`** | 加粗的前缀 |",
        "| fix/<描述> | 没有反引号 |",
        "| `Fix/<描述>` | 大写 |",
        "| `fix` | 没有斜杠 |",
    ],
    ids=["two-prefixes", "bold", "no-backticks", "uppercase", "no-slash"],
)
def test_a_row_the_hook_cannot_read_is_reported_and_stops_the_push(repo: Path, row: str) -> None:
    (repo / DOC).write_text(
        doc_with_rows("| `chore/<描述>` | 工具链 |", row, "| `fix/<描述>` | 修复 |"),
        encoding="utf-8",
    )

    result = push(repo, "refs/heads/chore/x")

    assert result.returncode == 1
    assert UNREADABLE in result.stderr
    assert row in result.stderr
    assert DOC in result.stderr
    assert "--no-verify" in result.stderr
    assert PASSED not in result.stderr
    assert REJECTED not in result.stderr


def test_an_unreadable_row_does_not_block_pushing_a_tag(repo: Path) -> None:
    (repo / DOC).write_text(doc_with_rows("| **`fix/x`** | 加粗 |"), encoding="utf-8")

    result = push(repo, "refs/tags/v0.6.0")

    assert (result.returncode, result.stderr) == (0, "")


@pytest.mark.parametrize(
    "branch",
    [
        "spec/430-small-checks",
        "impl/small-checks",
        "design/branch-names",
        "fix/430-typo",
        "chore/small-checks",
        "release/0.6.0",
        "release/0.6.0+beta.1",
        "release/std-0.2.0",
        "main",
        "dev",
    ],
)
def test_branch_names_with_an_agreed_prefix_pass(repo: Path, branch: str) -> None:
    result = push(repo, f"refs/heads/{branch}")

    assert REJECTED not in result.stderr
    assert PASSED in result.stderr


def test_pushing_from_a_cindy_branch_to_an_agreed_name_is_fine(repo: Path) -> None:
    # 本地分支叫 cindy/x，推到 chore/x：看的是目标引用。
    result = push(repo, "refs/heads/chore/x", local="refs/heads/cindy/x")

    assert REJECTED not in result.stderr
    assert PASSED in result.stderr


@pytest.mark.parametrize(
    "branch",
    [
        "cindy/optimistic-dijkstra",  # 推送时没有改名：git push origin HEAD
        "docs/typo",
        "feature",
        "Chore/small-checks",
        "chore/",
        "hotfix/x",
        "main2",
        "dev-x",
        "release",
    ],
)
def test_branch_names_without_an_agreed_prefix_are_rejected(repo: Path, branch: str) -> None:
    result = push(repo, f"refs/heads/{branch}")

    assert result.returncode == 1
    assert REJECTED in result.stderr
    assert f"分支名 {branch} " in result.stderr
    # 报错里列出允许的前缀和改法。
    for prefix in table_prefixes((ROOT / DOC).read_text(encoding="utf-8")):
        assert prefix in result.stderr
    assert "main" in result.stderr
    assert "dev" in result.stderr
    assert "git push -u origin HEAD:<前缀>/<描述>" in result.stderr
    assert "--no-verify" in result.stderr
    assert PASSED not in result.stderr


def test_every_bad_name_of_one_push_is_reported(repo: Path) -> None:
    result = push(repo, "refs/heads/cindy/a", "refs/heads/chore/ok", "refs/heads/docs/b")

    assert result.returncode == 1
    assert "分支名 cindy/a " in result.stderr
    assert "分支名 docs/b " in result.stderr
    assert "分支名 chore/ok " not in result.stderr


def test_tags_and_deleting_a_remote_branch_are_skipped(repo: Path) -> None:
    tag = push(repo, "refs/tags/v0.6.0")
    delete = subprocess.run(
        ["bash", str(repo / HOOK), "origin", "url"],
        input=f"(delete) {ZERO} refs/heads/cindy/old {SHA}\n",
        capture_output=True,
        text=True,
        cwd=repo,
        env={k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
    )

    assert (tag.returncode, tag.stderr) == (0, "")
    assert (delete.returncode, delete.stderr) == (0, "")


def test_only_branches_have_names_to_check(repo: Path) -> None:
    result = push(repo, "refs/notes/commits")

    assert REJECTED not in result.stderr


def test_the_prefixes_come_from_the_doc_table(repo: Path) -> None:
    doc = repo / DOC
    text = doc.read_text(encoding="utf-8")
    doc.write_text(
        text.replace("| `chore/<描述>` |", "| `hotfix/<描述>` | 紧急修复 |\n| `chore/<描述>` |"),
        encoding="utf-8",
    )

    assert REJECTED not in push(repo, "refs/heads/hotfix/x").stderr

    doc.write_text(text.replace("| `chore/<描述>` |", "| `deleted/<描述>` |"), encoding="utf-8")

    assert REJECTED in push(repo, "refs/heads/chore/x").stderr


def test_an_unreadable_table_stops_the_push_instead_of_letting_everything_through(
    repo: Path,
) -> None:
    (repo / DOC).write_text("# 分支、PR 与发版\n\n## 分支命名\n\n没有表格了。\n", encoding="utf-8")

    result = push(repo, "refs/heads/chore/x")

    assert result.returncode == 1
    assert DOC in result.stderr
    assert "分支命名" in result.stderr
    assert PASSED not in result.stderr


def test_a_missing_table_file_says_so_instead_of_exiting_silently(repo: Path) -> None:
    (repo / DOC).unlink()

    result = push(repo, "refs/heads/chore/x")

    assert result.returncode == 1
    assert DOC in result.stderr
    assert PASSED not in result.stderr


def _write_fake_node(bin_dir: Path, version: str, log_file: Path | None = None) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    node = bin_dir / "node"
    log_line = f'printf "node({version}) %s\\n" "$*" >> "{log_file}"\n' if log_file else ""
    node.write_text(
        "#!/usr/bin/env bash\n"
        "set -euo pipefail\n"
        f"{log_line}"
        'if [[ "${1:-}" == "-p" && "${2:-}" == "process.versions.node" ]]; then\n'
        f'  printf "%s\\n" "{version}"\n'
        "  exit 0\n"
        "fi\n"
        'if [[ "${1:-}" == "-e" ]]; then\n'
        "  python3 -c 'import json, sys; p = json.load(open(sys.argv[1])); "
        'sys.exit(0 if isinstance(p.get("scripts", {}).get("test"), str) '
        'and p["scripts"]["test"].strip() else 1)\' "${3}"\n'
        "  exit $?\n"
        "fi\n"
        "exit 0\n",
        encoding="utf-8",
    )
    node.chmod(0o755)
    return node


def _write_recorder(bin_dir: Path, name: str, log_file: Path) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    cmd = bin_dir / name
    cmd.write_text(
        "#!/usr/bin/env bash\n"
        "set -euo pipefail\n"
        f"ver=$(node -p process.versions.node)\n"
        f'printf "{name} %s [node=%s]\\n" "$*" "$ver" >> "{log_file}"\n',
        encoding="utf-8",
    )
    cmd.chmod(0o755)
    return cmd


def _prepare_runnable_repo(repo: Path, tmp_path: Path) -> tuple[Path, Path, dict[str, str]]:
    """准备带锁文件、桩命令和初始 origin/dev 提交的仓库，用于测 Node 切换与定向快检。"""
    base_env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    git_env = {
        **base_env,
        "GIT_AUTHOR_NAME": "test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    (repo / ".node-version").write_text("26\n", encoding="utf-8")
    (repo / "pnpm-lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
    (repo / "node_modules/.pnpm").mkdir(parents=True, exist_ok=True)
    (repo / "node_modules/.pnpm/lock.yaml").write_text("lockfileVersion: '9.0'\n", encoding="utf-8")
    (repo / "std/tests").mkdir(parents=True, exist_ok=True)
    (repo / "std/tests/test_package.py").write_text(
        "def test_ok(): assert True\n", encoding="utf-8"
    )
    (repo / "packages/schema").mkdir(parents=True, exist_ok=True)
    (repo / "packages/schema/package.json").write_text(
        '{"name": "@sfly/schema", "scripts": {"test": "vitest run"}}\n', encoding="utf-8"
    )
    (repo / "packages/proto").mkdir(parents=True, exist_ok=True)
    (repo / "packages/proto/package.json").write_text(
        '{"name": "@sfly/proto", "scripts": {"typecheck": "tsc -p ."}}\n', encoding="utf-8"
    )
    (repo / "README.md").write_text("base\n", encoding="utf-8")

    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=git_env)
    subprocess.run(["git", "commit", "-q", "-m", "base"], cwd=repo, check=True, env=git_env)
    subprocess.run(
        ["git", "update-ref", "refs/remotes/origin/dev", "HEAD"], cwd=repo, check=True, env=git_env
    )

    log_file = tmp_path / "invocations.log"
    fake_bin = tmp_path / "bin"
    _write_recorder(fake_bin, "pnpm", log_file)
    _write_recorder(fake_bin, "uv", log_file)

    fake_home = tmp_path / "home"
    fake_home.mkdir(exist_ok=True)
    env = {
        **base_env,
        "HOME": str(fake_home),
        "NVM_DIR": str(fake_home / ".nvm"),
        "FNM_DIR": str(fake_home / ".local/share/fnm"),
        "VOLTA_HOME": str(fake_home / ".volta"),
        "SFLY_PRE_PUSH_BREW_PREFIXES": "",
        "PATH": f"{fake_bin}:/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
    }
    return fake_bin, log_file, env


def _run_hook(
    repo: Path, env: dict[str, str], remote_ref: str = "refs/heads/chore/test"
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(repo / HOOK), "origin", "git@example.com:x/y.git"],
        input=f"{remote_ref} {SHA} {remote_ref} {ZERO}\n",
        capture_output=True,
        text=True,
        cwd=repo,
        env=env,
    )


@pytest.mark.parametrize(
    ("source", "rel_bin"),
    [
        ("nvm", ".nvm/versions/node/v26.13.1/bin"),
        ("fnm", ".local/share/fnm/node-versions/v26.10.0/installation/bin"),
        ("volta", ".volta/tools/image/node/26.9.0/bin"),
    ],
)
def test_auto_switches_node_when_path_has_older_version(
    repo: Path, tmp_path: Path, source: str, rel_bin: str
) -> None:
    fake_bin, log_file, env = _prepare_runnable_repo(repo, tmp_path)
    _write_fake_node(fake_bin, "24.16.0")
    target_bin = Path(env["HOME"]) / rel_bin
    _write_fake_node(target_bin, "26.13.1")

    result = _run_hook(repo, env)

    assert result.returncode == 0, f"{source}: {result.stderr}"
    assert "已自动切换到 26.13.1" in result.stderr
    log = log_file.read_text(encoding="utf-8")
    assert "pnpm gen:check [node=26.13.1]" in log
    assert "pnpm lint [node=26.13.1]" in log
    assert "pnpm typecheck [node=26.13.1]" in log


def test_auto_switches_node_from_homebrew_prefix(repo: Path, tmp_path: Path) -> None:
    fake_bin, log_file, env = _prepare_runnable_repo(repo, tmp_path)
    _write_fake_node(fake_bin, "24.16.0")
    brew_prefix = tmp_path / "brew"
    _write_fake_node(brew_prefix / "opt/node@26/bin", "26.5.0")
    env["SFLY_PRE_PUSH_BREW_PREFIXES"] = str(brew_prefix)

    result = _run_hook(repo, env)

    assert result.returncode == 0, result.stderr
    assert "已自动切换到 26.5.0" in result.stderr
    assert "pnpm gen:check [node=26.5.0]" in log_file.read_text(encoding="utf-8")


def test_errors_when_no_satisfying_node_is_installed(repo: Path, tmp_path: Path) -> None:
    fake_bin, _log_file, env = _prepare_runnable_repo(repo, tmp_path)
    _write_fake_node(fake_bin, "24.16.0")
    # nvm 里只有更低版本
    _write_fake_node(Path(env["HOME"]) / ".nvm/versions/node/v22.17.0/bin", "22.17.0")

    result = _run_hook(repo, env)

    assert result.returncode == 1
    assert "需要 Node 26" in result.stderr
    assert "未找到达标版本" in result.stderr


@pytest.mark.parametrize(
    ("changed_file", "expected_cmds", "unexpected_cmds"),
    [
        (
            "docs/guide/standard-nodes.md",
            ["uv run --locked pytest std/tests/test_package.py"],
            ["pnpm --filter"],
        ),
        (
            "std/src/sfly_std/shell.py",
            ["uv run --locked pytest std/tests/test_package.py"],
            ["pnpm --filter"],
        ),
        (
            "packages/schema/src/index.ts",
            ["pnpm --filter ./packages/schema test"],
            ["std/tests/test_package.py", "./packages/proto"],
        ),
        (
            "packages/proto/src/index.ts",
            [],
            ["std/tests/test_package.py", "pnpm --filter ./packages/proto test"],
        ),
        (
            "README.md",
            [],
            ["std/tests/test_package.py", "pnpm --filter"],
        ),
    ],
    ids=["docs", "std", "packages-with-test", "packages-without-test", "unrelated"],
)
def test_targeted_fast_checks_match_changed_paths(
    repo: Path,
    tmp_path: Path,
    changed_file: str,
    expected_cmds: list[str],
    unexpected_cmds: list[str],
) -> None:
    fake_bin, log_file, env = _prepare_runnable_repo(repo, tmp_path)
    _write_fake_node(fake_bin, "26.13.1")
    git_env = {
        **env,
        "GIT_AUTHOR_NAME": "test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    target = repo / changed_file
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("changed\n", encoding="utf-8")
    subprocess.run(["git", "add", changed_file], cwd=repo, check=True, env=git_env)
    subprocess.run(["git", "commit", "-q", "-m", "change"], cwd=repo, check=True, env=git_env)

    result = _run_hook(repo, env)

    assert result.returncode == 0, result.stderr
    log = log_file.read_text(encoding="utf-8")
    for cmd in expected_cmds:
        assert cmd in log, f"缺少定向快检：{cmd}\n实际调用：\n{log}"
    for cmd in unexpected_cmds:
        assert cmd not in log, f"不应运行：{cmd}\n实际调用：\n{log}"


def _setup_spec_branch_repo(repo: Path, tmp_path: Path) -> tuple[Path, dict[str, str]]:
    """构造 origin/dev -> origin/spec/foo（改了 packages/schema）-> 当前提交（仅改 apps/web）。"""
    fake_bin, log_file, env = _prepare_runnable_repo(repo, tmp_path)
    _write_fake_node(fake_bin, "26.13.1")
    git_env = {
        **env,
        "GIT_AUTHOR_NAME": "test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    schema_file = repo / "packages/schema/src/index.ts"
    schema_file.parent.mkdir(parents=True, exist_ok=True)
    schema_file.write_text("export const v = 1;\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=git_env)
    subprocess.run(["git", "commit", "-q", "-m", "spec change"], cwd=repo, check=True, env=git_env)
    subprocess.run(
        ["git", "update-ref", "refs/remotes/origin/spec/foo", "HEAD"],
        cwd=repo,
        check=True,
        env=git_env,
    )
    web_file = repo / "apps/web/src/App.tsx"
    web_file.parent.mkdir(parents=True, exist_ok=True)
    web_file.write_text("export const App = () => null;\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=git_env)
    subprocess.run(
        ["git", "commit", "-q", "-m", "sub web change"], cwd=repo, check=True, env=git_env
    )
    return log_file, env


def test_detect_diff_base_picks_origin_spec_for_child_branch(repo: Path, tmp_path: Path) -> None:
    log_file, env = _setup_spec_branch_repo(repo, tmp_path)
    # 子分支顺带改一份文档，借定向快检日志正面确认选到的基准正是 origin/spec/foo，
    # 同时跳过 schema 单测。
    git_env = {
        **env,
        "GIT_AUTHOR_NAME": "test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    doc_file = repo / "docs/guide/sub.md"
    doc_file.parent.mkdir(parents=True, exist_ok=True)
    doc_file.write_text("sub doc\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=git_env)
    subprocess.run(["git", "commit", "-q", "-m", "sub doc"], cwd=repo, check=True, env=git_env)

    result = _run_hook(repo, env, remote_ref="refs/heads/impl/sub")

    assert result.returncode == 0, result.stderr
    assert "基准 origin/spec/foo" in result.stderr
    log = log_file.read_text(encoding="utf-8")
    assert "uv run --locked pytest std/tests/test_package.py" in log
    assert "pnpm --filter ./packages/schema test" not in log


def test_detect_diff_base_excludes_pushed_spec_branch_itself(repo: Path, tmp_path: Path) -> None:
    log_file, env = _setup_spec_branch_repo(repo, tmp_path)

    # 直接推 spec/foo 自身时，绝不能拿 origin/spec/foo 当基准而漏掉相对 origin/dev 的 schema 改动。
    result = _run_hook(repo, env, remote_ref="refs/heads/spec/foo")

    assert result.returncode == 0, result.stderr
    assert "基准 origin/dev" in result.stderr
    log = log_file.read_text(encoding="utf-8")
    assert "pnpm --filter ./packages/schema test" in log


def test_detect_diff_base_respects_env_override(repo: Path, tmp_path: Path) -> None:
    log_file, env = _setup_spec_branch_repo(repo, tmp_path)
    env["SFLY_PRE_PUSH_BASE"] = "origin/dev"

    # 即使从 origin/spec/foo 切出的 impl/sub，显式 SFLY_PRE_PUSH_BASE 仍拥有最高优先级。
    result = _run_hook(repo, env, remote_ref="refs/heads/impl/sub")

    assert result.returncode == 0, result.stderr
    assert "基准 origin/dev" in result.stderr
    log = log_file.read_text(encoding="utf-8")
    assert "pnpm --filter ./packages/schema test" in log


def test_detect_diff_base_skips_non_ancestor_origin_spec(repo: Path, tmp_path: Path) -> None:
    """非祖先 origin/spec/bar 即使 rev-list 计数小于 origin/dev，也必须被严格跳过。"""
    fake_bin, log_file, env = _prepare_runnable_repo(repo, tmp_path)
    _write_fake_node(fake_bin, "26.13.1")
    git_env = {
        **env,
        "GIT_AUTHOR_NAME": "test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }
    # C0(origin/dev) -> C1(改 packages/schema)
    schema_file = repo / "packages/schema/src/index.ts"
    schema_file.parent.mkdir(parents=True, exist_ok=True)
    schema_file.write_text("export const v = 1;\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=git_env)
    subprocess.run(
        ["git", "commit", "-q", "-m", "shared schema"], cwd=repo, check=True, env=git_env
    )
    shared_sha = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
        env=git_env,
    ).stdout.strip()

    # 分叉分支 origin/spec/bar = C1 -> C_bar（非 HEAD 祖先，但相对 HEAD 仅差 1 个提交）
    subprocess.run(
        ["git", "checkout", "-q", "-b", "bar-tmp", shared_sha], cwd=repo, check=True, env=git_env
    )
    (repo / "README.md").write_text("bar diverge\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=git_env)
    subprocess.run(["git", "commit", "-q", "-m", "bar diverge"], cwd=repo, check=True, env=git_env)
    subprocess.run(
        ["git", "update-ref", "refs/remotes/origin/spec/bar", "HEAD"],
        cwd=repo,
        check=True,
        env=git_env,
    )

    # 回到 C1 并推进当前分支 C2（origin/dev..HEAD=2，origin/spec/bar..HEAD=1）
    subprocess.run(["git", "checkout", "-q", "main"], cwd=repo, check=True, env=git_env)
    web_file = repo / "apps/web/src/App.tsx"
    web_file.parent.mkdir(parents=True, exist_ok=True)
    web_file.write_text("export const App = () => null;\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=git_env)
    subprocess.run(["git", "commit", "-q", "-m", "web change"], cwd=repo, check=True, env=git_env)

    result = _run_hook(repo, env, remote_ref="refs/heads/impl/sub")

    assert result.returncode == 0, result.stderr
    assert "基准 origin/dev" in result.stderr
    assert "基准 origin/spec/bar" not in result.stderr
    log = log_file.read_text(encoding="utf-8")
    assert "pnpm --filter ./packages/schema test" in log


def test_detect_diff_base_excludes_deleted_spec_branch_in_same_push(
    repo: Path, tmp_path: Path
) -> None:
    """同批删除 refs/heads/spec/foo 并推送另一分支时，origin/spec/foo 不得被选作基准。"""
    log_file, env = _setup_spec_branch_repo(repo, tmp_path)

    stdin_lines = (
        f"(delete) {ZERO} refs/heads/spec/foo {SHA}\n"
        f"refs/heads/impl/sub {SHA} refs/heads/impl/sub {ZERO}\n"
    )
    result = subprocess.run(
        ["bash", str(repo / HOOK), "origin", "git@example.com:x/y.git"],
        input=stdin_lines,
        capture_output=True,
        text=True,
        cwd=repo,
        env=env,
    )

    assert result.returncode == 0, result.stderr
    assert "基准 origin/dev" in result.stderr
    assert "基准 origin/spec/foo" not in result.stderr
    log = log_file.read_text(encoding="utf-8")
    assert "pnpm --filter ./packages/schema test" in log
