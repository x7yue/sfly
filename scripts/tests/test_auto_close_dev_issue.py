"""dev CI 绿灯自动关单脚本与工作流（scripts/auto_close_dev_issue.py、
.github/workflows/auto-close-dev-issue.yml）的测试：
覆盖 Resolves-on-dev / Closes-on-dev / Part of（严禁关单）/ 多 issue / 代码块防误触发 /
完全幂等与工作流安全配置。
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from typing import Any

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts/auto_close_dev_issue.py"
WORKFLOW = REPO / ".github/workflows/auto-close-dev-issue.yml"

spec = importlib.util.spec_from_file_location("auto_close_dev_issue", SCRIPT)
assert spec is not None and spec.loader is not None
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


@pytest.mark.parametrize(
    ("body", "expected"),
    [
        ("Resolves-on-dev: #1454", [1454]),
        ("Closes-on-dev: #42", [42]),
        ("resolves-on-dev: #100\nCLOSES-ON-DEV: #200", [100, 200]),
        ("- Resolves-on-dev: #10, #20\n* Closes-on-dev: #20 #30", [10, 20, 30]),
        ("Resolves-on-dev: x7yue/sfly#1454, other/repo#999", [1454]),
        # Part of 伞 issue 严禁匹配！
        ("Part of #413\n\n## Why\n做一部分", []),
        ("Part of #413\nResolves-on-dev: #1454\n", [1454]),
        # 普通 Closes / Fixes / Resolves 不在 dev 自动关单范围内
        ("Closes #55\nFixes #66\nResolves #77\n", []),
        # 行中引用或代码块/反引号里的示例写法不能误触发
        (
            "说明：不要像 `Resolves-on-dev: #888` 这样写示例。\n"
            "```markdown\n"
            "Resolves-on-dev: #999\n"
            "Closes-on-dev: #998\n"
            "```\n"
            "正文提到 Part of #413 (not Resolves-on-dev: #413)\n"
            "Resolves-on-dev: #1454\n",
            [1454],
        ),
        ("", []),
    ],
    ids=[
        "resolves-single",
        "closes-single",
        "case-insensitive-multi-line",
        "bullet-multi-issue-dedup",
        "same-repo-only",
        "part-of-never-closes",
        "part-of-plus-resolves",
        "plain-closes-ignored",
        "code-blocks-and-inline-ignored",
        "empty",
    ],
)
def test_extract_dev_close_issues(body: str, expected: list[int]) -> None:
    assert mod.extract_dev_close_issues(body, repo="x7yue/sfly") == expected


def test_decide_issue_action_idempotency() -> None:
    # 未关且未评论 -> 关闭
    assert mod.decide_issue_action("open", False, ["普通讨论"], 1500) == (True, "close")
    # 已关闭 -> 跳过
    assert mod.decide_issue_action("closed", False, [], 1500) == (False, "already_closed")
    # 本身是 PR -> 跳过
    assert mod.decide_issue_action("open", True, [], 1500) == (False, "is_pull_request")
    # 已有自动关单标记评论 -> 跳过
    marker_comment = mod.build_close_comment(1500, "abcdef1234567890", "https://ci/1")
    assert mod.decide_issue_action("open", False, [marker_comment], 1500) == (
        False,
        "already_commented",
    )
    # 已有人工按约定写的合入 dev 评论 -> 跳过
    manual = "已合入 `dev`（#1500），随 `dev` 进 `main`"
    assert mod.decide_issue_action("open", False, [manual], 1500) == (
        False,
        "already_commented",
    )
    # 别的 PR 的评论不影响当前 PR
    other_comment = mod.build_close_comment(1499, "111111111", "https://ci/0")
    assert mod.decide_issue_action("open", False, [other_comment], 1500) == (True, "close")


def test_process_dev_commit_closes_open_and_skips_closed_or_part_of() -> None:
    calls: list[list[str]] = []
    pulls_payload: list[dict[str, Any]] = [
        # 目标是 main 的 PR：忽略
        {
            "number": 1001,
            "merged_at": "2026-12-23T00:00:00Z",
            "base": {"ref": "main"},
            "body": "Resolves-on-dev: #500",
        },
        # 未合入的 PR：忽略
        {
            "number": 1002,
            "merged_at": None,
            "base": {"ref": "dev"},
            "body": "Resolves-on-dev: #501",
        },
        # 已合入 dev 的 PR：含伞 issue Part of #413 + 两个显式关单 #1454（OPEN）和 #1455（CLOSED）
        {
            "number": 1460,
            "merged_at": "2026-12-23T10:00:00Z",
            "base": {"ref": "dev"},
            "body": "Part of #413\nResolves-on-dev: #1454\nCloses-on-dev: #1455\n",
        },
    ]
    issues_db: dict[int, dict[str, Any]] = {
        1454: {
            "state": "open",
            "labels": [{"name": "enhancement"}, {"name": "ready-for-agent"}],
        },
        1455: {
            "state": "closed",
            "labels": [{"name": "merged-to-dev"}],
        },
    }

    def fake_gh(args: list[str]) -> str:
        calls.append(args)
        if args == ["api", "repos/x7yue/sfly/commits/deadbeef1234/pulls"]:
            return json.dumps(pulls_payload)
        if args == ["api", "repos/x7yue/sfly/issues/1454"]:
            return json.dumps(issues_db[1454])
        if args == ["api", "repos/x7yue/sfly/issues/1455"]:
            return json.dumps(issues_db[1455])
        if args[0] == "api" and args[-1].endswith("/comments"):
            return json.dumps([[]])
        return "{}"

    results = mod.process_dev_commit(
        repo="x7yue/sfly",
        commit_sha="deadbeef1234",
        ci_run_url="https://github.com/x7yue/sfly/actions/runs/999",
        gh_run=fake_gh,
    )

    assert results == [
        {"pr": 1460, "issue": 1454, "action": "closed"},
        {"pr": 1460, "issue": 1455, "action": "skip:already_closed"},
    ]
    # 严禁访问伞 issue #413 或非 dev/未合入 PR 的 #500/#501
    joined = "\n".join(" ".join(c) for c in calls)
    assert "/issues/413" not in joined
    assert "/issues/500" not in joined
    assert "/issues/501" not in joined

    # 核对 #1454 执行顺序：先评论 -> 加 merged-to-dev -> 移 ready-for-agent -> 关闭
    write_calls = [c for c in calls if "--method" in c]
    assert len(write_calls) == 4
    assert write_calls[0][:4] == [
        "api",
        "--method",
        "POST",
        "repos/x7yue/sfly/issues/1454/comments",
    ]
    assert "deadbeef1" in write_calls[0][-1]
    assert "#1460" in write_calls[0][-1]
    assert "https://github.com/x7yue/sfly/actions/runs/999" in write_calls[0][-1]
    assert write_calls[1] == [
        "api",
        "--method",
        "POST",
        "repos/x7yue/sfly/issues/1454/labels",
        "-f",
        "labels[]=merged-to-dev",
    ]
    assert write_calls[2] == [
        "api",
        "--method",
        "DELETE",
        "repos/x7yue/sfly/issues/1454/labels/ready-for-agent",
    ]
    assert write_calls[3] == [
        "api",
        "--method",
        "PATCH",
        "repos/x7yue/sfly/issues/1454",
        "-f",
        "state=closed",
        "-f",
        "state_reason=completed",
    ]


def test_workflow_targets_ci_success_on_dev_push() -> None:
    text = WORKFLOW.read_text(encoding="utf-8")
    assert 'workflows: ["CI"]' in text
    assert "branches: [dev]" in text
    assert "github.event.workflow_run.conclusion == 'success'" in text
    assert "github.event.workflow_run.head_branch == 'dev'" in text
    assert "scripts/auto_close_dev_issue.py" in text
