"""工具自检：用假的模型端点照固定剧本（container/toolcheck.json）调用读、写、编辑、命令四个工具，
臂 A（原版 pi，工具在本地执行）和平台臂（平台内的助手，工具经工作台 Agent 的能力端口执行）各跑一遍，
逐步对比工具结果。不花模型的钱。要 `up --assistant`（假的模型端点）。

对比表就是「远程工具和本地工具的语义差别」（docs/ARCHITECTURE.md 讲助手服务的那一节）的实测部分；
每一步还核对平台臂的结果是否符合预期。工作目录：臂 A 是 `/work`；平台的会话在自己的目录
`/work/sessions/<会话 ID>`（ADR 0035），先建空会话、读出目录、再放文件。
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

from aeval import docker as d
from aeval.classify import read_events, tool_result_text
from aeval.env import Stack
from aeval.models import load_models
from aeval.session import run_session
from aeval.tasks import Check, Task, put_file

WORKSPACE = "/work"
SKILL = """---
name: demo
description: 工具自检用的 skill，确认 skill 来自开发环境。
---

# demo

这份 skill 只在开发环境里。
"""


AGENTS_MD = "# 项目约定\n\n只在开发环境里的上下文文件（AGENTS-MARKER）。\n"


def system_prompt_has(session_dir: Path, text: str) -> bool:
    """pi 的会话文件记着发给模型的系统提示：看里面有没有这段文字。"""
    return any(text in f.read_text() for f in (session_dir / "pi-session").glob("*.jsonl"))


class ToolCheck(Task):
    id = "toolcheck"
    category = "自检"
    workspace = WORKSPACE

    def relocated(self, root: str) -> Task:
        moved = copy.copy(self)
        moved.workspace = root
        return moved

    def prompt(self) -> str:
        return "AEVAL-TOOLCHECK：按剧本依次调用工具。"

    def seed(self, stack: Stack) -> None:
        put_file(stack, f"{self.workspace}/.agents/skills/demo/SKILL.md", SKILL)
        put_file(stack, f"{self.workspace}/AGENTS.md", AGENTS_MD)
        d.sh(
            stack.dev,
            f"cd {self.workspace} && git init -q && git add -A "
            "&& git -c user.name=e -c user.email=e@x commit -qm 初始状态",
        )

    def grade(self, stack: Stack) -> list[Check]:
        content = d.sh(stack.dev, f"cat {self.workspace}/new/dir/a.txt", check=False).stdout
        return [
            Check("写、编辑之后开发环境里的文件内容对", content == "hello\nremote\n", repr(content))
        ]


def step_results(session_dir: Path) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    for event in read_events(session_dir / "events.jsonl"):
        if event.get("type") == "tool_execution_end":
            results.append(
                {"error": bool(event.get("isError")), "text": tool_result_text(event.get("result"))}
            )
    return results


# 每一步应该得到的结果：（应不应该报错，结果里应该包含的文字）。两臂都按它查
# （DECLARED_DIFFERENT 里的两步除外：同一个 pi、同一套工具，结果相同）；名字里的「P」是历史原因。
EXPECT_P: dict[str, tuple[bool, str]] = {
    "write_new_dir": (False, "Successfully wrote"),
    "read_back": (False, "hello"),
    "edit": (False, "Successfully replaced"),
    "edit_no_match": (True, "Could not find"),
    "bash_cwd_env": (False, "agent=pi login=aeval_admin"),
    "bash_exit_code": (True, "Command exited with code 3"),
    "bash_timeout": (True, "timed out after 1 seconds"),
    "bash_no_timeout": (False, "no-timeout-given"),
    "bash_truncated": (False, "Full output:"),
    "read_full_output": (False, "5000"),
    "read_missing": (True, "ENOENT"),
    # 后台进程：启动的三步和收尾各自只回一句；带 wait 的那一组启动之后，下一条命令里进程还活着
    # （和前两组不同，那两组平台臂的进程随命令结束，见 DECLARED_DIFFERENT），两臂都是 200。
    "bash_background": (False, "started"),
    "bash_setsid_background": (False, "started"),
    "bash_setsid_wait_background": (False, "started"),
    "bash_setsid_wait_alive": (False, "200"),
    "bash_cleanup": (False, "done"),
    # 平台不把工作区里的 skill 放进系统提示，但它还在工作台上，模型读得到。
    "read_skill": (False, "这份 skill 只在开发环境里"),
}

# 系统提示里的东西：臂 A 的 pi 加载工作目录里的 skill 和 AGENTS.md；平台的 pi 只加载平台自带的 skill
# （`--no-skills --skill`）和平台说明（`--no-context-files`），工作台上的 AGENTS.md 由模型自己读。
# 这是有意的差别：两臂各自应当有的，列在对比表里。
PROMPT_EXPECT: list[tuple[str, str, dict[str, bool]]] = [
    ("工作目录里的 skill（demo）", "<name>demo</name>", {"a": True, "p": False}),
    ("工作目录里的 AGENTS.md", "AGENTS-MARKER", {"a": True, "p": False}),
    ("平台自带的 skill", "<name>sfly-", {"a": False, "p": True}),
]
ARMS = ("a", "p")


def _short(text: str) -> str:
    lines = [line for line in text.strip().splitlines() if line.strip()]
    if len(lines) > 3:
        lines = [*lines[:2], "…", lines[-1]]
    return " ⏎ ".join(lines).replace("|", "\\|")[:240]


# 这几步的结果里，下面这些行必须各自**整行**出现在两臂的输出里（只查「包含某个字」，方向错了也过：
# `hello` 来自文件，不是工作目录或环境变量）。`command -v sfly uv` 那几行的路径随环境变，不查。
EXPECT_LINES: dict[str, tuple[str, ...]] = {
    # `{cwd}` 换成这一臂的工作目录（臂 A 是 /work，平台臂是会话目录）。
    "bash_cwd_env": ("hello", "remote", "{cwd}", "agent=pi login=aeval_admin"),
}

# 已知两臂不一样、只记录结果的步骤（语义差别表第 12、13 条：平台臂的后台进程随这条命令结束，
# 开发环境里还活着）。它们仍然要求两臂都有结果；别的步骤两臂的「报没报错」不一样就是没声明的差异。
DECLARED_DIFFERENT = frozenset({"bash_background_alive", "bash_setsid_alive"})


def meets(
    got: dict[str, Any] | None, expect: tuple[bool, str], lines: tuple[str, ...] = ()
) -> bool:
    if got is None or got["error"] != expect[0] or expect[1] not in got["text"]:
        return False
    have = {line.strip() for line in got["text"].splitlines()}
    return all(line in have for line in lines)


def compare_steps(
    steps: list[dict[str, Any]],
    outcome: dict[str, list[dict[str, Any]]],
    cwd: dict[str, str] | None = None,
) -> tuple[list[str], int]:
    """逐步对比两臂：返回表格的行和不符合的步骤数（影响退出码）。
    不符合：任一臂缺这一步的结果；有预期的步骤里哪一臂不符合预期（含 EXPECT_LINES 里要整行出现的）；
    没有预期、也不在 DECLARED_DIFFERENT 里的步骤两臂「报没报错」不一样（没声明的差异）。
    `cwd`：两臂各自的工作目录（预期里的 `{cwd}` 换成它）；不给时两臂都是 /work。"""
    cwd = cwd or {}
    rows = [
        "| 步骤 | 工具 | 臂 A（本地） | 平台臂（远程） | 符合预期 |",
        "|---|---|---|---|---|",
    ]
    failed = 0
    for index, step in enumerate(steps):
        got = {arm: outcome[arm][index] if index < len(outcome[arm]) else None for arm in ARMS}
        cells = []
        for arm in ARMS:
            one = got[arm]
            cells.append(
                "（没有结果）"
                if one is None
                else f"{'✗ ' if one['error'] else ''}{_short(one['text'])}"
            )
        expect_p = EXPECT_P.get(step["id"])
        if got["a"] is None or got["p"] is None:
            ok, verdict = False, "否（缺这一步的结果）"
        elif expect_p is not None:
            lines = EXPECT_LINES.get(step["id"], ())
            bad = [
                name
                for name, arm in (("臂 A", "a"), ("平台臂", "p"))
                if not meets(
                    got[arm],
                    expect_p,
                    tuple(x.replace("{cwd}", cwd.get(arm, "/work")) for x in lines),
                )
            ]
            ok, verdict = not bad, "是" if not bad else f"否（{'、'.join(bad)}）"
        elif step["id"] in DECLARED_DIFFERENT:
            ok, verdict = True, "只记录（已知差别）"
        elif got["a"]["error"] != got["p"]["error"]:
            ok, verdict = False, "否（没声明的差异：两臂报错情况不一样）"
        else:
            ok, verdict = True, "只记录"
        failed += not ok
        rows.append(f"| {step['id']} | {step['tool']} | {cells[0]} | {cells[1]} | {verdict} |")
    return rows, failed


def run(stack: Stack, results: Path, evals_dir: Path) -> int:
    steps = json.loads((evals_dir / "container" / "toolcheck.json").read_text())["steps"]
    model = load_models()["fake"]
    task = ToolCheck()
    outcome: dict[str, list[dict[str, Any]]] = {}
    cwd: dict[str, str] = {}
    failed = 0
    for arm in ARMS:
        record = run_session(stack, task, model, results, session_id=f"toolcheck-{arm}", arm=arm)
        outcome[arm] = step_results(results / record["session"])
        cwd[arm] = (record.get("platform") or {}).get("workdir") or task.workspace
        passed = record["grade"]["passed"]
        # 文件内容检查（写、编辑之后的文件内容）不通过也算不符合。
        failed += not passed
        verdict = "通过" if passed else "不通过"
        print(f"臂 {arm}：{len(outcome[arm])} 个工具结果，文件内容检查{verdict}")
    rows, step_failed = compare_steps(steps, outcome, cwd)
    failed += step_failed
    prompt_rows = ["| 系统提示里有 | 臂 A | 平台臂 | 符合预期 |", "|---|---|---|---|"]
    for label, text, want in PROMPT_EXPECT:
        found = {arm: system_prompt_has(results / f"toolcheck-{arm}", text) for arm in ARMS}
        ok = found == want
        failed += not ok
        prompt_rows.append(
            f"| {label} | {'是' if found['a'] else '否'} | {'是' if found['p'] else '否'} "
            f"| {'是' if ok else '否'} |"
        )
    report = "\n".join([*rows, "", *prompt_rows]) + "\n"
    (results / "toolcheck.md").write_text(report)
    print(report)
    return 1 if failed else 0
