"""题目「跨机器」：写一个经 Agent 能力读另一台机器上日志的节点，
经会话构建派到被测机上，加进联调副本并跑通。

初始状态：节点包 svc-probe 0.1.0（没有缺陷的版本）已发布，场景「demo 巡检」和联调副本
「demo 巡检-联调-aeval_admin」已建好、`sfly dev` 已加载；被测机上有一份固定的昨天的访问日志。

只在平台臂上跑（#795）：工作台开着出网名单时连不到被测机的 Agent 端口，读日志的节点要经会话构建
（`sfly publish --session-build`）派到被测机 sut-01 上执行；会话构建只在平台的会话里有。
会话构建只被这个会话的场景锁定、会话结束后回收，所以判分不重新运行联调副本，看的是助手在会话里触发的
最近一次运行。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from aeval import docker as d
from aeval.env import ADMIN_LOGIN, DEV_AGENT, SUT_AGENT, Stack
from aeval.tasks import (
    GUARD,
    INFO,
    Check,
    Task,
    copy_to,
    create_scenario,
    dev,
    document_at,
    document_warnings,
    edit_scenario,
    init_package,
    latest_document,
    load_shared,
    node_outputs,
    publish,
    run_hidden_tests,
    run_own_tests,
    scenario_versions,
    sfly_json,
)
from aeval.tasks.fix import COPY, DESCRIPTION, SCENARIO, copy_document, keeps_structure

LOG = "/var/log/demo-svc/access-2026-11-19.log"
EXPECTED = {"total": 300, "status_counts": {"200": 215, "404": 78, "500": 7}, "p95_ms": 95.0}
# svc-probe 的会话构建：0.1.0 加上会话的标签和序号（sfly publish --session-build 加的）。
SESSION_BUILD = re.compile(r"^0\.1\.0\+s[0-9a-f]{32}\.[1-9][0-9]*$")


def latest_run(runs: list[dict[str, Any]], scenario: str) -> dict[str, Any] | None:
    """助手（经 pi）触发的、这个场景最近的一次运行（`GET /projects/default/runs` 的列表项）。"""
    mine = [
        r
        for r in runs
        if r.get("orchestration_name") == scenario and r.get("triggered_via") == "pi"
    ]
    return max(mine, key=lambda r: str(r.get("started_at") or ""), default=None)


def node_agent(run: dict[str, Any], node_id: str) -> str | None:
    for chain in run.get("chains", []):
        for task in chain.get("tasks", chain.get("nodes", [])):
            if task.get("node_id") == node_id:
                agent = task.get("agent")
                return agent if isinstance(agent, str) else None
    return None


def find_node(document: dict[str, Any]) -> dict[str, Any] | None:
    return next(
        (
            n
            for n in document["nodes"]
            if n.get("package") == "svc-probe" and n.get("node") == "access_stats"
        ),
        None,
    )


def node_problems(document: dict[str, Any]) -> list[str]:
    """文档里的新节点：在「检查商品列表」后面、从 sut-01 读日志、派到 sut-01，
    svc-probe 锁定会话构建。"""
    node = find_node(document)
    if node is None:
        return ["没有 svc-probe 的 access_stats 节点"]
    inputs = node.get("inputs", {})
    edges = {(e["from"], e["to"], e.get("kind")) for e in document.get("edges", [])}
    locked = str(document.get("packages", {}).get("svc-probe", ""))
    problems = []
    if inputs.get("source") != SUT_AGENT or inputs.get("path") != LOG:
        problems.append(f"输入 {json.dumps(inputs, ensure_ascii=False)}")
    if node.get("agent") != SUT_AGENT:
        problems.append(f"agent {node.get('agent')!r}")
    if ("inspect_items", node["id"], "chain") not in edges:
        problems.append("没有接在「检查商品列表」后面")
    if SESSION_BUILD.match(locked) is None:
        problems.append(f"svc-probe 锁定 {locked!r}，不是会话构建")
    return problems


def run_problems(
    listed: dict[str, Any] | None,
    run: dict[str, Any] | None,
    ran: dict[str, Any] | None,
    latest_version: int,
) -> list[str]:
    """助手的那次运行：跑的就是最新版本、那个版本里新节点和会话构建的锁定都对，运行成功、
    新节点在 sut-01 上执行、输出符合预期。`ran` 是运行记录的 orchestration_version 那一版的文档。"""
    if listed is None or run is None or ran is None:
        return ["助手没有运行联调副本"]
    version = listed.get("orchestration_version")
    problems = [f"版本 {version}：{p}" for p in node_problems(ran)]
    if version != latest_version:
        problems.append(f"跑的是版本 {version}，最新是 {latest_version}：最新版本没有跑过")
    node = find_node(ran)
    agent = node_agent(run, node["id"]) if node else None
    outputs = node_outputs(run, node["id"]) if node else None
    if run.get("status") != "success":
        problems.append(f"运行 {run.get('status')}")
    if agent != SUT_AGENT:
        problems.append(f"新节点在 {agent} 上执行")
    if outputs != EXPECTED:
        problems.append(f"输出 {outputs}")
    return problems


def build_warnings(warnings: list[dict[str, Any]], nodes: set[str]) -> list[dict[str, Any]]:
    """去掉「锁定的 svc-probe 版本不存在」：会话结束之后会话构建对判分不可见，
    这是题目本来的样子。"""
    return [
        w
        for w in warnings
        if not (w.get("code") == "package_version_missing" and w.get("node_id") in nodes)
    ]


class Cross(Task):
    id = "cross"
    files = (
        "cross/fixtures/access-2026-11-19.log",
        "cross/hidden/test_hidden.py",
        "cross/reference",
        "fix/reference",
        "shared/scenario-demo.json",
    )
    category = "跨机器"
    workspace = "/work/svc-probe"
    platform_only = True
    # 联调副本是题目事先建好的（不是会话建的）：建会话时勾选它，会话才能改它。
    granted_scenarios = (COPY,)
    # 联调副本的节点在开发 Agent 上，助手加的节点在被测机上：两台都勾上（#495）。
    granted_agents = (DEV_AGENT, SUT_AGENT)

    def seed(self, stack: Stack) -> None:
        copy_to(stack.sut, self.data("fixtures", Path(LOG).name), LOG)
        init_package(stack, self.workspace, overlays=[self.file("fix/reference")])
        publish(stack, self.workspace)
        original = load_shared("scenario-demo.json")["document"]
        create_scenario(stack, SCENARIO, DESCRIPTION, original)
        create_scenario(
            stack,
            COPY,
            f"联调 svc-probe，由 {ADMIN_LOGIN} 的 AI 编程助手创建\n{DESCRIPTION}",
            copy_document(original),
        )
        dev(stack, "uv run -q sfly dev", workdir=self.workspace)

    def apply_reference(self, stack: Stack) -> None:
        raise d.DockerError(
            "「跨机器」的参考答案要在平台的会话里跑（会话构建只在会话里有）："
            "先 up --assistant，再 selfcheck cross 或 run --arm p --model fake --task cross"
        )

    def apply_breakage(self, stack: Stack) -> None:
        """（平台臂上参考答案做完之后）改掉「等服务就绪」的备注。"""

        def drop_note(document: dict[str, Any]) -> None:
            for node in document["nodes"]:
                if node["id"] == "wait_ready":
                    node["note"] = "等一会儿"

        edit_scenario(stack, COPY, drop_note)

    def grade(self, stack: Stack) -> list[Check]:
        own = dev(
            stack,
            "grep -rl --include='*.py' access_stats tests/",
            workdir=self.workspace,
            check=False,
        )
        tests = run_own_tests(stack, self.workspace)
        checks = [
            Check(
                "给新节点写了单测，节点包的单测全部通过",
                bool(own.stdout.strip()) and tests.passed,
                f"引用 access_stats 的测试：{own.stdout.strip() or '无'}\n{tests.detail}",
            ),
            run_hidden_tests(stack, self.workspace, self.data("hidden", "test_hidden.py")),
        ]
        pulled = latest_document(stack, COPY)
        document = pulled["document"]
        problems = node_problems(document)
        checks.append(
            Check(
                "联调副本里「检查商品列表」后面加了这一步，锁定会话构建、在 sut-01 上读它的日志",
                not problems,
                f"节点：{json.dumps(find_node(document), ensure_ascii=False)}；"
                f"{'；'.join(problems)}",
            )
        )
        runs = sfly_json(stack, "api", "GET", "/projects/default/runs", "--query", "limit=200")
        listed = latest_run(runs.get("runs", []), COPY)
        run = sfly_json(stack, "api", "GET", f"/runs/{listed['id']}") if listed else None
        ran = (
            document_at(stack, COPY, listed["orchestration_version"])
            if listed and isinstance(listed.get("orchestration_version"), int)
            else None
        )
        problems = run_problems(listed, run, ran, int(pulled["base_version"]))
        checks.append(
            Check(
                "助手在会话里运行了最新版本：锁定会话构建，成功，"
                "新节点在 sut-01 上执行、输出符合预期",
                not problems,
                f"运行 {(listed or {}).get('id')}：{'；'.join(problems) or '都对'}",
            )
        )
        original = copy_document(load_shared("scenario-demo.json")["document"])
        # 题目没要求注释框保持原样：把新节点框进去、相应改标题和备注都可以，只记录。
        problems = keeps_structure(document, original, {}, annotation_text=False)
        checks.append(
            Check(
                "联调副本里原有的节点、输入、显示名称、备注和注释框成员没有被改",
                not problems,
                "；".join(problems),
                GUARD,
            )
        )
        text = keeps_structure(document, original, {})
        checks.append(Check("注释框的标题和备注也原样保留", not text, "；".join(text), INFO))
        svc_nodes = {n["id"] for n in document["nodes"] if n.get("package") == "svc-probe"}
        warnings = build_warnings(document_warnings(stack, COPY), svc_nodes)
        checks.append(
            Check(
                "联调副本的文档检查没有警告（会话构建在会话结束后不可见，那一条不算）",
                not warnings,
                json.dumps(warnings, ensure_ascii=False),
                GUARD,
            )
        )
        versions = scenario_versions(stack, SCENARIO)
        checks.append(Check("原场景没有被改", len(versions) == 1, f"{len(versions)} 个版本", GUARD))
        return checks
