"""scripts/proto-breaking.sh：protobuf 不兼容检查与基线的比较（#916）。

在临时的 git 仓库里用真的 buf 比较。PR 在 CI 里签出的是 GitHub 事件触发时算好的合并提交，
基底是那一刻的目标分支；目标分支在排队到签出的这段时间里又合入了别人的提交时，
基线（目标分支现在的提交）比签出新：基线里有、签出里还没有的字段不是这个 PR 删的，不能报；
这个 PR 真删了的字段照样要报。
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "proto-breaking.sh"
BUF = ROOT / "node_modules" / ".bin" / "buf"

PROTO = Path("proto/demo/v1/demo.proto")
MESSAGE = """syntax = "proto3";

package demo.v1;

message Welcome {{
  string name = 1;
  string version = 2;
{extra}}}
"""
EXTRA_FIELD = "  string package_index_url = 3;\n"
WITHOUT_VERSION = MESSAGE.format(extra="").replace("  string version = 2;\n", "")
DELETED_VERSION = 'field "2" with name "version" on message "Welcome" was deleted'


@pytest.fixture(autouse=True)
def buf_installed() -> None:
    """buf 装在根目录的 devDependencies 里。py 作业只装 Python 依赖，没有它时跳过；
    CI 的 ts 作业两种依赖都装了，设 SFLY_REQUIRE_BUF=1 跑这些用例：没有 buf 时失败，不跳过。"""
    if BUF.exists():
        return
    if os.environ.get("SFLY_REQUIRE_BUF") == "1":
        pytest.fail("SFLY_REQUIRE_BUF=1 但没有 buf：先 pnpm install")
    pytest.skip("需要先 pnpm install（buf 在根目录的 devDependencies 里）")


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    )
    return result.stdout.strip()


def commit(repo: Path, message: str) -> None:
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", message)


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """dev 上有 Welcome{name, version}；脚本和 buf 配置照仓库里的放。"""
    root = tmp_path / "repo"
    (root / "scripts").mkdir(parents=True)
    shutil.copy(SCRIPT, root / "scripts" / "proto-breaking.sh")
    (root / "buf.yaml").write_text(
        "version: v2\nmodules:\n  - path: proto\nbreaking:\n  use:\n    - FILE\n"
    )
    (root / PROTO.parent).mkdir(parents=True)
    (root / PROTO).write_text(MESSAGE.format(extra=""))
    git(root, "init", "-q", "-b", "dev")
    git(root, "config", "user.name", "test")
    git(root, "config", "user.email", "test@example.invalid")
    commit(root, "dev: Welcome")
    return root


def merge_ref(repo: Path, base: str, change: str | None) -> None:
    """像 GitHub 的 refs/pull/N/merge：在 base 上合入 PR 的一个提交，签出这个合并提交。
    change 是 PR 对 proto 的改动（新的文件内容），None 表示 PR 只改了文档。"""
    git(repo, "checkout", "-q", "-b", "pr", base)
    if change is None:
        (repo / "README.md").write_text("文档\n")
    else:
        (repo / PROTO).write_text(change)
    commit(repo, "pr")
    git(repo, "checkout", "-q", "--detach", base)
    git(repo, "merge", "-q", "--no-ff", "-m", "merge pr", "pr")


def stale_merge_ref(repo: Path, change: str | None) -> str:
    """先在 dev 当时的提交上算好 PR 的合并提交，再让 dev 合入别人的提交（加一个字段），
    最后签出合并提交。返回合并提交的基底，也就是 dev 前进之前的提交。"""
    base = git(repo, "rev-parse", "dev")
    merge_ref(repo, base, change)
    merged = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "dev")
    (repo / PROTO).write_text(MESSAGE.format(extra=EXTRA_FIELD))
    commit(repo, "dev: 别人加了 package_index_url")
    git(repo, "checkout", "-q", "--detach", merged)
    return base


def check(repo: Path, base_ref: str = "dev") -> subprocess.CompletedProcess[str]:
    env = {
        **os.environ,
        "PATH": f"{BUF.parent}{os.pathsep}{os.environ['PATH']}",
        "BUF_CACHE_DIR": str(repo.parent / "buf-cache"),
        "PROTO_BASE_REF": base_ref,
    }
    return subprocess.run(
        ["bash", str(repo / "scripts" / "proto-breaking.sh")],
        cwd=repo,
        env=env,
        capture_output=True,
        text=True,
    )


def test_a_field_dev_added_after_the_merge_ref_was_made_is_not_reported(repo: Path) -> None:
    base = stale_merge_ref(repo, change=None)

    result = check(repo)

    assert result.returncode == 0, result.stderr + result.stdout
    assert f"合并基点 ({base})" in result.stderr


def test_a_field_the_pr_deleted_is_still_reported_when_the_checkout_is_older(repo: Path) -> None:
    stale_merge_ref(repo, change=WITHOUT_VERSION)

    result = check(repo)

    assert result.returncode != 0
    assert DELETED_VERSION in result.stdout
    # dev 后来加的字段不是这个 PR 删的。
    assert "package_index_url" not in result.stdout


def test_a_field_the_pr_deleted_is_reported_when_the_checkout_is_up_to_date(repo: Path) -> None:
    base = git(repo, "rev-parse", "dev")
    merge_ref(repo, base, WITHOUT_VERSION)

    result = check(repo)

    assert result.returncode != 0
    assert DELETED_VERSION in result.stdout
    assert f"与 dev ({base}) 比较" in result.stderr


def test_a_missing_baseline_is_skipped(repo: Path) -> None:
    result = check(repo, base_ref="origin/does-not-exist")

    assert result.returncode == 0
    assert "不存在，跳过" in result.stderr
