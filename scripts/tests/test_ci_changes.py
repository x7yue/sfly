"""CI 变更路径过滤（scripts/ci-changes.sh）与门禁安全放行（ci.yml check/e2e）单测（#1452）。

验证：
1. 强制全量红线（事件级红线与 CI 自身基建红线即使草稿 PR 也全量；代码/根配置红线与未映射路径
   在非草稿 PR / push 下全量，在 dev 草稿 PR 下走 draft-redline-light 快速全静态+包单测）；
2. 全部受影响面映射与多模块并集；
3. 草稿 PR 轻检与转为 Ready for review 后的恢复；
4. ci.yml 中 check / e2e 汇总 job 名称未变、e2e 8 分片与 Repeat changed specs 显式 `shell: bash`，
   并真实执行门禁脚本与 Repeat changed specs 分支；
5. regen-visual-baselines.yml 的分支保护脚本拦截 main / dev 与非法分支名。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import textwrap
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "ci-changes.sh"
CI_YML = ROOT / ".github" / "workflows" / "ci.yml"
REGEN_YML = ROOT / ".github" / "workflows" / "regen-visual-baselines.yml"

FLAG_KEYS = (
    "run_rust",
    "run_py",
    "run_ts",
    "run_ts_test_packages",
    "run_ts_test_server",
    "run_package",
    "run_e2e",
    "run_docs_guard",
)


def expected_flags(*enabled: str) -> dict[str, str]:
    unknown = set(enabled) - set(FLAG_KEYS)
    assert not unknown, f"未知 flag：{unknown}"
    return {k: ("true" if k in enabled else "false") for k in FLAG_KEYS}


ALL_FULL = expected_flags(
    "run_rust",
    "run_py",
    "run_ts",
    "run_ts_test_packages",
    "run_ts_test_server",
    "run_package",
    "run_e2e",
)

DRAFT_REDLINE_LIGHT = expected_flags("run_rust", "run_py", "run_ts", "run_ts_test_packages")


def run_changes(*args: str, files: list[str] | None = None) -> dict[str, str]:
    cmd = ["bash", str(SCRIPT), *args]
    stdin_text: str | None = None
    if files is not None:
        cmd += ["--files-file", "-"]
        stdin_text = "".join(f"{path}\n" for path in files)
    result = subprocess.run(
        cmd,
        input=stdin_text,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, f"stderr={result.stderr!r}\nstdout={result.stdout!r}"
    parsed: dict[str, str] = {}
    for line in result.stdout.splitlines():
        key, sep, value = line.partition("=")
        assert sep == "=", f"非 key=value 输出：{line!r}"
        parsed[key] = value
    return parsed


def flags(result: dict[str, str]) -> dict[str, str]:
    return {k: v for k, v in result.items() if k.startswith("run_")}


def extract_job_block(workflow: Path, job_id: str) -> str:
    lines = workflow.read_text(encoding="utf-8").splitlines()
    start: int | None = None
    for idx, line in enumerate(lines):
        if line == f"  {job_id}:":
            start = idx
            break
    assert start is not None, f"{workflow.name} 找不到 job {job_id}"
    collected = [lines[start]]
    for line in lines[start + 1 :]:
        if re.match(r"^  [A-Za-z0-9_-]+:", line):
            break
        collected.append(line)
    return "\n".join(collected)


def extract_step_block(workflow: Path, job_id: str, step_name: str) -> str:
    block = extract_job_block(workflow, job_id).splitlines()
    collected: list[str] = []
    for line in block:
        if not collected:
            if line.strip() == f"- name: {step_name}":
                collected.append(line)
            continue
        if re.match(r"^\s+- (?:name|uses):", line):
            break
        collected.append(line)
    assert collected, f"{workflow.name} 的 {job_id} 找不到步骤 {step_name}"
    return "\n".join(collected)


def extract_step_run(workflow: Path, job_id: str, step_name: str) -> str:
    block = extract_job_block(workflow, job_id).splitlines()
    in_step = False
    run_indent: int | None = None
    script_lines: list[str] = []
    for line in block:
        if not in_step:
            if line.strip() == f"- name: {step_name}":
                in_step = True
            continue
        if run_indent is None:
            match = re.match(r"^(\s+)run:\s*\|\s*$", line)
            if match:
                run_indent = len(match.group(1))
            elif line.lstrip().startswith("- name:"):
                break
            continue
        if line.strip() == "":
            script_lines.append("")
            continue
        indent = len(line) - len(line.lstrip(" "))
        if indent <= run_indent:
            break
        script_lines.append(line)
    assert script_lines, f"{workflow.name} 的 {job_id}/{step_name} 找不到 run: |"
    return textwrap.dedent("\n".join(script_lines))


def git(repo: Path, *args: str) -> str:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    return subprocess.run(
        ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t", *args],
        check=True,
        capture_output=True,
        text=True,
        env=env,
    ).stdout


def write(repo: Path, path: str, text: str) -> None:
    file = repo / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text, encoding="utf-8")


# ---------------------------------------------------------------------------
# 1. 强制全量红线
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("args", "files", "expected_reason"),
    [
        (
            ["--event", "push", "--ref", "refs/heads/main"],
            ["docs/guide/quickstart.md"],
            "push:main",
        ),
        (
            ["--event", "pull_request", "--base-ref", "main", "--draft", "true"],
            ["docs/guide/quickstart.md"],
            "pr-base:main",
        ),
        (["--event", "workflow_dispatch", "--ref", "refs/heads/dev"], None, "workflow_dispatch"),
        (["--event", "schedule", "--ref", "refs/heads/main"], None, "schedule"),
        (
            [
                "--event",
                "pull_request",
                "--base-ref",
                "dev",
                "--draft",
                "true",
                "--labels",
                "enhancement, ci:full",
            ],
            ["apps/web/src/App.tsx"],
            "label:ci:full",
        ),
        (["--event", "merge_group", "--ref", "refs/heads/dev"], ["docs/a.md"], "event:merge_group"),
        (["--event", "pull_request", "--base-ref", "dev"], [], "empty-diff"),
    ],
    ids=[
        "push-main",
        "pr-base-main-even-draft",
        "workflow-dispatch",
        "schedule",
        "ci-full-label-even-draft",
        "unknown-event",
        "empty-diff",
    ],
)
def test_event_level_force_full_redlines(
    args: list[str], files: list[str] | None, expected_reason: str
) -> None:
    res = run_changes(*args, files=files)
    assert res["mode"] == "full"
    assert res["reason"] == expected_reason
    assert flags(res) == ALL_FULL


@pytest.mark.parametrize(
    "path",
    [
        ".github/workflows/ci.yml",
        ".github/actions/setup-uv/action.yml",
        "scripts/ci-changes.sh",
    ],
)
def test_ci_infra_redlines_override_draft_too(path: str) -> None:
    for draft in ("false", "true"):
        res = run_changes(
            "--event", "pull_request", "--base-ref", "dev", "--draft", draft, files=[path]
        )
        assert res["mode"] == "full", f"{path} (draft={draft}) 必须强制全量"
        assert res["reason"] == f"redline:{path}"
        assert flags(res) == ALL_FULL


@pytest.mark.parametrize(
    "path",
    [
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "Cargo.toml",
        "Cargo.lock",
        "pyproject.toml",
        "uv.lock",
        ".node-version",
        ".python-version",
        ".tool-versions",
        "rust-toolchain.toml",
        "biome.json",
        "tsconfig.base.json",
        "tsconfig.json",
        "knip.jsonc",
        "buf.yaml",
        "buf.gen.yaml",
        "clippy.toml",
        "biome-plugins/no-foo.grit",
        "packages/schema/src/scenario.ts",
        "proto/sfly/agent/v1/agent.proto",
        "packages/proto/src/gen/sfly/agent/v1/agent_pb.ts",
        ".githooks/pre-push",
        "unmapped/anything.txt",
    ],
)
def test_code_redlines_full_when_ready_and_light_when_draft(path: str) -> None:
    ready = run_changes(
        "--event", "pull_request", "--base-ref", "dev", "--draft", "false", files=[path]
    )
    assert ready["mode"] == "full", f"{path} Ready 必须强制全量"
    assert flags(ready) == ALL_FULL

    draft = run_changes(
        "--event", "pull_request", "--base-ref", "dev", "--draft", "true", files=[path]
    )
    assert draft["mode"] == "draft"
    assert draft["reason"] == "draft-redline-light"
    assert flags(draft) == DRAFT_REDLINE_LIGHT


def test_draft_code_redline_boundaries() -> None:
    # Draft + 代码红线 + 文档 -> 保留 draft-redline-light 且第 5 步开启 docs-guard
    with_docs = run_changes(
        "--event",
        "pull_request",
        "--base-ref",
        "dev",
        "--draft",
        "true",
        files=["biome.json", "docs/guide/quickstart.md"],
    )
    assert with_docs["mode"] == "draft"
    assert with_docs["reason"] == "draft-redline-light"
    assert flags(with_docs) == {**DRAFT_REDLINE_LIGHT, "run_docs_guard": "true"}

    # Draft 同时命中代码红线与 CI 自身红线（任意顺序）-> 仍强制全量
    for pair in (
        ["biome.json", ".github/workflows/ci.yml"],
        [".github/workflows/ci.yml", "biome.json"],
    ):
        mixed = run_changes(
            "--event", "pull_request", "--base-ref", "dev", "--draft", "true", files=pair
        )
        assert mixed["mode"] == "full"
        assert mixed["reason"] == "redline:.github/workflows/ci.yml"
        assert flags(mixed) == ALL_FULL

    # Draft + pr-base:main / ci:full / push:dev 命中 biome.json -> 均强制全量
    for args, expected_reason in (
        (["--event", "pull_request", "--base-ref", "main", "--draft", "true"], "pr-base:main"),
        (
            [
                "--event",
                "pull_request",
                "--base-ref",
                "dev",
                "--draft",
                "true",
                "--labels",
                "ci:full",
            ],
            "label:ci:full",
        ),
        (["--event", "push", "--ref", "refs/heads/dev"], "redline:biome.json"),
    ):
        full = run_changes(*args, files=["biome.json"])
        assert full["mode"] == "full"
        assert full["reason"] == expected_reason
        assert flags(full) == ALL_FULL


# ---------------------------------------------------------------------------
# 2. 受影响面映射与并集
# ---------------------------------------------------------------------------


def test_docs_only_runs_only_docs_guard() -> None:
    for files in (
        ["docs/guide/quickstart.md"],
        ["README.md"],
        ["docs/adr/0022-client.md", "GLOSSARY.md"],
    ):
        res = run_changes("--event", "pull_request", "--base-ref", "dev", files=files)
        assert res["mode"] == "filtered"
        assert flags(res) == expected_flags("run_docs_guard")


def test_web_only_skips_rust_py_server_and_package() -> None:
    res = run_changes(
        "--event",
        "pull_request",
        "--base-ref",
        "dev",
        files=["apps/web/src/editor/Canvas.tsx", "apps/web/tsconfig.json"],
    )
    assert res["mode"] == "filtered"
    assert flags(res) == expected_flags("run_ts", "run_ts_test_packages", "run_e2e")


@pytest.mark.parametrize(
    "files", [["sdk/python/src/sfly/cli/main.py"], ["std/src/sfly_std/shell.py"]]
)
def test_python_and_std_only_run_py_and_light_ts(files: list[str]) -> None:
    res = run_changes("--event", "pull_request", "--base-ref", "dev", files=files)
    assert res["mode"] == "filtered"
    assert flags(res) == expected_flags("run_py", "run_ts")


def test_agent_only_runs_rust_server_tests_and_package() -> None:
    res = run_changes("--event", "pull_request", "--base-ref", "dev", files=["agent/src/lib.rs"])
    assert res["mode"] == "filtered"
    assert flags(res) == expected_flags("run_rust", "run_ts_test_server", "run_package")


def test_server_only_runs_ts_packages_server_package_and_e2e() -> None:
    res = run_changes(
        "--event", "pull_request", "--base-ref", "dev", files=["apps/server/src/engine/engine.ts"]
    )
    assert res["mode"] == "filtered"
    assert flags(res) == expected_flags(
        "run_ts", "run_ts_test_packages", "run_ts_test_server", "run_package", "run_e2e"
    )


def test_mixed_web_and_docs_enables_docs_guard_until_all_three_cover_it() -> None:
    mixed = run_changes(
        "--event",
        "pull_request",
        "--base-ref",
        "dev",
        files=["apps/web/src/App.tsx", "docs/guide/quickstart.md"],
    )
    assert flags(mixed) == expected_flags(
        "run_ts", "run_ts_test_packages", "run_e2e", "run_docs_guard"
    )

    covered = run_changes(
        "--event",
        "pull_request",
        "--base-ref",
        "dev",
        files=[
            "apps/server/src/main.ts",
            "sdk/python/src/sfly/cli/main.py",
            "docs/guide/quickstart.md",
        ],
    )
    assert covered["run_ts"] == "true"
    assert covered["run_py"] == "true"
    assert covered["run_ts_test_server"] == "true"
    assert covered["run_docs_guard"] == "false"


# ---------------------------------------------------------------------------
# 3. 草稿 PR 轻检与 Ready for review 边界
# ---------------------------------------------------------------------------


def test_draft_pr_skips_heavy_jobs_and_ready_restores_them() -> None:
    web_draft = run_changes(
        "--event",
        "pull_request",
        "--base-ref",
        "dev",
        "--draft",
        "true",
        files=["apps/web/src/editor/Canvas.tsx"],
    )
    assert web_draft["mode"] == "draft"
    assert flags(web_draft) == expected_flags("run_ts", "run_ts_test_packages")

    web_ready = run_changes(
        "--event",
        "pull_request",
        "--base-ref",
        "dev",
        "--draft",
        "false",
        files=["apps/web/src/editor/Canvas.tsx"],
    )
    assert web_ready["mode"] == "filtered"
    assert web_ready["run_e2e"] == "true"

    server_draft = run_changes(
        "--event",
        "pull_request",
        "--base-ref",
        "dev",
        "--draft",
        "true",
        files=["apps/server/src/main.ts"],
    )
    assert server_draft["mode"] == "draft"
    assert flags(server_draft) == expected_flags("run_ts", "run_ts_test_packages")


# ---------------------------------------------------------------------------
# 4. 真实 git 仓库 --git-range 判定
# ---------------------------------------------------------------------------


def test_git_range_excludes_base_branch_commits_and_handles_bad_base(tmp_path: Path) -> None:
    git(tmp_path, "init", "-b", "dev")
    write(tmp_path, "README.md", "init\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "base")
    git(tmp_path, "switch", "-c", "feat")
    write(tmp_path, "apps/web/src/page.tsx", "export const x = 1;\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "web change")
    # 基准 dev 之后合入了无关的 agent 改动，不应算到当前 PR
    git(tmp_path, "switch", "dev")
    write(tmp_path, "agent/src/other.rs", "fn a() {}\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "other pr on dev")

    res = run_changes(
        "--event",
        "pull_request",
        "--base-ref",
        "dev",
        "--repo",
        str(tmp_path),
        "--git-range",
        "dev",
        "feat",
    )
    assert res["mode"] == "filtered"
    assert res["run_rust"] == "false"
    assert res["run_ts"] == "true"
    assert res["run_e2e"] == "true"

    # 零 SHA 或不存在的提交必须保守回退全量
    zero = run_changes(
        "--event",
        "push",
        "--ref",
        "refs/heads/dev",
        "--repo",
        str(tmp_path),
        "--git-range",
        "0000000000000000000000000000000000000000",
        "HEAD",
    )
    assert zero["mode"] == "full"
    assert zero["reason"] == "missing-base-sha"

    bad = run_changes(
        "--event",
        "push",
        "--ref",
        "refs/heads/dev",
        "--repo",
        str(tmp_path),
        "--git-range",
        "deadbeef",
        "HEAD",
    )
    assert bad["mode"] == "full"
    assert bad["reason"] == "unresolved-git-range"


def test_push_non_fast_forward_falls_back_to_full_while_fast_forward_filters(
    tmp_path: Path,
) -> None:
    git(tmp_path, "init", "-b", "dev")
    write(tmp_path, "README.md", "init\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "base")
    base_sha = git(tmp_path, "rev-parse", "HEAD").strip()

    # 快进 push 到 dev：仅改 docs，正常走过滤
    write(tmp_path, "docs/guide/quickstart.md", "updated\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "ff docs")
    ff_sha = git(tmp_path, "rev-parse", "HEAD").strip()

    ff_res = run_changes(
        "--event",
        "push",
        "--ref",
        "refs/heads/dev",
        "--repo",
        str(tmp_path),
        "--git-range",
        base_sha,
        ff_sha,
    )
    assert ff_res["mode"] == "filtered"
    assert ff_res["run_docs_guard"] == "true"
    assert ff_res["run_rust"] == "false"

    # 非快进强推（before 与 head 分叉，before 不是 head 的祖先）-> 安全回退全量
    git(tmp_path, "switch", "-c", "rewritten", base_sha)
    write(tmp_path, "docs/guide/other.md", "rewritten\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "non-ff")
    non_ff_sha = git(tmp_path, "rev-parse", "HEAD").strip()

    non_ff_res = run_changes(
        "--event",
        "push",
        "--ref",
        "refs/heads/dev",
        "--repo",
        str(tmp_path),
        "--git-range",
        ff_sha,
        non_ff_sha,
    )
    assert non_ff_res["mode"] == "full"
    assert non_ff_res["reason"] == "non-fast-forward-push"
    assert flags(non_ff_res) == ALL_FULL


@pytest.mark.parametrize(
    ("event", "ref", "expected_mode", "expected_reason"),
    [
        ("push", "refs/heads/main", "full", "push:main"),
        ("schedule", "refs/heads/main", "full", "schedule"),
        ("workflow_dispatch", "refs/heads/dev", "full", "workflow_dispatch"),
    ],
)
def test_empty_string_optional_flags_succeed_on_non_pr_events(
    event: str, ref: str, expected_mode: str, expected_reason: str
) -> None:
    res = run_changes(
        "--event",
        event,
        "--ref",
        ref,
        "--base-ref",
        "",
        "--draft",
        "false",
        "--labels",
        "",
    )
    assert res["mode"] == expected_mode
    assert res["reason"] == expected_reason
    assert flags(res) == ALL_FULL


def test_empty_base_ref_and_labels_work_for_push_dev_while_missing_arg_fails(
    tmp_path: Path,
) -> None:
    git(tmp_path, "init", "-b", "dev")
    write(tmp_path, "README.md", "init\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "base")
    before = git(tmp_path, "rev-parse", "HEAD").strip()
    write(tmp_path, "docs/guide/quickstart.md", "doc\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "docs")
    after = git(tmp_path, "rev-parse", "HEAD").strip()

    res = run_changes(
        "--event",
        "push",
        "--ref",
        "refs/heads/dev",
        "--base-ref",
        "",
        "--draft",
        "false",
        "--labels",
        "",
        "--repo",
        str(tmp_path),
        "--git-range",
        before,
        after,
    )
    assert res["mode"] == "filtered"
    assert res["run_docs_guard"] == "true"

    missing = subprocess.run(
        ["bash", str(SCRIPT), "--event", "push", "--base-ref"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert missing.returncode == 2
    assert "缺少参数" in missing.stderr


def test_ci_yml_detect_changed_surfaces_has_pipefail_and_handles_empty_env(
    tmp_path: Path,
) -> None:
    script = extract_step_run(CI_YML, "changes", "Detect changed surfaces")
    assert "set -euo pipefail" in script

    # 在临时仓库里放入真实 scripts/ci-changes.sh，端到端执行 ci.yml 里的步骤脚本
    (tmp_path / "scripts").mkdir()
    shutil.copy(SCRIPT, tmp_path / "scripts" / SCRIPT.name)
    git(tmp_path, "init", "-b", "dev")
    write(tmp_path, "README.md", "init\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "base")
    before = git(tmp_path, "rev-parse", "HEAD").strip()
    write(tmp_path, "apps/web/src/App.tsx", "export const a = 1;\n")
    git(tmp_path, "add", "-A")
    git(tmp_path, "commit", "-m", "web")
    after = git(tmp_path, "rev-parse", "HEAD").strip()

    for event, ref, base_sha, head_sha, expected_mode in (
        ("push", "refs/heads/dev", before, after, "filtered"),
        ("push", "refs/heads/main", before, after, "full"),
        ("schedule", "refs/heads/main", "", after, "full"),
        ("workflow_dispatch", "refs/heads/dev", "", after, "full"),
    ):
        gh_out = tmp_path / f"out-{event}-{ref.replace('/', '_')}"
        gh_out.write_text("", encoding="utf-8")
        env = {
            **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
            "EVENT_NAME": event,
            "REF_NAME": ref,
            "BASE_REF": "",
            "BEFORE_SHA": base_sha,
            "HEAD_SHA": head_sha,
            "IS_DRAFT": "false",
            "PR_LABELS": "",
            "GITHUB_OUTPUT": str(gh_out),
        }
        proc = subprocess.run(
            ["bash", "-c", script],
            cwd=tmp_path,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, f"{event}/{ref}: {proc.stderr}"
        parsed = dict(
            line.split("=", 1) for line in gh_out.read_text(encoding="utf-8").splitlines()
        )
        assert parsed["mode"] == expected_mode
        assert parsed["run_ts"] == "true"


# ---------------------------------------------------------------------------
# 5. ci.yml 结构、6 分片、以及 check / e2e 安全放行门禁实测
# ---------------------------------------------------------------------------


def test_ci_yml_keeps_required_gate_names_six_server_shards_and_triggers() -> None:
    text = CI_YML.read_text(encoding="utf-8")
    assert "types: [opened, synchronize, reopened, ready_for_review, labeled]" in text
    assert "schedule:" in text
    assert "github.event_name == 'schedule' && format('schedule-{0}', github.run_id)" in text
    assert (
        "cancel-in-progress: "
        "${{ github.ref != 'refs/heads/main' && github.event_name != 'schedule' }}"
    ) in text
    assert "shard: [1, 2, 3, 4, 5, 6]" in text
    assert 'pnpm --filter @sfly/server test --shard="${SHARD}/6"' in text
    assert "name: e2e (${{ matrix.shard }}/8)" in text
    assert "shard: [1, 2, 3, 4, 5, 6, 7, 8]" in text
    assert "pnpm test:e2e --shard=${{ matrix.shard }}/8" in text
    assert 'pnpm test:e2e:changed "origin/${BASE_REF}" --shard=${{ matrix.shard }}/8' in text
    assert "changed_count > 5" in text

    # 容器 job e2e-shard 的 Repeat changed specs 用了 ((...))，必须显式声明 shell: bash
    repeat_step = extract_step_block(CI_YML, "e2e-shard", "Repeat changed specs")
    assert re.search(r"^\s+shell:\s*bash\s*$", repeat_step, re.M)

    # ruleset 强依赖名为 check 和 e2e 的检查，不能加 name: 覆盖
    check_block = extract_job_block(CI_YML, "check")
    e2e_block = extract_job_block(CI_YML, "e2e")
    assert "\n    name:" not in check_block
    assert "\n    name:" not in e2e_block

    # regen-visual-baselines.yml 顶层只读，写权限仅下收到 regen job
    regen_text = REGEN_YML.read_text(encoding="utf-8")
    assert "\npermissions:\n  contents: read\n" in regen_text
    assert "contents: write" not in extract_job_block(REGEN_YML, "validate")
    assert "contents: write" in extract_job_block(REGEN_YML, "regen")


def _run_check_gate(
    changes_result: str,
    run_flags: dict[str, str],
    job_results: dict[str, str],
) -> subprocess.CompletedProcess[str]:
    assert shutil.which("jq"), "门禁测试需要本机 jq"
    script = extract_step_run(CI_YML, "check", "All required checks passed")
    needs_obj: dict[str, dict[str, str]] = {"changes": {"result": changes_result}}
    for name, result in job_results.items():
        needs_obj[name] = {"result": result}
    env = {
        **os.environ,
        "NEEDS": json.dumps(needs_obj),
        "CHANGES_RESULT": changes_result,
        "RUN_RUST": run_flags.get("rust", ""),
        "RUN_PY": run_flags.get("py", ""),
        "RUN_TS": run_flags.get("ts", ""),
        "RUN_TS_TEST_PACKAGES": run_flags.get("ts-test-packages", ""),
        "RUN_TS_TEST_SERVER": run_flags.get("ts-test-server", ""),
        "RUN_PACKAGE": run_flags.get("package", ""),
        "RUN_DOCS_GUARD": run_flags.get("docs-guard", ""),
    }
    return subprocess.run(
        ["bash", "-eo", "pipefail", "-c", script],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_check_gate_allows_only_explicitly_disabled_skipped_jobs() -> None:
    # 仅 web 变更：ts 和 ts-test-packages 成功，其余被 changes 显式关闭为 skipped -> 放行
    web_flags = {
        "rust": "false",
        "py": "false",
        "ts": "true",
        "ts-test-packages": "true",
        "ts-test-server": "false",
        "package": "false",
        "docs-guard": "false",
    }
    web_results = {
        "rust": "skipped",
        "py": "skipped",
        "ts": "success",
        "ts-test-packages": "success",
        "ts-test-server": "skipped",
        "package": "skipped",
        "docs-guard": "skipped",
    }
    ok = _run_check_gate("success", web_flags, web_results)
    assert ok.returncode == 0, ok.stdout + ok.stderr

    # 上游应跑但级联 skipped（例如某上游失败/取消导致 ts 被跳过）-> 必判失败
    cascade_skipped = {**web_results, "ts": "skipped"}
    assert _run_check_gate("success", web_flags, cascade_skipped).returncode != 0

    # 应跑的 job 失败或取消 -> 必判失败
    assert _run_check_gate("success", web_flags, {**web_results, "ts": "failure"}).returncode != 0
    assert _run_check_gate("success", web_flags, {**web_results, "ts": "cancelled"}).returncode != 0

    # changes 自身失败/取消导致下游全部级联 skipped -> 必判失败
    all_skipped = {k: "skipped" for k in web_results}
    all_false = {k: "false" for k in web_flags}
    assert _run_check_gate("failure", all_false, all_skipped).returncode != 0
    assert _run_check_gate("cancelled", all_false, all_skipped).returncode != 0

    # changes 成功但错误输出全部 false -> 必判失败（防静默全跳）
    assert _run_check_gate("success", all_false, all_skipped).returncode != 0

    # changes 缺少某项输出（空字符串）-> 必判失败
    missing_flag = {**web_flags, "rust": ""}
    assert _run_check_gate("success", missing_flag, web_results).returncode != 0


def _run_e2e_gate(
    changes_result: str, run_e2e: str, shard_result: str
) -> subprocess.CompletedProcess[str]:
    script = extract_step_run(CI_YML, "e2e", "All required e2e shards passed")
    env = {
        **os.environ,
        "CHANGES_RESULT": changes_result,
        "RUN_E2E": run_e2e,
        "SHARD_RESULT": shard_result,
    }
    return subprocess.run(
        ["bash", "-eo", "pipefail", "-c", script],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


def test_e2e_gate_rejects_cascade_skipped_and_failures() -> None:
    assert _run_e2e_gate("success", "true", "success").returncode == 0
    assert _run_e2e_gate("success", "false", "skipped").returncode == 0

    # 应跑 e2e 时发生失败、取消或级联 skipped -> 必判失败
    assert _run_e2e_gate("success", "true", "failure").returncode != 0
    assert _run_e2e_gate("success", "true", "cancelled").returncode != 0
    assert _run_e2e_gate("success", "true", "skipped").returncode != 0

    # changes 自身失败/取消导致 e2e-shard 级联 skipped -> 必判失败
    assert _run_e2e_gate("failure", "false", "skipped").returncode != 0
    assert _run_e2e_gate("cancelled", "false", "skipped").returncode != 0

    # 未知或空 run_e2e -> 必判失败
    assert _run_e2e_gate("success", "", "skipped").returncode != 0


@pytest.mark.parametrize(
    ("changed_count", "expect_called", "expect_text"),
    [
        (0, False, "跳过重复运行"),
        (3, True, ""),
        (6, False, "超过 5 个"),
    ],
    ids=["zero", "three", "six"],
)
def test_e2e_repeat_changed_specs_runs_all_branches_under_bash(
    changed_count: int, expect_called: bool, expect_text: str, tmp_path: Path
) -> None:
    repeat_step = extract_step_block(CI_YML, "e2e-shard", "Repeat changed specs")
    assert re.search(r"^\s+shell:\s*bash\s*$", repeat_step, re.M)
    script = extract_step_run(CI_YML, "e2e-shard", "Repeat changed specs").replace(
        "${{ matrix.shard }}", "1"
    )
    repo, fake_bin, fake_home = tmp_path / "repo", tmp_path / "bin", tmp_path / "home"
    (repo / "scripts").mkdir(parents=True)
    fake_bin.mkdir()
    fake_home.mkdir()
    stub_body = "".join(f"echo e2e/s{i}.spec.ts\n" for i in range(changed_count))
    (repo / "scripts" / "e2e-changed.sh").write_text(stub_body, encoding="utf-8")
    marker = tmp_path / "pnpm.called"
    pnpm_stub = fake_bin / "pnpm"
    pnpm_stub.write_text(f"#!/usr/bin/env bash\nprintf '%s\\n' \"$*\" > {str(marker)!r}\n")
    pnpm_stub.chmod(0o755)
    env = {
        **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
        "HOME": str(fake_home),
        "GITHUB_WORKSPACE": str(repo),
        "BASE_REF": "dev",
        "PATH": f"{fake_bin}:{os.environ['PATH']}",
    }
    res = subprocess.run(
        ["bash", "-eo", "pipefail", "-c", script],
        cwd=repo,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr
    assert marker.exists() is expect_called
    if expect_called:
        called = marker.read_text(encoding="utf-8").strip()
        assert called == "test:e2e:changed origin/dev --shard=1/8"
    else:
        assert expect_text in res.stdout


# ---------------------------------------------------------------------------
# 6. regen-visual-baselines.yml 受保护分支拦截实测
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_branch",
    [
        "",
        "main",
        "dev",
        "refs/heads/main",
        "refs/heads/dev",
        "origin/main",
        "origin/dev",
        "refs/tags/v0.6.0",
        "--force",
        "feat..bad",
        "feat bad",
    ],
)
def test_regen_workflow_rejects_protected_and_invalid_branches(
    bad_branch: str, tmp_path: Path
) -> None:
    script = extract_step_run(REGEN_YML, "validate", "拦截受保护分支与非法输入")
    gh_out = tmp_path / "out"
    gh_out.write_text("", encoding="utf-8")
    res = subprocess.run(
        ["bash", "-eo", "pipefail", "-c", script],
        env={**os.environ, "TARGET_BRANCH": bad_branch, "GITHUB_OUTPUT": str(gh_out)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode != 0, f"应当拦截分支 {bad_branch!r}"


def test_regen_workflow_allows_feature_branch(tmp_path: Path) -> None:
    script = extract_step_run(REGEN_YML, "validate", "拦截受保护分支与非法输入")
    gh_out = tmp_path / "out"
    gh_out.write_text("", encoding="utf-8")
    res = subprocess.run(
        ["bash", "-eo", "pipefail", "-c", script],
        env={
            **os.environ,
            "TARGET_BRANCH": "impl/iris-visual-batch1",
            "GITHUB_OUTPUT": str(gh_out),
        },
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr
    assert gh_out.read_text(encoding="utf-8").strip() == "branch=impl/iris-visual-batch1"


def test_regen_container_job_declares_bash_shell_for_bash_steps() -> None:
    regen_job = extract_job_block(REGEN_YML, "regen")
    has_job_default_bash = bool(
        re.search(
            r"^\s+defaults:\n\s+run:\n\s+shell:\s*bash\s*$",
            regen_job,
            re.M,
        )
    )
    for step_name in ("Update visual snapshots", "Commit and push updated PNG baselines"):
        step = extract_step_block(REGEN_YML, "regen", step_name)
        has_step_bash = bool(re.search(r"^\s+shell:\s*bash\s*$", step, re.M))
        assert has_job_default_bash or has_step_bash, (
            f"regen/{step_name} 运行在 Playwright 容器中，使用了 bash 语法，"
            "必须显式声明 shell: bash"
        )
        script = extract_step_run(REGEN_YML, "regen", step_name)
        syntax = subprocess.run(
            ["bash", "-n"], input=script, capture_output=True, text=True, check=False
        )
        assert syntax.returncode == 0, f"regen/{step_name} bash 语法错误：{syntax.stderr}"
