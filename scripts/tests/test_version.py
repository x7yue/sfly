"""统一版本号脚本（scripts/release/version.sh）的测试。

脚本按自己所在位置找仓库根目录，所以这里把它和它管理的文件复制进临时目录运行，不碰真实文件。
`set` 末尾刷新 Cargo.lock 和 uv.lock 要解析整个工作区，用空操作的 cargo、uv 顶替，
只检查版本号的改写。"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
MANAGED = [
    "agent/Cargo.toml",
    "sdk/python/pyproject.toml",
    "sdk/python/src/sfly/__init__.py",
    "apps/server/package.json",
    "packages/client/package.json",
    "packages/client/src/version.ts",
]
CLIENT_FILES = ["packages/client/package.json", "packages/client/src/version.ts"]
MIN_AGENT = "apps/server/src/agents/min-agent-version.ts"


def git(repo: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
        cwd=repo,
        check=True,
        capture_output=True,
    )


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    for rel in [*MANAGED, "Cargo.lock", "uv.lock", "scripts/release/version.sh", MIN_AGENT]:
        target = tmp_path / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / rel, target)
    # 带 tag 的检查要找上一个 Release（git tag）：一个没有 tag 的仓库，用例自己打 tag。
    git(tmp_path, "init", "-q")
    git(tmp_path, "commit", "-q", "--allow-empty", "-m", "start")
    tools = tmp_path / "bin"
    tools.mkdir()
    for tool in ("cargo", "uv"):
        stub = tools / tool
        stub.write_text("#!/bin/sh\nexit 0\n")
        stub.chmod(0o755)
    return tmp_path


def version_sh(repo: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = {**os.environ, "PATH": f"{repo / 'bin'}{os.pathsep}{os.environ['PATH']}"}
    return subprocess.run(
        ["bash", str(repo / "scripts/release/version.sh"), *args],
        capture_output=True,
        text=True,
        env=env,
    )


def versions(repo: Path) -> dict[str, str]:
    result = version_sh(repo, "show")
    assert result.returncode == 0, result.stderr
    return dict(line.split("\t") for line in result.stdout.splitlines())


def rewrite(repo: Path, rel: str, old: str, new: str) -> None:
    file = repo / rel
    text = file.read_text()
    assert old in text
    file.write_text(text.replace(old, new, 1))


def test_show_lists_the_api_client_next_to_the_other_versions(repo: Path) -> None:
    shown = versions(repo)

    assert set(shown) == set(MANAGED)
    assert len(set(shown.values())) == 1


def test_check_passes_when_every_file_has_the_same_version(repo: Path) -> None:
    result = version_sh(repo, "check")

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == versions(repo)["apps/server/package.json"]


@pytest.mark.parametrize("rel", CLIENT_FILES)
def test_check_fails_when_the_api_client_version_differs(repo: Path, rel: str) -> None:
    current = versions(repo)[rel]
    rewrite(repo, rel, current, "9.9.9")

    result = version_sh(repo, "check")

    assert result.returncode == 1
    assert f"{rel} 的版本号是 '9.9.9'" in result.stderr
    assert versions(repo)[rel] == "9.9.9"


@pytest.mark.parametrize("rel", CLIENT_FILES)
def test_set_rewrites_the_api_client_version_too(repo: Path, rel: str) -> None:
    rewrite(repo, rel, versions(repo)[rel], "9.9.9")

    result = version_sh(repo, "set", "1.2.3")

    assert result.returncode == 0, result.stderr
    assert set(versions(repo).values()) == {"1.2.3"}
    assert version_sh(repo, "check").returncode == 0
    assert '"name": "@sfly/client"' in (repo / "packages/client/package.json").read_text()
    assert "CLIENT_VERSION" in (repo / "packages/client/src/version.ts").read_text()


# 带 tag 的发版检查（release.yml 的 prepare job）多一条：
# 发版性能报告 docs/perf/X.Y.Z/report.json 已经提交，版本号与 tag 一致
# （发版前必跑 pnpm perf --release，0.4.0 漏过一次）。不带参数的 check 不看它。
# 只针对正式版 X.Y.Z：测试版 X.Y.Z+beta.N 不要求性能报告（见下面的测试版用例）。


STABLE = "1.2.3"


def stable(repo: Path) -> str:
    """把版本号改成正式版 STABLE，返回它。"""
    result = version_sh(repo, "set", STABLE)
    assert result.returncode == 0, result.stderr
    return STABLE


def write_perf_report(repo: Path, directory: str, sfly_version: str | None) -> Path:
    report = repo / "docs/perf" / directory / "report.json"
    report.parent.mkdir(parents=True)
    version = {} if sfly_version is None else {"sfly": sfly_version}
    report.write_text(json.dumps({"schema": 2, "version": version, "ok": True}))
    return report


def test_check_without_a_tag_does_not_look_at_the_perf_report(repo: Path) -> None:
    assert not (repo / "docs/perf").exists()

    assert version_sh(repo, "check").returncode == 0


def test_check_with_the_tag_passes_when_the_perf_report_is_committed(repo: Path) -> None:
    current = stable(repo)
    write_perf_report(repo, current, current)

    result = version_sh(repo, "check", f"v{current}")

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == current


def test_check_accepts_the_tag_as_a_full_ref(repo: Path) -> None:
    current = stable(repo)
    write_perf_report(repo, current, current)

    assert version_sh(repo, "check", f"refs/tags/v{current}").returncode == 0


def test_check_with_the_tag_fails_when_the_perf_report_is_missing(repo: Path) -> None:
    current = stable(repo)

    result = version_sh(repo, "check", f"v{current}")

    assert result.returncode == 1
    assert f"docs/perf/{current}/report.json 不存在" in result.stderr
    assert "pnpm perf --release" in result.stderr
    assert result.stdout == ""


def test_check_with_the_tag_fails_when_the_report_is_for_another_version(repo: Path) -> None:
    current = stable(repo)
    write_perf_report(repo, current, "9.9.9")

    result = version_sh(repo, "check", f"v{current}")

    assert result.returncode == 1
    assert f"docs/perf/{current}/report.json" in result.stderr
    assert "'9.9.9'" in result.stderr
    assert f"'{current}'" in result.stderr


def test_check_with_the_tag_fails_when_the_report_has_no_version(repo: Path) -> None:
    current = stable(repo)
    write_perf_report(repo, current, None)

    assert version_sh(repo, "check", f"v{current}").returncode == 1


def test_check_with_the_tag_fails_when_the_report_is_not_json(repo: Path) -> None:
    current = stable(repo)
    write_perf_report(repo, current, current).write_text("not json")

    result = version_sh(repo, "check", f"v{current}")

    assert result.returncode == 1
    assert f"docs/perf/{current}/report.json" in result.stderr


def test_a_perf_report_of_another_version_does_not_stand_in(repo: Path) -> None:
    current = stable(repo)
    write_perf_report(repo, "0.0.1", "0.0.1")

    result = version_sh(repo, "check", f"v{current}")

    assert result.returncode == 1
    assert f"docs/perf/{current}/report.json 不存在" in result.stderr


def test_a_version_mismatch_is_reported_before_the_perf_report(repo: Path) -> None:
    result = version_sh(repo, "check", "v9.9.9")

    assert result.returncode == 1
    assert "版本号是" in result.stderr
    assert "perf" not in result.stderr


def test_an_empty_tag_argument_is_an_error_not_the_plain_check(repo: Path) -> None:
    result = version_sh(repo, "check", "")

    assert result.returncode == 1
    assert "tag 必须是 vX.Y.Z" in result.stderr


# 测试版 X.Y.Z+beta.N（docs/agents/branching-and-release.md「测试版发布」）：set/check 接受；
# 带 tag 检查时不要求性能报告，MIN_AGENT_VERSION 仍按基础版本找上一个稳定 Release。


def test_set_accepts_a_beta_version_and_rewrites_every_file(repo: Path) -> None:
    result = version_sh(repo, "set", "1.2.3+beta.1")

    assert result.returncode == 0, result.stderr
    assert set(versions(repo).values()) == {"1.2.3+beta.1"}
    assert version_sh(repo, "check").returncode == 0


def test_set_rejects_other_prerelease_spellings(repo: Path) -> None:
    for version in ["1.2.3-beta.1", "1.2.3rc1", "1.2.3+rc.1", "1.2.3+beta", "1.2.3+beta.x", "1.2"]:
        result = version_sh(repo, "set", version)
        assert result.returncode == 1, version
        assert "版本号必须是 X.Y.Z 或 X.Y.Z+beta.N" in result.stderr


def set_minimum(repo: Path, minimum: str) -> None:
    file = repo / MIN_AGENT
    file.write_text(
        re.sub(
            r'^export const MIN_AGENT_VERSION = "[^"]*";$',
            f'export const MIN_AGENT_VERSION = "{minimum}";',
            file.read_text(),
            flags=re.M,
        )
    )


def test_check_accepts_a_beta_tag_without_a_perf_report(repo: Path) -> None:
    version_sh(repo, "set", "1.2.3+beta.1")
    git(repo, "tag", "v1.2.2")
    set_minimum(repo, "1.2.2")

    result = version_sh(repo, "check", "v1.2.3+beta.1")

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "1.2.3+beta.1"
    assert not (repo / "docs/perf").exists()


def test_check_accepts_a_beta_tag_as_a_full_ref(repo: Path) -> None:
    version_sh(repo, "set", "1.2.3+beta.1")

    assert version_sh(repo, "check", "refs/tags/v1.2.3+beta.1").returncode == 0


def test_check_with_a_beta_tag_still_checks_the_previous_stable_release(repo: Path) -> None:
    # 测试版 tag 不算「上一个 Release」，按基础版本 1.2.3 找上一个稳定版是 1.2.2。
    version_sh(repo, "set", "1.2.3+beta.1")
    found = re.search(
        r'^export const MIN_AGENT_VERSION = "([^"]*)";$', (repo / MIN_AGENT).read_text(), re.M
    )
    assert found is not None
    current = found.group(1)
    for tag in ["v1.2.2", "v1.2.3+beta.0"]:
        git(repo, "tag", tag)

    result = version_sh(repo, "check", "v1.2.3+beta.1")

    assert result.returncode == 1
    assert f"MIN_AGENT_VERSION 是 '{current}'，应为上一个 Release '1.2.2'" in result.stderr

    set_minimum(repo, "1.2.2")
    assert version_sh(repo, "check", "v1.2.3+beta.1").returncode == 0


def test_check_rejects_a_beta_version_mismatch_before_anything_else(repo: Path) -> None:
    result = version_sh(repo, "check", "v1.2.3+beta.1")

    assert result.returncode == 1
    assert "版本号是" in result.stderr
    assert "perf" not in result.stderr


@pytest.mark.parametrize(
    "tag", ["v1.2.3-beta.1", "v1.2.3+beta", "v1.2.3+beta.x", "v1.2.3rc1", "1.2.3+beta.1"]
)
def test_check_rejects_tags_that_are_not_a_release_tag_or_a_beta_tag(repo: Path, tag: str) -> None:
    version_sh(repo, "set", "1.2.3+beta.1")

    result = version_sh(repo, "check", tag)

    assert result.returncode == 1
    assert "tag 必须是 vX.Y.Z 或 vX.Y.Z+beta.N" in result.stderr


def test_image_tag_replaces_the_local_version_segment(repo: Path) -> None:
    # 镜像标签不能含 +：测试版 X.Y.Z+beta.N 写成 X.Y.Z-beta.N，正式版原样。
    assert version_sh(repo, "image-tag", "0.6.0+beta.1").stdout == "0.6.0-beta.1\n"
    assert version_sh(repo, "image-tag", "0.6.0").stdout == "0.6.0\n"


def test_image_tag_without_an_argument_uses_the_current_version(repo: Path) -> None:
    version_sh(repo, "set", "1.2.3+beta.4")

    result = version_sh(repo, "image-tag")

    assert result.returncode == 0, result.stderr
    assert result.stdout == "1.2.3-beta.4\n"


def test_image_tag_rejects_other_versions(repo: Path) -> None:
    for version in ["1.2.3-beta.1", "dev"]:
        result = version_sh(repo, "image-tag", version)
        assert result.returncode == 1, version
        assert "版本号必须是 X.Y.Z 或 X.Y.Z+beta.N" in result.stderr


# 带 tag 的发版检查还要求控制面最低支持的 Agent 版本是这次发版的上一个 Release（#436）。


def tagged_release(repo: Path, version: str, tags: list[str], minimum: str) -> None:
    """把版本号改成 `version`、提交它的性能报告，打上 `tags`，
    最低支持的 Agent 版本写成 `minimum`。"""
    current = versions(repo)["apps/server/package.json"]
    for rel in MANAGED:
        file = repo / rel
        file.write_text(file.read_text().replace(current, version))
    write_perf_report(repo, version, version)
    for tag in tags:
        git(repo, "tag", tag)
    file = repo / MIN_AGENT
    text = re.sub(
        r'^export const MIN_AGENT_VERSION = "[^"]*";$',
        f'export const MIN_AGENT_VERSION = "{minimum}";',
        file.read_text(),
        flags=re.M,
    )
    file.write_text(text)


def test_check_with_the_tag_passes_when_the_minimum_agent_is_the_previous_release(
    repo: Path,
) -> None:
    # std- 开头的 tag 和预发布不算；比这次新的 tag 也不算。
    tagged_release(repo, "0.6.0", ["v0.4.0", "v0.5.0", "v0.5.10", "std-v0.9.0", "v0.7.0"], "0.5.10")

    result = version_sh(repo, "check", "v0.6.0")

    assert result.returncode == 0, result.stderr


def test_check_with_the_tag_fails_when_the_minimum_agent_is_not_the_previous_release(
    repo: Path,
) -> None:
    tagged_release(repo, "0.6.0", ["v0.4.0", "v0.5.0"], "0.4.0")

    result = version_sh(repo, "check", "v0.6.0")

    assert result.returncode == 1
    assert (
        f"{MIN_AGENT} 的 MIN_AGENT_VERSION 是 '0.4.0'，应为上一个 Release '0.5.0'" in result.stderr
    )
    assert '把它改成 "0.5.0"' in result.stderr
    assert result.stdout == ""


def test_the_first_release_has_no_previous_release_to_check(repo: Path) -> None:
    tagged_release(repo, "0.0.1", [], "0.4.0")

    assert version_sh(repo, "check", "v0.0.1").returncode == 0


def test_the_plain_check_does_not_look_at_the_minimum_agent(repo: Path) -> None:
    tagged_release(repo, "0.6.0", ["v0.5.0"], "0.1.0")

    assert version_sh(repo, "check").returncode == 0


def test_the_repository_minimum_agent_is_written_the_way_the_check_reads_it() -> None:
    text = (ROOT / MIN_AGENT).read_text()
    assert (
        len(
            [
                line
                for line in text.splitlines()
                if line.startswith('export const MIN_AGENT_VERSION = "')
            ]
        )
        == 1
    )


# 构建期注入式测试版发布（release-beta.yml，#1453）：
# - `check-beta` 严格校验 X.Y.Z+beta.N 格式并核对 MIN_AGENT_VERSION
#   （不要求仓库文件已改为该版本，也不要求 perf 报告）；
# - `set` 原地同步 Cargo.lock / uv.lock 里的工作区版本条目，不依赖冷缓存的 cargo / uv 联网解析。


def test_check_beta_validates_format_and_min_agent_without_requiring_bumped_files(
    repo: Path,
) -> None:
    # 仓库文件仍是旧版本，不提前改 dev 仓库文件也能通过 check-beta。
    git(repo, "tag", "v0.5.0")
    set_minimum(repo, "0.5.0")

    result = version_sh(repo, "check-beta", "0.6.0+beta.3")

    assert result.returncode == 0, result.stderr
    assert result.stdout == "0.6.0+beta.3\n"
    assert not (repo / "docs/perf").exists()


def test_check_beta_accepts_v_prefix_and_full_ref(repo: Path) -> None:
    git(repo, "tag", "v0.5.0")
    set_minimum(repo, "0.5.0")

    assert version_sh(repo, "check-beta", "v0.6.0+beta.3").stdout == "0.6.0+beta.3\n"
    assert version_sh(repo, "check-beta", "refs/tags/v0.6.0+beta.3").stdout == "0.6.0+beta.3\n"


@pytest.mark.parametrize(
    "bad", ["0.6.0", "v0.6.0", "0.6.0-beta.1", "0.6.0+beta", "0.6.0+beta.x", ""]
)
def test_check_beta_rejects_stable_and_invalid_versions(repo: Path, bad: str) -> None:
    result = version_sh(repo, "check-beta", bad)

    assert result.returncode == 1
    assert "测试版版本号必须是 X.Y.Z+beta.N" in result.stderr


def test_check_beta_fails_when_min_agent_does_not_match_previous_stable(repo: Path) -> None:
    for tag in ["v0.4.0", "v0.5.0", "v0.6.0+beta.1", "v0.6.0+beta.2"]:
        git(repo, "tag", tag)
    set_minimum(repo, "0.4.0")

    result = version_sh(repo, "check-beta", "0.6.0+beta.3")

    assert result.returncode == 1
    assert "MIN_AGENT_VERSION 是 '0.4.0'，应为上一个 Release '0.5.0'" in result.stderr


def test_set_updates_workspace_entries_in_lockfiles_without_cargo_or_uv(repo: Path) -> None:
    shutil.copy(ROOT / "Cargo.lock", repo / "Cargo.lock")
    shutil.copy(ROOT / "uv.lock", repo / "uv.lock")
    # 删掉桩 cargo / uv，并用不含它们的最小 PATH（只要 node、bash、基础 POSIX 工具）验证构建期注入。
    (repo / "bin" / "cargo").unlink()
    (repo / "bin" / "uv").unlink()
    git(repo, "tag", "v0.5.0")
    set_minimum(repo, "0.5.0")

    set_res = version_sh(repo, "set", "0.6.0+beta.99")

    assert set_res.returncode == 0, set_res.stderr
    assert set(versions(repo).values()) == {"0.6.0+beta.99"}
    assert '[[package]]\nname = "sfly-agent"\nversion = "0.6.0+beta.99"' in (
        repo / "Cargo.lock"
    ).read_text(encoding="utf-8")
    assert '[[package]]\nname = "sfly"\nversion = "0.6.0+beta.99"' in (repo / "uv.lock").read_text(
        encoding="utf-8"
    )
    # 注入完成后，带 tag 的 version.sh check 必须通过。
    check_res = version_sh(repo, "check", "v0.6.0+beta.99")
    assert check_res.returncode == 0, check_res.stderr
    assert check_res.stdout == "0.6.0+beta.99\n"


def test_set_fails_loudly_when_lockfile_is_missing_workspace_package_entry(repo: Path) -> None:
    (repo / "Cargo.lock").write_text("# empty lockfile\nversion = 4\n", encoding="utf-8")

    result = version_sh(repo, "set", "0.6.0+beta.99")

    assert result.returncode != 0
    assert "sfly-agent" in result.stderr


@pytest.mark.parametrize("lockfile", ["Cargo.lock", "uv.lock"])
def test_set_fails_when_lockfile_is_missing(repo: Path, lockfile: str) -> None:
    (repo / lockfile).unlink()

    result = version_sh(repo, "set", "0.6.0+beta.99")

    assert result.returncode != 0
    assert lockfile in result.stderr
    assert "不存在" in result.stderr
