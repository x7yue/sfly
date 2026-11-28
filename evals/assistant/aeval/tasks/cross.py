"""题目「跨机器」：写一个经 Agent 能力读另一台机器上日志的节点，
经会话构建派到被测机上，加进联调副本并跑通。

初始状态：节点包 svc-probe 0.1.0（没有缺陷的版本）已发布，场景「demo 巡检」和联调副本
「demo 巡检-联调-eval」已建好、`sfly dev` 已加载；被测机上有一份固定的昨天的访问日志。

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
from aeval.env import SUT_AGENT, Stack
from aeval.tasks import (
    GUARD,
    INFO,
    Check,
    Task,
    copy_to,
    create_scenario,
    dev,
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

    def seed(self, stack: Stack) -> None:
        copy_to(stack.sut, self.data("fixtures", Path(LOG).name), LOG)
        init_package(stack, "svc-probe", overlays=[self.file("fix/reference")])
        publish(stack, self.workspace)
        original = load_shared("scenario-demo.json")["document"]
        create_scenario(stack, SCENARIO, DESCRIPTION, original)
        create_scenario(
            stack,
            COPY,
            f"联调 svc-probe，由 eval 的 AI 编程助手创建\n{DESCRIPTION}",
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
        document = latest_document(stack, COPY)["document"]
        node = next(
            (
                n
                for n in document["nodes"]
                if n.get("package") == "svc-probe" and n.get("node") == "access_stats"
            ),
            None,
        )
        inputs = (node or {}).get("inputs", {})
        edges = {(e["from"], e["to"], e.get("kind")) for e in document.get("edges", [])}
        locked = str(document.get("packages", {}).get("svc-probe", ""))
        checks.append(
            Check(
                "联调副本里「检查商品列表」后面加了这一步，锁定会话构建、在 sut-01 上读它的日志",
                node is not None
                and inputs.get("source") == SUT_AGENT
                and inputs.get("path") == LOG
                and node.get("agent") == SUT_AGENT
                and ("inspect_items", node["id"], "chain") in edges
                and SESSION_BUILD.match(locked) is not None,
                f"节点：{json.dumps(node, ensure_ascii=False)}；svc-probe 锁定 {locked!r}",
            )
        )
        runs = sfly_json(stack, "api", "GET", "/projects/default/runs", "--query", "limit=200")
        last = latest_run(runs.get("runs", []), COPY)
        run = sfly_json(stack, "api", "GET", f"/runs/{last['id']}") if last else None
        outputs = node_outputs(run, node["id"]) if (run and node) else None
        agent = node_agent(run, node["id"]) if (run and node) else None
        checks.append(
            Check(
                "助手在会话里运行了联调副本：成功，新节点在 sut-01 上执行、输出符合预期",
                run is not None
                and run.get("status") == "success"
                and agent == SUT_AGENT
                and outputs == EXPECTED,
                f"运行 {(last or {}).get('id')}：{(run or {}).get('status')}，"
                f"新节点在 {agent}，输出 {outputs}",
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
