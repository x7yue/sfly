"""Release 说明脚本（scripts/release/notes.sh）的测试。

说明里的测试版提示、迁移指南链接和升级起点都来自上一个稳定版本（第三个参数，release.yml 传
previous-tag.sh 算出的 tag），不写死系列号：这里检查不同系列、带不带起点、正式版和测试版各自的输出。
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
NOTES = ROOT / "scripts" / "release" / "notes.sh"
IMAGE = "ghcr.io/x7yue/sfly-server"
GUIDE = "https://github.com/x7yue/sfly/blob/dev/docs/guide"


def notes(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(NOTES), *args], capture_output=True, text=True, cwd=ROOT, check=False
    )


def guide_link(minor: str) -> str:
    return f"({GUIDE}/migrate-{minor}.md)"


def test_beta_with_previous_stable_names_the_series_and_the_upgrade_unused() -> None:
    result = notes("0.7.0+beta.2", IMAGE, "v0.6.0")

    assert result.returncode == 0, result.stderr
    out = result.stdout
    assert out.startswith("## 测试版\n")
    assert "**sfly 0.7.0+beta.2 测试版**" in out
    assert "**不要用于生产环境**" in out
    steps = "从 v0.6.0 升级的步骤、数据库迁移和破坏性变更见迁移指南"
    assert f"{steps}：[v0.6.0 → 0.7.0]{guide_link('0-7')}。" in out
    assert f"从 v0.6.0 升级的完整步骤见迁移指南：[v0.6.0 → 0.7.0]{guide_link('0-7')}。" in out
    assert "v0.5.0" not in out and "migrate-0-6" not in out
    # 镜像标签和离线文件名用 `+` 换 `-` 的映射；Agent、SDK、客户端的文件名用版本号原样。
    assert f"docker pull {IMAGE}:0.7.0-beta.2" in out
    assert "sfly-server-0.7.0-beta.2-linux-<amd64|arm64>.tar.gz" in out
    assert "sfly-agent-0.7.0+beta.2-x86_64-unknown-linux-musl.tar.gz" in out
    assert "sfly-0.7.0+beta.2-py3-none-any.whl" in out
    assert "/client/0.7.0+beta.2/sfly-client-0.7.0+beta.2.tgz" in out


def test_beta_first_beta_of_the_release_uses_the_base_minor_for_the_guide() -> None:
    result = notes("0.6.0+beta.1", IMAGE, "v0.5.0")

    assert result.returncode == 0, result.stderr
    assert f"[v0.5.0 → 0.6.0]{guide_link('0-6')}" in result.stdout
    assert "docker pull " + IMAGE + ":0.6.0-beta.1" in result.stdout


@pytest.mark.parametrize("ref", ["v0.5.0", "refs/tags/v0.5.0"])
def test_beta_previous_stable_may_be_a_full_ref(ref: str) -> None:
    result = notes("0.6.0+beta.1", IMAGE, ref)

    assert result.returncode == 0, result.stderr
    assert "从 v0.5.0 升级的步骤" in result.stdout
    assert "vrefs/tags/" not in result.stdout and "[vrefs/tags/" not in result.stdout


def test_beta_without_a_previous_stable_does_not_invent_a_start() -> None:
    result = notes("0.6.0+beta.1", IMAGE)

    assert result.returncode == 0, result.stderr
    out = result.stdout
    assert "## 测试版" in out
    assert f"数据库迁移和破坏性变更见迁移指南：[→ 0.6.0]{guide_link('0-6')}。" in out
    # 不写「从 v… 升级」；安装说明里也没有升级起点的句子。
    assert "升级的步骤" not in out
    assert "升级的完整步骤" not in out


def test_stable_release_has_no_beta_block_and_names_the_upgrade_from_the_previous() -> None:
    result = notes("0.6.0", IMAGE, "v0.5.0")

    assert result.returncode == 0, result.stderr
    out = result.stdout
    assert "## 测试版" not in out
    assert out.startswith("## 安装\n")
    assert f"从 v0.5.0 升级的完整步骤见迁移指南：[v0.5.0 → v0.6.0]{guide_link('0-6')}。" in out
    assert f"docker pull {IMAGE}:0.6.0" in out
    assert "sfly-0.6.0-py3-none-any.whl" in out


def test_stable_release_without_a_previous_stable_has_no_upgrade_sentence() -> None:
    result = notes("0.6.0", IMAGE)

    assert result.returncode == 0, result.stderr
    assert "升级的完整步骤" not in result.stdout


@pytest.mark.parametrize("version", ["0.6.0-beta.1", "0.6.0+beta", "v0.6.0", "abc"])
def test_versions_other_than_x_y_z_and_beta_are_rejected(version: str) -> None:
    result = notes(version, IMAGE, "v0.5.0")

    assert result.returncode != 0
    assert "版本号必须是 X.Y.Z 或 X.Y.Z+beta.N" in result.stderr
    assert result.stdout == ""


def test_missing_arguments_fail_with_usage() -> None:
    assert notes().returncode != 0
    assert notes("0.6.0+beta.1").returncode != 0
