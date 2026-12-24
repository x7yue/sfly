"""去生成物审查脚本（scripts/review-pack.sh）的测试：
验证生成物过滤准确、开头显式列出被过滤生成物清单与增删行数且不静默隐瞒，
同时核心源码与测试 diff 完整保留。
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/review-pack.sh"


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


def _init_repo_with_base(tmp_path: Path) -> Path:
    env = _git_env()
    subprocess.run(["git", "init", "-q", "-b", "dev", str(tmp_path)], check=True, env=env)
    files = {
        "apps/server/src/app.ts": "export const version = 1;\n",
        "apps/server/test/app.test.ts": "export const ok = true;\n",
        "sdk/python/src/sfly/schemas/routes.json": '{"routes": []}\n',
        "packages/client/src/generated/types.ts": "export type Old = string;\n",
        "apps/server/drizzle/meta/0001_snapshot.json": '{"tables": {}}\n',
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "Cargo.lock": "version = 3\n",
        "uv.lock": "version = 1\n",
    }
    for rel, content in files.items():
        path = tmp_path / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
    png = tmp_path / "apps/web/e2e/snapshots/canvas.png"
    png.parent.mkdir(parents=True, exist_ok=True)
    png.write_bytes(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRbase")

    subprocess.run(["git", "add", "."], cwd=tmp_path, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "-m", "base"], cwd=tmp_path, check=True, env=env)
    subprocess.run(
        ["git", "update-ref", "refs/remotes/origin/dev", "HEAD"], cwd=tmp_path, check=True, env=env
    )
    return tmp_path


def _run_pack(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(SCRIPT), *args],
        cwd=repo,
        capture_output=True,
        text=True,
        env=_git_env(),
    )


def test_filters_generated_files_but_lists_manifest_and_line_counts(tmp_path: Path) -> None:
    repo = _init_repo_with_base(tmp_path)
    env = _git_env()

    # 核心源码与测试改动
    (repo / "apps/server/src/app.ts").write_text(
        "export const version = 2;\nexport const CORE_MARKER = 'keep-me';\n", encoding="utf-8"
    )
    (repo / "apps/server/test/app.test.ts").write_text(
        "export const ok = true;\nexport const TEST_MARKER = 'keep-test';\n", encoding="utf-8"
    )
    # 全部 5 类生成物改动
    (repo / "sdk/python/src/sfly/schemas/routes.json").write_text(
        '{\n  "routes": ["GEN_ROUTES_NOISE"]\n}\n', encoding="utf-8"
    )
    (repo / "packages/client/src/generated/types.ts").write_text(
        "export type New = number;\nexport type GEN_CLIENT_NOISE = boolean;\n", encoding="utf-8"
    )
    (repo / "apps/server/drizzle/meta/0001_snapshot.json").write_text(
        '{\n  "tables": {"GEN_DRIZZLE_NOISE": true}\n}\n', encoding="utf-8"
    )
    (repo / "apps/web/e2e/snapshots/canvas.png").write_bytes(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRupdated-binary"
    )
    (repo / "pnpm-lock.yaml").write_text(
        "lockfileVersion: '9.0'\n# GEN_PNPM_LOCK_NOISE\n", encoding="utf-8"
    )
    (repo / "Cargo.lock").write_text("version = 3\n# GEN_CARGO_LOCK_NOISE\n", encoding="utf-8")
    (repo / "uv.lock").write_text("version = 1\n# GEN_UV_LOCK_NOISE\n", encoding="utf-8")

    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "-m", "feature"], cwd=repo, check=True, env=env)

    result = _run_pack(repo)
    assert result.returncode == 0, result.stderr
    out = result.stdout

    # 开头总览统计准确：共 9 个文件（2 个核心 + 7 个生成物）
    assert "变更文件总数：9（核心源码与测试：2，已过滤生成物：7）" in out
    assert "已过滤的生成物清单" in out
    assert "校验提醒" in out

    # 生成物清单必须出现在核心 Diff 之前
    manifest_pos = out.index("## 已过滤的生成物清单")
    diff_pos = out.index("## 核心源码与测试 Diff")
    assert manifest_pos < diff_pos

    manifest_section = out[manifest_pos:diff_pos]
    diff_section = out[diff_pos:]

    for gen_file in (
        "sdk/python/src/sfly/schemas/routes.json",
        "packages/client/src/generated/types.ts",
        "apps/server/drizzle/meta/0001_snapshot.json",
        "apps/web/e2e/snapshots/canvas.png",
        "pnpm-lock.yaml",
        "Cargo.lock",
        "uv.lock",
    ):
        assert f"`{gen_file}`" in manifest_section

    # 生成物具体增删行数/binary 标记明确显示
    routes_row = "| `sdk/python/src/sfly/schemas/routes.json` | +3 | -1 | routes-schema |"
    png_row = "| `apps/web/e2e/snapshots/canvas.png` | binary | binary | visual-snapshot |"
    assert routes_row in manifest_section
    assert png_row in manifest_section

    # 核心源码与测试 diff 完整保留，生成物内容不出现在 diff 中
    assert "CORE_MARKER" in diff_section
    assert "TEST_MARKER" in diff_section
    for noise in (
        "GEN_ROUTES_NOISE",
        "GEN_CLIENT_NOISE",
        "GEN_DRIZZLE_NOISE",
        "GEN_PNPM_LOCK_NOISE",
        "GEN_CARGO_LOCK_NOISE",
        "GEN_UV_LOCK_NOISE",
    ):
        assert noise not in diff_section


def test_only_generated_changes_does_not_fail_or_hide_summary(tmp_path: Path) -> None:
    repo = _init_repo_with_base(tmp_path)
    env = _git_env()
    (repo / "packages/client/src/generated/types.ts").write_text(
        "export type OnlyGen = 1;\n", encoding="utf-8"
    )
    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "-m", "only-gen"], cwd=repo, check=True, env=env)

    result = _run_pack(repo, "origin/dev", "HEAD")

    assert result.returncode == 0, result.stderr
    assert "变更文件总数：1（核心源码与测试：0，已过滤生成物：1）" in result.stdout
    assert "packages/client/src/generated/types.ts" in result.stdout
    assert "无核心源码或测试 diff" in result.stdout


def test_only_core_changes_reports_zero_filtered(tmp_path: Path) -> None:
    repo = _init_repo_with_base(tmp_path)
    env = _git_env()
    (repo / "apps/server/src/app.ts").write_text("export const version = 99;\n", encoding="utf-8")
    subprocess.run(["git", "add", "."], cwd=repo, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "-m", "core-only"], cwd=repo, check=True, env=env)

    result = _run_pack(repo, "HEAD~1", "HEAD")

    assert result.returncode == 0, result.stderr
    assert "变更文件总数：1（核心源码与测试：1，已过滤生成物：0）" in result.stdout
    assert "无（全部变更文件均包含在下方核心 diff 中）" in result.stdout
    assert "export const version = 99;" in result.stdout


@pytest.mark.parametrize("bad_args", [("nonexistent-ref",), ("origin/dev", "bad-head")])
def test_invalid_ref_exits_with_error(tmp_path: Path, bad_args: tuple[str, ...]) -> None:
    repo = _init_repo_with_base(tmp_path)

    result = _run_pack(repo, *bad_args)

    assert result.returncode == 1
    assert "找不到" in result.stderr
