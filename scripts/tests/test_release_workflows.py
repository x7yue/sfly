"""发布工作流（release-beta.yml / release.yml）与控制面-Agent 组装脚本的契约测试（#1453）。

- `scripts/release/assemble-server-agents.sh`：验证解包布局与 `bundle.ts` 一致、
  缺失或版本错配时直接失败。
- `.github/workflows/release-beta.yml`：验证 workflow_dispatch、构建期注入、
  `agent` 与 `server-bundle` 并行、构建全部通过前绝不写 tag/Release、
  `publish` 原子发布为 prerelease 且不标 Latest。
- `.github/workflows/release.yml`：验证 `agent` 与 `server-bundle` 并行，
  同时保留正式版的全部强校验。
"""

from __future__ import annotations

import os
import re
import subprocess
import tarfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
ASSEMBLE = ROOT / "scripts" / "release" / "assemble-server-agents.sh"
RELEASE_BETA = ROOT / ".github" / "workflows" / "release-beta.yml"
RELEASE = ROOT / ".github" / "workflows" / "release.yml"


def make_agent_tarball(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    binary = path.parent / f".tmp-{path.name}-sfly-agent"
    binary.write_bytes(payload)
    binary.chmod(0o755)
    with tarfile.open(path, "w:gz") as tar:
        tar.add(binary, arcname="sfly-agent")
    binary.unlink()


def make_server_bundle(server_dir: Path, version: str) -> None:
    (server_dir / "sdk").mkdir(parents=True, exist_ok=True)
    (server_dir / "client").mkdir(parents=True, exist_ok=True)
    (server_dir / "main.mjs").write_text("// bundle\n", encoding="utf-8")
    (server_dir / "sdk" / f"sfly-{version}-py3-none-any.whl").write_bytes(b"wheel")
    (server_dir / "client" / f"sfly-client-{version}.tgz").write_bytes(b"client")


def run_assemble(
    version: str, server_dir: Path, agent_dir: Path
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(ASSEMBLE), version, str(server_dir), str(agent_dir)],
        capture_output=True,
        text=True,
        cwd=ROOT,
        check=False,
    )


def test_assemble_unpacks_both_agent_arches_into_server_bundle(tmp_path: Path) -> None:
    version = "0.6.0+beta.3"
    server_dir = tmp_path / "server"
    agent_dir = tmp_path / "agent"
    make_server_bundle(server_dir, version)
    make_agent_tarball(
        agent_dir / f"sfly-agent-{version}-x86_64-unknown-linux-musl.tar.gz", b"x86_64-bin"
    )
    make_agent_tarball(
        agent_dir / f"sfly-agent-{version}-aarch64-unknown-linux-musl.tar.gz", b"aarch64-bin"
    )

    result = run_assemble(version, server_dir, agent_dir)

    assert result.returncode == 0, result.stderr
    for arch, expected in [("x86_64", b"x86_64-bin"), ("aarch64", b"aarch64-bin")]:
        bin_path = server_dir / "agent" / arch / "sfly-agent"
        assert bin_path.read_bytes() == expected
        assert os.access(bin_path, os.X_OK)


@pytest.mark.parametrize("missing", ["main", "wheel", "client", "x86_64", "aarch64"])
def test_assemble_fails_when_any_versioned_artifact_is_missing(
    tmp_path: Path, missing: str
) -> None:
    version = "0.6.0+beta.3"
    server_dir = tmp_path / "server"
    agent_dir = tmp_path / "agent"
    make_server_bundle(server_dir, version)
    make_agent_tarball(agent_dir / f"sfly-agent-{version}-x86_64-unknown-linux-musl.tar.gz", b"x86")
    make_agent_tarball(
        agent_dir / f"sfly-agent-{version}-aarch64-unknown-linux-musl.tar.gz", b"arm"
    )
    targets = {
        "main": server_dir / "main.mjs",
        "wheel": server_dir / "sdk" / f"sfly-{version}-py3-none-any.whl",
        "client": server_dir / "client" / f"sfly-client-{version}.tgz",
        "x86_64": agent_dir / f"sfly-agent-{version}-x86_64-unknown-linux-musl.tar.gz",
        "aarch64": agent_dir / f"sfly-agent-{version}-aarch64-unknown-linux-musl.tar.gz",
    }
    targets[missing].unlink()

    result = run_assemble(version, server_dir, agent_dir)

    assert result.returncode == 1
    assert "不存在" in result.stderr


