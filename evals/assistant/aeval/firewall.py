"""评测环境的出网名单（`up --egress`，#795）：`fw` 容器用部署的工作台镜像（deploy/workbench：
同一个 firewall.py 和 iptables，不另写一份），dev 共用它的网络命名空间。"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

from aeval import docker as d
from aeval.images import SOURCE_LABEL, needs_build, source_hash

if TYPE_CHECKING:
    from aeval.env import Stack

# 默认按 deploy/workbench 构建成这个名字，CI 里直接用 package job 构建好的。
DEFAULT_IMAGE = "sfly-aeval-firewall"
READY = "http://127.0.0.1:47123/"
# 仓库里的 deploy/workbench；评测目录挂在容器的 /aeval 时这个路径不存在，不会用到。
DIR = Path(__file__).resolve().parent.parent.parent.parent / "deploy" / "workbench"


def ensure_image(stack: Stack, log: Any = print) -> None:
    """出网名单的镜像：默认的名字按 deploy/workbench 构建（源文件变了重新构建）；
    别的名字（例如 CI 里的 sfly-workbench:smoke）要事先准备好。"""
    image = stack.firewall_image
    if image != DEFAULT_IMAGE:
        if not d.exists("image", image):
            raise d.DockerError(f"没有出网名单的镜像 {image}")
        return
    wanted = source_hash([DIR])
    if wanted is None:
        # 离线包里没有仓库的 deploy/：用包里带的镜像。
        if not d.exists("image", image):
            raise d.DockerError(f"没有出网名单的镜像 {image}，也没有 {DIR}")
        return
    if not needs_build(image, wanted):
        return
    log(f"构建出网名单的镜像 {image}（deploy/workbench）")
    args = ["build", "-t", image, "--label", f"{SOURCE_LABEL}={wanted}"]
    if os.environ.get("AEVAL_DEBIAN_MIRROR"):
        args += ["--build-arg", f"DEBIAN_MIRROR={os.environ['AEVAL_DEBIAN_MIRROR']}"]
    d.docker(*args, str(DIR), timeout=3600)


def allowlist(stack: Stack) -> dict[str, str]:
    """出网名单的设置（deploy/workbench/firewall.py 读的变量）：控制面（含网关 50051）、
    两个镜像（评测自带的镜像站或给的内网镜像）、模型端点（假的、宿主机的转发口）、
    被测服务的 HTTP 端口。
    被测机的 Agent 端口（50052）不在里面：跨机器的节点经会话构建派到被测机上跑（#795）。"""
    from aeval.env import SERVICE_PORT  # env 在模块顶部导入本模块

    return {
        "SFLY_WORKBENCH_URL": "http://sfly.internal:8080",
        "SFLY_PUBLIC_URL": "http://sfly.internal:8080",
        "SFLY_PYPI_MIRROR": stack.pypi_mirror,
        "SFLY_GITHUB_RELEASE_MIRROR": stack.github_mirror,
        "SFLY_WORKBENCH_EGRESS": (
            f"fake-model.internal:8100 host.docker.internal:18900 sut:{SERVICE_PORT}"
        ),
    }


def start(stack: Stack) -> None:
    """出网名单的容器：网络别名、主机名是 dev（dev 共用它的网络命名空间，别的容器照旧连 dev），
    和 compose 里一样以 root 运行、只加 NET_ADMIN。单独重启 dev 时网络命名空间还是它的，
    名单照旧。"""
    stack._run(
        "fw",
        stack.firewall_image,
        [],
        aliases=["dev"],
        hostname="dev",
        env=allowlist(stack),
        extra=[
            "--user",
            "root",
            "--cap-drop",
            "ALL",
            "--cap-add",
            "NET_ADMIN",
            "--entrypoint",
            "/usr/local/bin/sfly-workbench-firewall",
            "--add-host",
            "host.docker.internal:host-gateway",
            # dev 的 Agent 在这个网络命名空间里监听：端口归它。
            *d.AGENT_PORT_RESERVED,
        ],
    )
    wait(stack)


def wait(stack: Stack, timeout: float = 60) -> None:
    """等出网名单写好本次的规则（和工作台入口一样问 127.0.0.1:47123，不走代理）。"""
    fw = stack.name("fw")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        ready = d.docker(
            "exec",
            fw,
            "curl",
            "-q",
            "--noproxy",
            "*",
            "-fsS",
            "-o",
            "/dev/null",
            READY,
            check=False,
        )
        if ready.returncode == 0:
            return
        if not d.container_running(fw):
            logs = d.docker("logs", "--tail", "20", fw, check=False)
            raise d.DockerError("出网名单的容器退出了：\n" + logs.stdout + logs.stderr)
        time.sleep(1)
    raise d.DockerError(f"出网名单 {timeout:.0f} 秒内没有写好规则")


def exists(stack: Stack) -> bool:
    """这个槽位是 `up --egress` 起的（之后的命令照着容器的实际情况）。"""
    return d.exists("container", stack.name("fw"))


def refresh(stack: Stack) -> None:
    """reset 里控制面重建过，地址可能变了，名单 60 秒才重新解析一次：重启出网名单（马上按现在的地址
    写规则）、等它写好，dev 再重启一次，进到它新的网络命名空间里。"""
    d.docker("restart", "-t", "2", stack.name("fw"))
    wait(stack)
    d.docker("restart", "-t", "2", stack.dev)
