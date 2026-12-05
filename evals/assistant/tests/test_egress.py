"""评测环境的出网名单（`up --egress`，#795）：dev 的网络命名空间归出网名单的容器，
名单是部署用的同一个 firewall.py，reset 之后仍然在。docker 调用都换成记录，不起容器；
真的起容器的一遍在 CI 的平台臂里。"""

from __future__ import annotations

import argparse
import importlib.util
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest
from aeval import ci, cli, firewall
from aeval import docker as d
from aeval.cli import _stack
from aeval.env import Stack

FW = "sfly-aeval-9-fw"
DEV = "sfly-aeval-9-dev"


class Recorder:
    """记下每次 docker 调用；`containers` 里的容器当作存在、在运行，出网名单一问就就绪。"""

    def __init__(self, containers: set[str]) -> None:
        self.containers = containers
        self.calls: list[tuple[str, ...]] = []

    def docker(
        self, *args: str, check: bool = True, env: Mapping[str, str] | None = None, **_: Any
    ) -> subprocess.CompletedProcess[str]:
        self.calls.append(args)
        if args[:2] == ("container", "inspect"):
            return subprocess.CompletedProcess(args, 0 if args[2] in self.containers else 1, "", "")
        if args[:1] == ("inspect",) and "{{.State.Running}}" in args:
            return subprocess.CompletedProcess(args, 0, "true\n", "")
        if args[:1] == ("run",):
            self.containers.add(args[args.index("--name") + 1])
        return subprocess.CompletedProcess(args, 0, "", "")

    def run_args(self, name: str) -> tuple[str, ...]:
        return next(c for c in self.calls if c[:1] == ("run",) and name in c)

    def index(self, call: tuple[str, ...]) -> int:
        return self.calls.index(call)


@pytest.fixture(autouse=True)
def data_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    monkeypatch.setattr("aeval.env.DATA_HOME", tmp_path)
    return tmp_path


def quiet(monkeypatch: pytest.MonkeyPatch, containers: set[str]) -> Recorder:
    """up、reset 里和出网名单无关的步骤（装 Agent、控制面、助手……）什么都不做。"""
    recorder = Recorder(containers)
    monkeypatch.setattr(d, "docker", recorder.docker)
    monkeypatch.setattr(d, "sh", lambda *a, **k: subprocess.CompletedProcess(a, 0, "", ""))
    for name in (
        "ensure_images",
        "ensure_network",
        "_start_postgres",
        "_install_agents",
        "_renew_agent_credentials",
        "_login_cli",
        "start_agents",
        "stop_agents",
        "wait_agents",
        "start_service",
    ):
        monkeypatch.setattr(Stack, name, lambda self, *a, **k: None)
    monkeypatch.setattr(
        Stack, "_start_control_plane", lambda self: recorder.calls.append(("start-cp",))
    )
    monkeypatch.setattr("aeval.env.copy_scripts", lambda *a, **k: None)
    monkeypatch.setattr(firewall, "ensure_image", lambda *a, **k: None)
    return recorder