def workflow_jobs(workflow: Path) -> dict[str, str]:
    """按顶级 `jobs:` 下 2 空格缩进的 job 名切片，返回 `{job_name: body}`。"""
    text = workflow.read_text(encoding="utf-8")
    _, jobs_part = text.split("\njobs:\n", 1)
    matches = list(re.finditer(r"^  ([a-z0-9-]+):\n", jobs_part, flags=re.M))
    assert matches, f"{workflow} 中找不到 jobs"
    result: dict[str, str] = {}
    for index, match in enumerate(matches):
        start = match.end()
        end = matches[index + 1].start() if index + 1 < len(matches) else len(jobs_part)
        result[match.group(1)] = jobs_part[start:end]
    return result


def job_needs(job_body: str) -> list[str]:
    match = re.search(r"^    needs:\s*(.+)$", job_body, flags=re.M)
    if not match:
        return []
    raw = match.group(1).strip()
    if raw.startswith("[") and raw.endswith("]"):
        return [item.strip() for item in raw[1:-1].split(",") if item.strip()]
    return [raw]


def test_release_beta_workflow_parallelizes_and_never_tags_before_publish() -> None:
    text = RELEASE_BETA.read_text(encoding="utf-8")
    assert "workflow_dispatch:" in text
    assert "push:" not in text.split("\njobs:\n", 1)[0]

    jobs = workflow_jobs(RELEASE_BETA)
    assert set(jobs) == {"prepare", "agent", "server-bundle", "image", "publish"}

    # 并行拓扑：agent 与 server-bundle 只依赖 prepare；image 等两者；publish 等全部。
    assert job_needs(jobs["prepare"]) == []
    assert job_needs(jobs["agent"]) == ["prepare"]
    assert job_needs(jobs["server-bundle"]) == ["prepare"]
    assert job_needs(jobs["image"]) == ["prepare", "agent", "server-bundle"]
    assert job_needs(jobs["publish"]) == ["prepare", "agent", "server-bundle", "image"]

    # 校验阶段：check-beta + wait-ci.sh dev + 检查远端 tag 不存在。
    assert "version.sh check-beta" in jobs["prepare"]
    assert 'wait-ci.sh "$sha" dev' in jobs["prepare"]
    assert "git ls-remote --tags origin" in jobs["prepare"]

    # 红线：publish 之前的任何 job 都不能拥有 contents: write，也不能创建 Release 或推 tag。
    for name in ("prepare", "agent", "server-bundle", "image"):
        assert "contents: write" not in jobs[name], f"{name} 不应有 contents: write"
        assert "gh release create" not in jobs[name], f"{name} 不应创建 Release"
        assert "git push" not in jobs[name], f"{name} 不应推送 tag"

    # 构建期版本注入：两个构建 job 都执行 version.sh set + version.sh check。
    for name in ("agent", "server-bundle"):
        assert 'version.sh set "$VERSION"' in jobs[name]
        assert 'version.sh check "v${VERSION}"' in jobs[name]

    # 原子发布：publish 使用 --target "$SHA" --prerelease --latest=false，绝不标 --latest。
    assert "contents: write" in jobs["publish"]
    assert 'gh release create "$TAG" --target "$SHA" --prerelease --latest=false' in jobs["publish"]
    assert "notes.sh" in jobs["publish"]
    assert "--latest " not in jobs["publish"] and not jobs["publish"].rstrip().endswith("--latest")


def test_release_workflow_parallelizes_server_bundle_while_preserving_stable_gates() -> None:
    text = RELEASE.read_text(encoding="utf-8")
    assert 'tags: ["v*"]' in text

    jobs = workflow_jobs(RELEASE)
    assert set(jobs) == {"prepare", "agent", "server-bundle", "image", "publish"}

    # 并行拓扑：agent 与 server-bundle 并行，image 等三者，publish 等全部。
    assert job_needs(jobs["agent"]) == ["prepare"]
    assert job_needs(jobs["server-bundle"]) == ["prepare"]
    assert job_needs(jobs["image"]) == ["prepare", "agent", "server-bundle"]
    assert job_needs(jobs["publish"]) == ["prepare", "agent", "image"]

    # 保留正式版全部强门槛：version.sh check "$TAG"（含 perf 报告与 MIN_AGENT_VERSION）、
    # wait-ci.sh、--verify-tag、草稿 Release、正式版 --latest。
    assert 'version.sh check "$TAG"' in jobs["prepare"]
    assert 'wait-ci.sh "$GITHUB_SHA" "$BRANCH"' in jobs["prepare"]
    assert "--draft --verify-tag" in jobs["prepare"]
    assert "assemble-server-agents.sh" in jobs["image"]
    assert "--draft=false --latest" in jobs["publish"]
