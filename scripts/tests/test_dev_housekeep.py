"""开发环境清理脚本（scripts/dev-housekeep.sh）的测试：
验证默认 --dry-run 不删除任何内容，--apply 仅清理已合入且干净的闲置 worktree
（绝不动主仓库、当前工作区、dirty/未跟踪文件或未合入的 worktree），
以及 PostgreSQL 孤儿库清理仅针对 sfly_test_* 且绝不使用 FORCE。
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/dev-housekeep.sh"


def _git_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(
        {
            "GIT_AUTHOR_NAME": "test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
    )
    return env


def _setup_worktree_fixture(tmp_path: Path) -> dict[str, Path]:
    env = _git_env()
    main_repo = tmp_path / "main-repo"
    subprocess.run(["git", "init", "-q", "-b", "dev", str(main_repo)], check=True, env=env)
    (main_repo / "README.md").write_text("v1\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=main_repo, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=main_repo, check=True, env=env)
    subprocess.run(
        ["git", "update-ref", "refs/remotes/origin/dev", "HEAD"], cwd=main_repo, check=True, env=env
    )

    # 1. 已合入 origin/dev 且干净的闲置 worktree -> 应可清理
    wt_merged_clean = tmp_path / "wt-merged-clean"
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "chore/merged-clean", str(wt_merged_clean), "HEAD"],
        cwd=main_repo,
        check=True,
        env=env,
    )

    # 2. 已合入 origin/dev 但有未提交改动（dirty）的 worktree -> 绝不清理
    wt_merged_dirty = tmp_path / "wt-merged-dirty"
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "chore/merged-dirty", str(wt_merged_dirty), "HEAD"],
        cwd=main_repo,
        check=True,
        env=env,
    )
    (wt_merged_dirty / "untracked.txt").write_text("wip\n", encoding="utf-8")

    # 3. 尚未合入 origin/dev 的干净 worktree -> 绝不清理
    wt_unmerged = tmp_path / "wt-unmerged"
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "chore/unmerged", str(wt_unmerged), "HEAD"],
        cwd=main_repo,
        check=True,
        env=env,
    )
    (wt_unmerged / "feature.txt").write_text("new\n", encoding="utf-8")
    subprocess.run(["git", "add", "feature.txt"], cwd=wt_unmerged, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "-m", "unmerged"], cwd=wt_unmerged, check=True, env=env)

    # 4. 已锁定的干净 worktree -> 绝不清理
    wt_locked = tmp_path / "wt-locked"
    subprocess.run(
        ["git", "worktree", "add", "-q", "-b", "chore/locked", str(wt_locked), "HEAD"],
        cwd=main_repo,
        check=True,
        env=env,
    )
    subprocess.run(["git", "worktree", "lock", str(wt_locked)], cwd=main_repo, check=True, env=env)

    return {
        "main": main_repo,
        "merged_clean": wt_merged_clean,
        "merged_dirty": wt_merged_dirty,
        "unmerged": wt_unmerged,
        "locked": wt_locked,
    }


def test_default_dry_run_only_reports_without_removing(tmp_path: Path) -> None:
    paths = _setup_worktree_fixture(tmp_path)

    result = subprocess.run(
        ["bash", str(SCRIPT), "--no-pg", "--repo", str(paths["main"])],
        cwd=paths["main"],
        capture_output=True,
        text=True,
        env=_git_env(),
    )

    assert result.returncode == 0, result.stderr
    assert "模式：dry-run" in result.stdout
    assert "[待清理]" in result.stdout
    assert str(paths["merged_clean"]) in result.stdout
    assert "主仓库，永不清理" in result.stdout
    assert "dirty" in result.stdout
    assert "尚未合入" in result.stdout
    assert "已锁定" in result.stdout
    assert "可安全清理 1 个" in result.stdout
    # 全部目录原封不动
    for path in paths.values():
        assert path.exists()


def test_apply_removes_only_merged_clean_idle_worktree(tmp_path: Path) -> None:
    paths = _setup_worktree_fixture(tmp_path)

    result = subprocess.run(
        ["bash", str(SCRIPT), "--apply", "--no-pg", "--repo", str(paths["main"])],
        cwd=paths["main"],
        capture_output=True,
        text=True,
        env=_git_env(),
    )

    assert result.returncode == 0, result.stderr
    assert "已清理 1 个" in result.stdout
    assert not paths["merged_clean"].exists()
    # 主仓库、dirty、未合入、锁定全部保留
    assert paths["main"].exists()
    assert paths["merged_dirty"].exists()
    assert (paths["merged_dirty"] / "untracked.txt").exists()
    assert paths["unmerged"].exists()
    assert paths["locked"].exists()


def test_apply_skips_current_working_worktree(tmp_path: Path) -> None:
    paths = _setup_worktree_fixture(tmp_path)

    # 在 merged_clean 目录内部执行脚本时，应跳过自身
    result = subprocess.run(
        ["bash", str(SCRIPT), "--apply", "--no-pg", "--repo", str(paths["main"])],
        cwd=paths["merged_clean"],
        capture_output=True,
        text=True,
        env=_git_env(),
    )

    assert result.returncode == 0, result.stderr
    assert "当前所在 worktree" in result.stdout
    assert paths["merged_clean"].exists()


def test_pg_cleanup_queries_idle_sfly_test_and_drops_without_force(tmp_path: Path) -> None:
    sql_log = tmp_path / "sql.log"
    fake_psql = tmp_path / "fake-psql.sh"
    fake_psql.write_text(
        "#!/usr/bin/env bash\n"
        "set -euo pipefail\n"
        f'printf "===SQL===\\n%s\\n" "$1" >> "{sql_log}"\n'
        "if [[ $1 == SELECT* ]]; then\n"
        '  printf "sfly_test_aaaa1111bbbb\\n"\n'
        '  printf "sfly_prod_should_skip\\n"\n'
        '  printf "sfly_test_cccc2222dddd\\n"\n'
        "  exit 0\n"
        "fi\n"
        "exit 0\n",
        encoding="utf-8",
    )
    fake_psql.chmod(0o755)

    env = _git_env()
    env["SFLY_HOUSEKEEP_PSQL_CMD"] = str(fake_psql)

    # 先测 dry-run：不应执行 DROP
    dry = subprocess.run(
        ["bash", str(SCRIPT), "--pg-only", "--idle-minutes", "90"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env=env,
    )
    assert dry.returncode == 0, dry.stderr
    assert "[待删除] sfly_test_aaaa1111bbbb" in dry.stdout
    assert "[待删除] sfly_test_cccc2222dddd" in dry.stdout
    assert "忽略非预期库名：sfly_prod_should_skip" in dry.stderr
    dry_sql = sql_log.read_text(encoding="utf-8")
    assert "make_interval(mins => 90)" in dry_sql
    assert "pg_stat_activity" in dry_sql
    assert "DROP DATABASE" not in dry_sql

    # 再测 --apply：逐个 DROP DATABASE，绝不带 FORCE，且跳过非 sfly_test_* 库
    sql_log.write_text("", encoding="utf-8")
    applied = subprocess.run(
        ["bash", str(SCRIPT), "--apply", "--pg-only"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        env=env,
    )
    assert applied.returncode == 0, applied.stderr
    assert "[已删除] sfly_test_aaaa1111bbbb" in applied.stdout
    assert "[已删除] sfly_test_cccc2222dddd" in applied.stdout
    assert "已删除 2 个" in applied.stdout

    applied_sql = sql_log.read_text(encoding="utf-8")
    assert 'DROP DATABASE IF EXISTS "sfly_test_aaaa1111bbbb";' in applied_sql
    assert 'DROP DATABASE IF EXISTS "sfly_test_cccc2222dddd";' in applied_sql
    assert "sfly_prod_should_skip" not in applied_sql
    assert "FORCE" not in applied_sql.upper()