def test_up_with_egress_puts_dev_in_the_firewalls_network_namespace(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorder = quiet(monkeypatch, set())
    Stack(slot=9, egress=True).up(log=lambda _: None)
    fw = recorder.run_args(FW)
    # 和 compose 一样：部署的工作台镜像、以 root 运行、只加 NET_ADMIN、入口是 firewall.py；
    # 别的容器照旧按 dev 连到这个网络命名空间（能力端口），主机名也是 dev。
    assert firewall.DEFAULT_IMAGE in fw
    assert fw[fw.index("--entrypoint") + 1] == "/usr/local/bin/sfly-workbench-firewall"
    assert ("--user", "root") == fw[fw.index("--user") : fw.index("--user") + 2]
    assert fw[fw.index("--cap-drop") + 1] == "ALL" and fw[fw.index("--cap-add") + 1] == "NET_ADMIN"
    assert fw[fw.index("--network-alias") + 1] == "dev" and fw[fw.index("--hostname") + 1] == "dev"
    dev = recorder.run_args(DEV)
    assert dev[dev.index("--network") + 1] == f"container:{FW}"
    assert "--hostname" not in dev and "--network-alias" not in dev and "--add-host" not in dev
    # 先有规则，再有 dev：出网名单应答就绪之后才起 dev。
    ready = next(c for c in recorder.calls if c[:2] == ("exec", FW))
    assert ready[-1] == "http://127.0.0.1:47123/" and ("--noproxy", "*") == ready[4:6]
    assert recorder.index(fw) < recorder.index(ready) < recorder.index(dev)


RESERVE = ("--sysctl", "net.ipv4.ip_local_reserved_ports=50052")


def has_reserved_agent_port(args: tuple[str, ...]) -> bool:
    return any(args[i : i + 2] == RESERVE for i in range(len(args)))


def test_the_containers_owning_a_network_namespace_reserve_the_agent_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Agent 的 50052 在系统分配本地端口的范围里，出站连接用着它时 Agent 绑不上（#1047）：
    # 带出网名单时 dev 的 Agent 在 fw 的网络命名空间里（留在 fw 上，dev 自己设不了），
    # 被测机自己有一个。
    recorder = quiet(monkeypatch, set())
    Stack(slot=9, egress=True).up(log=lambda _: None)
    assert has_reserved_agent_port(recorder.run_args(FW))
    assert not has_reserved_agent_port(recorder.run_args(DEV))
    assert has_reserved_agent_port(recorder.run_args("sfly-aeval-9-sut"))


def test_without_egress_both_agent_containers_reserve_the_agent_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorder = quiet(monkeypatch, set())
    Stack(slot=9).up(log=lambda _: None)
    assert has_reserved_agent_port(recorder.run_args(DEV))
    assert has_reserved_agent_port(recorder.run_args("sfly-aeval-9-sut"))


def test_up_without_egress_keeps_dev_on_the_slot_network_and_drops_an_old_firewall(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    recorder = quiet(monkeypatch, set())
    Stack(slot=9).up(log=lambda _: None)
    dev = recorder.run_args(DEV)
    assert dev[dev.index("--network") + 1] == "sfly-aeval-9"
    assert ("rm", "-f", FW) in recorder.calls
    assert not any(c[:1] == ("run",) and FW in c for c in recorder.calls)


def test_reset_rewrites_the_rules_for_the_new_control_plane_and_puts_dev_back_in(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 控制面在 reset 里重建（地址可能变）：重启出网名单、等它写好规则，
    # dev 再重启进新的网络命名空间。
    recorder = quiet(monkeypatch, {FW, DEV})
    Stack(slot=9).reset()
    cp = recorder.index(("start-cp",))
    restart_fw = recorder.index(("restart", "-t", "2", FW))
    ready = next(i for i, c in enumerate(recorder.calls) if c[:2] == ("exec", FW))
    dev = [i for i, c in enumerate(recorder.calls) if c[:1] == ("restart",) and DEV in c]
    # dev 先和不开名单时一样重启一次，最后再重启一次进到 fw 新的网络命名空间。
    assert len(dev) == 2 and dev[0] < cp < restart_fw < ready < dev[1]


def test_reset_without_a_firewall_does_not_touch_one(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = quiet(monkeypatch, {DEV})
    Stack(slot=9).reset()
    assert not any(FW in c for c in recorder.calls if c[:1] in {("restart",), ("exec",)})


def test_down_removes_the_firewall_after_dev(monkeypatch: pytest.MonkeyPatch) -> None:
    recorder = quiet(monkeypatch, set())
    Stack(slot=9).down()
    assert recorder.index(("rm", "-f", DEV)) < recorder.index(("rm", "-f", FW))


def test_the_flag_and_the_image_come_from_up() -> None:
    stack = _stack(argparse.Namespace(slot=9, command="up", egress=True, firewall_image=None))
    assert stack.egress and stack.firewall_image == firewall.DEFAULT_IMAGE
    stack = _stack(
        argparse.Namespace(slot=9, command="up", egress=True, firewall_image="sfly-workbench:smoke")
    )
    assert stack.firewall_image == "sfly-workbench:smoke"


def deploy_firewall() -> Any:
    spec = importlib.util.spec_from_file_location("deploy_firewall", firewall.DIR / "firewall.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["deploy_firewall"] = module
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    ("pypi", "github"),
    [
        ("http://mirror.internal:8000/pypi/simple", "http://mirror.internal:8000/github-release"),
        ("https://pypi.example.net/simple", "https://github.example.net/release"),
    ],
)
def test_the_allowlist_is_accepted_by_the_deploy_firewall_and_leaves_out_the_agent_port(
    pypi: str, github: str
) -> None:
    # 名单交给部署用的同一个 firewall.py 解析（写错了它会让容器起不来）：放行控制面和网关、镜像站、
    # 模型端点、被测服务的 HTTP 端口；被测机的 Agent 端口不放行。
    deploy = deploy_firewall()
    env = firewall.allowlist(Stack(slot=9, pypi_mirror=pypi, github_mirror=github))
    entries = {(e.host, e.port) for e in deploy.allowlist(env)}
    assert {("sfly.internal", 8080), ("sfly.internal", 50051), ("sut", 9000)} <= entries
    assert {("fake-model.internal", 8100), ("host.docker.internal", 18900)} <= entries
    assert pypi.split("/")[2].split(":")[0] in {host for host, _ in entries}
    assert not any(port == 50052 for _, port in entries)


@pytest.mark.parametrize(
    ("argv", "tasks"),
    [
        ([], ci.TASK_IDS),
        (["--task", "cross"], ("cross",)),
        (["--task", "write", "--task", "daemon"], ("write", "daemon")),
    ],
)
def test_ci_runs_the_chosen_tasks(
    monkeypatch: pytest.MonkeyPatch, argv: list[str], tasks: tuple[str, ...]
) -> None:
    # CI 分两段：先不带名单跑别的四道，再开着名单只跑「跨机器」。
    stack = Stack(slot=9)
    monkeypatch.setattr(cli, "_stack", lambda _args: stack)
    seen: list[tuple[str, ...]] = []

    def run(_stack: Stack, _results: Path, chosen: tuple[str, ...]) -> int:
        seen.append(chosen)
        return 0

    monkeypatch.setattr(ci, "run", run)
    assert cli.main(["ci", "--results", "/tmp/unused", *argv]) == 0
    assert seen == [tasks]
