#!/usr/bin/env python3
"""dev 分支 CI 绿灯后自动关闭显式声明的 issue（.github/workflows/auto-close-dev-issue.yml，#1454）。

规则与防误关红线：
1. 仅匹配 PR 正文中显式声明的 `Resolves-on-dev: #N` 或 `Closes-on-dev: #N`（大小写不敏感）。
2. 严禁匹配 `Part of #N` 伞 issue，也不匹配普通 `Closes #N` / `Fixes #N` / `Resolves #N`。
3. 剔除 Markdown 代码块与行内反引号后再匹配，防止示例文档文本误触发。
4. 完全幂等：issue 已关闭、本身是 PR、或已有本次 PR 的自动/人工合入 dev 评论时跳过。
5. 关单顺序：先发表评论（含 PR 号、合入提交 SHA 与 dev CI 链接），再加 `merged-to-dev` 标签、
   若存在则移除 `ready-for-agent` 标签，最后关闭 issue。
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections.abc import Callable
from typing import Any

MARKER_PREFIX = "auto-close-dev-issue:"
MERGED_TO_DEV_LABEL = "merged-to-dev"
READY_FOR_AGENT_LABEL = "ready-for-agent"

# 仅识别行首（允许可选缩进与 Markdown 无序列表符 `-` / `*`）的显式指令。
DIRECTIVE_LINE_RE = re.compile(
    r"^[ \t]*(?:[-*][ \t]+)?(?:Resolves|Closes)-on-dev:[ \t]*(.+)$",
    re.IGNORECASE,
)
# 指令内容里的 issue 引用：支持 `#123` 或 `owner/repo#123`。
ISSUE_REF_RE = re.compile(
    r"(?<![A-Za-z0-9_/-])(?:(?P<repo>[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+))?#(?P<num>[1-9][0-9]*)\b"
)
FENCED_CODE_RE = re.compile(r"^[ \t]*(`{3,}|~{3,})")
INLINE_CODE_RE = re.compile(r"`[^`\n]*`")

GhRunner = Callable[[list[str]], str]


def strip_markdown_code(text: str) -> str:
    """移除围栏代码块与行内反引号，避免示例写法误触发关单。"""
    kept_lines: list[str] = []
    in_fence = False
    fence_char = ""
    fence_len = 0

    for line in text.splitlines():
        fence_match = FENCED_CODE_RE.match(line)
        if not in_fence:
            if fence_match:
                token = fence_match.group(1)
                in_fence = True
                fence_char = token[0]
                fence_len = len(token)
                continue
            kept_lines.append(INLINE_CODE_RE.sub("", line))
        else:
            stripped = line.lstrip(" \t")
            if stripped.startswith(fence_char * fence_len) and not stripped.strip(
                fence_char + " \t"
            ):
                in_fence = False
    return "\n".join(kept_lines)


def extract_dev_close_issues(body: str, repo: str | None = None) -> list[int]:
    """从 PR 正文中提取显式 `Resolves-on-dev:` / `Closes-on-dev:` 声明的 issue 编号。"""
    if not body:
        return []
    cleaned = strip_markdown_code(body)
    target_repo = repo.lower() if repo else None
    found: list[int] = []
    seen: set[int] = set()

    for line in cleaned.splitlines():
        directive = DIRECTIVE_LINE_RE.match(line)
        if not directive:
            continue
        payload = directive.group(1)
        for match in ISSUE_REF_RE.finditer(payload):
            ref_repo = match.group("repo")
            if ref_repo is not None:
                if target_repo is None or ref_repo.lower() != target_repo:
                    continue
            issue_num = int(match.group("num"))
            if issue_num not in seen:
                seen.add(issue_num)
                found.append(issue_num)
    return found


def build_close_comment(pr_number: int, commit_sha: str, ci_run_url: str) -> str:
    short_sha = commit_sha[:9]
    marker = f"<!-- {MARKER_PREFIX}pr={pr_number} sha={commit_sha} -->"
    return (
        f"{marker}\n"
        f"已合入 `dev`（#{pr_number}，提交 `{short_sha}`），"
        f"`dev` CI 已通过（{ci_run_url}），随 `dev` 进 `main`。"
    )


def decide_issue_action(
    issue_state: str,
    is_pull_request: bool,
    comment_bodies: list[str],
    pr_number: int,
) -> tuple[bool, str]:
    """幂等判定是否应关闭该 issue，返回 (should_close, reason)。"""
    if is_pull_request:
        return False, "is_pull_request"
    if issue_state.upper() != "OPEN":
        return False, "already_closed"
    marker = f"{MARKER_PREFIX}pr={pr_number}"
    manual_prefix = f"已合入 `dev`（#{pr_number}"
    for body in comment_bodies:
        if marker in body or manual_prefix in body:
            return False, "already_commented"
    return True, "close"


def _default_gh_runner(args: list[str]) -> str:
    completed = subprocess.run(
        ["gh", *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return completed.stdout


def process_dev_commit(
    repo: str,
    commit_sha: str,
    ci_run_url: str,
    *,
    dry_run: bool = False,
    gh_run: GhRunner = _default_gh_runner,
) -> list[dict[str, Any]]:
    """查询提交对应的已合入 dev PR，并按幂等规则关闭显式声明的 issue。"""
    raw_pulls = gh_run(["api", f"repos/{repo}/commits/{commit_sha}/pulls"])
    pulls: list[dict[str, Any]] = json.loads(raw_pulls) if raw_pulls.strip() else []

    results: list[dict[str, Any]] = []
    for pr in pulls:
        if not pr.get("merged_at"):
            continue
        base = pr.get("base") or {}
        if base.get("ref") != "dev":
            continue

        pr_number = int(pr["number"])
        pr_body = str(pr.get("body") or "")
        issues = extract_dev_close_issues(pr_body, repo=repo)
        if not issues:
            results.append({"pr": pr_number, "issue": None, "action": "no_dev_close_directive"})
            continue

        for issue_num in issues:
            issue_data: dict[str, Any] = json.loads(
                gh_run(["api", f"repos/{repo}/issues/{issue_num}"])
            )
            is_pr = "pull_request" in issue_data
            issue_state = str(issue_data.get("state", ""))
            raw_comments = gh_run(
                ["api", "--paginate", "--slurp", f"repos/{repo}/issues/{issue_num}/comments"]
            )
            comment_pages = json.loads(raw_comments) if raw_comments.strip() else []
            comment_bodies: list[str] = []
            for page in comment_pages:
                if isinstance(page, list):
                    for item in page:
                        comment_bodies.append(str(item.get("body") or ""))
                elif isinstance(page, dict):
                    comment_bodies.append(str(page.get("body") or ""))

            should_close, reason = decide_issue_action(
                issue_state=issue_state,
                is_pull_request=is_pr,
                comment_bodies=comment_bodies,
                pr_number=pr_number,
            )
            if not should_close:
                results.append({"pr": pr_number, "issue": issue_num, "action": f"skip:{reason}"})
                continue

            if dry_run:
                results.append({"pr": pr_number, "issue": issue_num, "action": "dry_run:close"})
                continue

            comment_body = build_close_comment(pr_number, commit_sha, ci_run_url)
            gh_run(
                [
                    "api",
                    "--method",
                    "POST",
                    f"repos/{repo}/issues/{issue_num}/comments",
                    "-f",
                    f"body={comment_body}",
                ]
            )

            existing_labels = {str(lbl.get("name", "")) for lbl in (issue_data.get("labels") or [])}
            if MERGED_TO_DEV_LABEL not in existing_labels:
                gh_run(
                    [
                        "api",
                        "--method",
                        "POST",
                        f"repos/{repo}/issues/{issue_num}/labels",
                        "-f",
                        f"labels[]={MERGED_TO_DEV_LABEL}",
                    ]
                )
            if READY_FOR_AGENT_LABEL in existing_labels:
                gh_run(
                    [
                        "api",
                        "--method",
                        "DELETE",
                        f"repos/{repo}/issues/{issue_num}/labels/{READY_FOR_AGENT_LABEL}",
                    ]
                )

            gh_run(
                [
                    "api",
                    "--method",
                    "PATCH",
                    f"repos/{repo}/issues/{issue_num}",
                    "-f",
                    "state=closed",
                    "-f",
                    "state_reason=completed",
                ]
            )
            results.append({"pr": pr_number, "issue": issue_num, "action": "closed"})

    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="dev CI 绿灯后自动关闭显式声明的 issue")
    parser.add_argument("--repo", required=True, help="GitHub 仓库（owner/name）")
    parser.add_argument("--sha", required=True, help="dev 分支合入提交 SHA")
    parser.add_argument("--ci-url", required=True, help="dev CI 运行链接")
    parser.add_argument("--dry-run", action="store_true", help="仅打印计划动作，不修改 issue")
    args = parser.parse_args(argv)

    results = process_dev_commit(
        repo=args.repo,
        commit_sha=args.sha,
        ci_run_url=args.ci_url,
        dry_run=args.dry_run,
    )
    if not results:
        print(f"auto-close-dev-issue：提交 {args.sha[:9]} 未关联已合入 dev 的 PR，跳过。")
        return 0
    for item in results:
        print(f"auto-close-dev-issue：PR #{item['pr']} issue={item['issue']} -> {item['action']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
