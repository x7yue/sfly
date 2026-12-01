"""整套（控制面 + 助手 + 工作台）冒烟的客户端（scripts/release/offline-stack.sh，#549）。

在这套环境的容器网络里运行（断网的网络不映射端口，宿主机连不上控制面），只用标准库。
会话的那一半复用评测集（#543）的函数：`aeval.e2e` 的登录、事件流的跟随、持久事件的读取和
`check_sequence`（事件顺序的检查），评测集目录由 offline-stack.sh 以只读挂在 `/aeval`，
`PYTHONPATH` 指向它。不改评测集的任何东西。

用法（环境变量：CP_URL 控制面的地址，ADMIN_LOGIN、ADMIN_PASSWORD 初始管理员）：
  stack_e2e.py credential <Agent 名字>   登录，给这台 Agent 签发 Agent 凭据，原值只写到标准输出一行
  stack_e2e.py register <Agent 名字> [秒数]  登记这台 Agent 为默认项目的工作台（用户文档
                                         「部署助手和工作台」的「登记工作台」：
                                         PUT /projects/default/workbench）：
                                         工作台第一次启动要装 Agent，用自己的 Agent 凭据
                                         连上来之前登记是 409，等它连上再登记
  stack_e2e.py ready [秒数]              等控制面说助手可以用（助手服务连得上、工作台在线、
                                         能力端口有地址）
  stack_e2e.py agent <Agent 名字> [秒数]   等这台 Agent 在项目（PROJECT）里在线
  stack_e2e.py exposure <时刻> [秒数]     等就绪状态里有晚于这个时刻（ISO 8601）测成的
                                         工作台探测结果（#498），把连得通的项目外 Agent
                                         每台一行（名字 地址）打印出来；这一轮没测成、
                                         有没测成的目标时退出码 1
  stack_e2e.py session <剧本> [--results]  用假的模型端点的剧本（`AEVAL-SCRIPT:<名字>`）建一个会话，
                                         跟到这一轮结束，检查持久事件的顺序；通过时退出码 0；
                                         --results 把每个工具的结果也打印出来
  stack_e2e.py project <项目> <显示名>     平台管理员建一个项目（POST /projects，#499）
  stack_e2e.py seed <场景名>               在项目（PROJECT）里建一个只有入口节点的场景、
                                         保存、触发一次，打印「场景 ID 运行 ID」一行
                                         （只有入口的运行不用 Agent，马上结束）
  stack_e2e.py start <剧本>                用剧本建一个会话、不等它，打印「会话 ID 状态」
                                         一行（running 或 queued：排队了说明和别的会话
                                         抢了位置）
  stack_e2e.py status <会话 ID>            打印会话此刻的状态
  stack_e2e.py finish <会话 ID> [--results]  跟着这个会话到这一轮结束，检查持久事件的顺序
                                         （同 session）

PROJECT（默认 default）决定项目内的接口发到哪个项目（两个项目的冒烟 two-projects.sh，#796）。
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from typing import Any

from aeval import e2e
from aeval.env import ADMIN_LOGIN, Stack

# 项目：骨架验收（#553）能指定，终验在两个项目上各跑一遍（#797）。
PROJECT = os.environ.get("PROJECT", "default")


class RemoteStack(Stack):
    """`aeval.e2e` 的函数只用 `cp_url` 和初始管理员的密码：
    这里控制面在容器网络里，不在宿主机的端口上。"""

    @property
    def cp_url(self) -> str:
        return os.environ["CP_URL"]


def stack() -> RemoteStack:
    # 初始管理员的登录名在评测集里是固定的（aeval_admin），offline-stack.sh 照它建。
    assert os.environ["ADMIN_LOGIN"] == ADMIN_LOGIN, (
        "ADMIN_LOGIN 要和评测集里的初始管理员登录名一致"
    )
    return RemoteStack(admin_password=os.environ["ADMIN_PASSWORD"])


def issue_credential(name: str) -> int:
    """签发 Agent 凭据要登录（管理员）：和评测环境给 Agent 签发凭据是同一个接口。
    凭据只写到标准输出。"""
    s = stack()
    request = urllib.request.Request(
        f"{s.cp_url}/projects/{PROJECT}/agents/{name}/credentials", data=b"{}", method="POST"
    )
    request.add_header("content-type", "application/json")
    request.add_header("cookie", e2e.login_cookie(s))
    request.add_header("sec-fetch-site", "same-origin")
    with urllib.request.urlopen(request, timeout=30) as response:
        issued = json.loads(response.read())
    sys.stdout.write(str(issued["token"]) + "\n")
    return 0


# 登记时「工作台还没连上来」的两个 409 错误码：等它连上再试；
# 别的错误（部署里还有没换成 Agent 凭据的 Agent、被停用……）直接失败。
REGISTER_WAIT_CODES = ("workbench_agent_unknown", "workbench_agent_not_on_credential")


def register_workbench(name: str, seconds: float) -> int:
    """登记工作台（和用户文档「部署助手和工作台」的「登记工作台」同一个接口）：
    工作台要先用自己的 Agent 凭据连上来过，之前的 409 等一等再试，等到时限还不行才失败。
    登记之后控制面只接受 Agent 凭据。"""
    s = stack()
    deadline = time.monotonic() + seconds
    while True:
        try:
            registered = e2e._request(s, "PUT", f"/projects/{PROJECT}/workbench", {"agent": name})
        except e2e.ControlPlaneError as error:
            waiting = any(code in str(error) for code in REGISTER_WAIT_CODES)
            if not waiting or time.monotonic() > deadline:
                print(f"登记工作台失败：{error}", file=sys.stderr)
                return 1
            time.sleep(2)
            continue
        print(f"已登记工作台：{json.dumps(registered, ensure_ascii=False)}")
        return 0


def wait_ready(seconds: float) -> int:
    s = stack()
    deadline = time.monotonic() + seconds
    problems = "读不到控制面的就绪状态"
    while time.monotonic() < deadline:
        try:
            page = e2e._request(s, "GET", f"/projects/{PROJECT}/sessions")
            readiness: dict[str, Any] = page.get("readiness") or {}
            if readiness.get("ready"):
                print("就绪：助手服务连得上、工作台在线、能力端口有地址")
                return 0
            problems = "；".join(str(p.get("message")) for p in readiness.get("problems") or [])
        except e2e.ControlPlaneError as error:
            problems = str(error)
        time.sleep(2)
    print(f"{seconds:.0f} 秒内助手没有就绪：{problems}", file=sys.stderr)
    return 1


def wait_agent(name: str, seconds: float) -> int:
    s = stack()
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            listed = e2e._request(s, "GET", f"/projects/{PROJECT}/agents")["agents"]
            if any(a["name"] == name and a["status"] == "online" for a in listed):
                return 0
        except e2e.ControlPlaneError:
            pass
        time.sleep(2)
    print(f"{seconds:.0f} 秒内 Agent {name} 没有在项目 {PROJECT} 里在线", file=sys.stderr)
    return 1


def wait_exposure(after: str, seconds: float) -> int:
    s = stack()
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        page = e2e._request(s, "GET", f"/projects/{PROJECT}/sessions")
        exposure = (page.get("readiness") or {}).get("exposure") or {}
        if str(exposure.get("failed_at") or "") > after:
            print(f"这一轮探测整个没测成：{exposure.get('failure')}", file=sys.stderr)
            return 1
        if str(exposure.get("checked_at") or "") > after:
            if exposure["unmeasured"]:
                print(f"有 {exposure['unmeasured']} 个没测成的目标", file=sys.stderr)
                return 1
            for item in exposure["agents"]:
                print(f"{item['agent']} {item['address']}")
            return 0
        time.sleep(2)
    print(f"{seconds:.0f} 秒内没有晚于 {after} 的探测结果", file=sys.stderr)
    return 1


def create_project(project: str, display: str) -> int:
    e2e._request(stack(), "POST", "/projects", {"id": project, "display_name": display})
    print(f"建好了项目 {project}")
    return 0


# 只有入口节点的场景：不需要 Agent，触发之后马上结束
# （两个项目的冒烟拿它当「对方项目的场景和运行」）。
ENTRY_ONLY = {
    "nodes": [{"id": "entry", "kind": "entry", "params": []}],
    "edges": [],
    "packages": {},
}


def seed(name: str) -> int:
    s = stack()
    scenario = e2e._request(s, "POST", f"/projects/{PROJECT}/orchestrations", {"name": name})
    scenario_id = str(scenario["id"])
    e2e._request(
        s,
        "POST",
        f"/orchestrations/{scenario_id}/versions",
        {"base_version": 0, "document": ENTRY_ONLY},
    )
    run = e2e._request(s, "POST", f"/orchestrations/{scenario_id}/runs", {"params": {}})
    print(f"{scenario_id} {run['id']}")
    return 0


def start_session(script: str) -> int:
    session = e2e._request(
        stack(),
        "POST",
        f"/projects/{PROJECT}/sessions",
        {"text": f"AEVAL-SCRIPT:{script} 请照剧本做。"},
    )
    print(f"{session['id']} {session['status']}")
    return 0


def session_status(session_id: str) -> int:
    print(e2e._request(stack(), "GET", f"/sessions/{session_id}")["status"])
    return 0


def run_session(script: str, show_results: bool = False) -> int:
    """建会话 → 跟事件流到这一轮结束 → 读控制面存下的持久事件，检查顺序
    （和 `aeval e2e` 同一份检查）。"""
    try:
        session = e2e._request(
            stack(),
            "POST",
            f"/projects/{PROJECT}/sessions",
            {"text": f"AEVAL-SCRIPT:{script} 请照剧本做。"},
        )
    except e2e.ControlPlaneError as error:
        print(f"  ✗ {error}")
        print("不通过：没有建成会话")
        return 1
    return finish_session(str(session["id"]), show_results)


def finish_session(session_id: str, show_results: bool = False) -> int:
    """跟着这个会话的事件流到这一轮结束，读持久事件检查顺序；--results 把工具的结果打印出来。"""
    s = stack()
    started = time.monotonic()
    problems: list[str] = []
    persisted: list[dict[str, Any]] = []
    try:
        print(f"会话 {session_id}：等这一轮结束", flush=True)
        events, waited = e2e.follow(s, session_id, started + 300)
        if waited:
            problems.append(waited)
            e2e.stop(s, session_id)
        else:
            persisted = e2e.persisted_events(s, session_id)
            problems += e2e.check_sequence(persisted)
    except e2e.ControlPlaneError as error:
        problems.append(str(error))
    sequence = " → ".join(str(e.get("type")) for e in persisted)
    print(f"事件（持久的）：{sequence}")
    # 工具的结果（已经打过码）：调用的一方按需检查里面的内容，
    # 每条一行 `结果 <序号>：…`，换行换成 `⏎`；剧本名后面加 `--results` 才打印。
    for event in persisted if show_results else []:
        if event.get("type") == "tool_result":
            text = str(event.get("text", "")).replace("\n", "⏎")
            print(f"结果 {event.get('seq')}：{text[:1500]}")
    for problem in problems:
        print(f"  ✗ {problem}")
    if problems:
        # 出了问题时把助手的话和用时也写出来（假的模型端点认不出剧本时说的话在这里）。
        for event in persisted:
            if event.get("type") == "assistant_message":
                text = str(event.get("text", "")).replace("\n", "⏎")
                print(f"  助手说（序号 {event.get('seq')}）：{text[:300]}")
    print(
        f"{'通过' if not problems else '不通过'}：事件顺序{'对' if not problems else '不对'}，"
        f"{time.monotonic() - started:.1f} 秒"
    )
    return 0 if not problems else 1


def main(argv: list[str]) -> int:
    command = argv[1] if len(argv) > 1 else ""
    if command == "credential" and len(argv) == 3:
        return issue_credential(argv[2])
    if command == "register" and len(argv) in (3, 4):
        return register_workbench(argv[2], float(argv[3]) if len(argv) > 3 else 300)
    if command == "ready":
        return wait_ready(float(argv[2]) if len(argv) > 2 else 180)
    if command == "agent" and len(argv) in (3, 4):
        return wait_agent(argv[2], float(argv[3]) if len(argv) > 3 else 300)
    if command == "exposure" and len(argv) in (3, 4):
        return wait_exposure(argv[2], float(argv[3]) if len(argv) > 3 else 120)
    if command == "session" and len(argv) in (3, 4):
        return run_session(argv[2], show_results=argv[3:] == ["--results"])
    if command == "project" and len(argv) == 4:
        return create_project(argv[2], argv[3])
    if command == "seed" and len(argv) == 3:
        return seed(argv[2])
    if command == "start" and len(argv) == 3:
        return start_session(argv[2])
    if command == "status" and len(argv) == 3:
        return session_status(argv[2])
    if command == "finish" and len(argv) in (3, 4):
        return finish_session(argv[2], show_results=argv[3:] == ["--results"])
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
