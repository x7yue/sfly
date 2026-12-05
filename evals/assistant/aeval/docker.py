"""调用 docker 命令行的薄封装：命令失败时带上失败的原因抛出，便于定位。"""

from __future__ import annotations

import os
import re
import subprocess
from collections.abc import Mapping, Sequence
from pathlib import Path


class DockerError(RuntimeError):
    pass


#: 装了 Agent 的容器要带上它（`docker run` 的参数）：Agent 默认监听 50052，它在系统分配本地端口的
#: 范围（32768–60999）里。同一个网络命名空间里别的出站连接（健康检查的 curl、安装时的下载）
#: 恰好用过它、还在 60 秒的 TIME_WAIT 里时，Agent 绑不上，能力端口一直连不上（#1047）。
#: 留出来，系统就不会分配它。共用别的容器网络命名空间（`--network container:`）的容器不能带。
AGENT_PORT_RESERVED = ("--sysctl", "net.ipv4.ip_local_reserved_ports=50052")


def failure_reason(output: str) -> list[str]:
    """从 docker 的输出里取失败的原因。

    docker build 失败时，末尾的摘要只留失败那一步的最后几行（npm 的真正原因常在前面），
    所以取那一步的完整输出，再加上 Dockerfile 里出错的位置；重试过几次时只看最后一次。
    别的命令取最后 15 行。
    """
    lines = output.strip().splitlines()
    errors = [i for i, line in enumerate(lines) if re.match(r"#\d+ ERROR: ", line)]
    if not errors:
        return lines[-15:]
    end = errors[-1]
    step = lines[end].split(" ", 1)[0] + " "
    # 这一步从 `#N [2/3] RUN …` 开始；并行的几步的输出会交错，只挑这一步的行。
    start = max((i for i in range(end) if lines[i].startswith(step + "[")), default=end)
    failed = [line for line in lines[start : end + 1] if line.startswith(step)]
    places = [i for i, line in enumerate(lines) if re.match(r"\S*Dockerfile\S*:\d+$", line)]
    where = lines[places[-1] :] if places and places[-1] > end else lines[-15:]
    return [*failed, "------", *where]


def docker(
    *args: str,
    check: bool = True,
    input_text: str | None = None,
    timeout: float | None = None,
    env: Mapping[str, str] | None = None,
    retry: Path | None = None,
) -> subprocess.CompletedProcess[str]:
    """`env`：加给 docker 命令行进程的环境变量。凭据用它，配合参数里只写名字的 `-e 名字`：
    值不出现在命令行参数里（`ps` 看得到参数），出错时也不会被带进异常。

    `retry`：从外部下载东西的命令（docker build），给仓库里 scripts/retry.sh 的路径（由调用方给：
    这个模块也会单独挂进容器里用，那里没有仓库）。在 CI 里经它运行，和 CI 里别的下载用同一套判断：
    能恢复的网络错误等一会儿再试，404 这类确定的失败马上报出来；它说再试了的话写在标准输出，
    不截下来，直接进日志。CI 里找不到它时报错，不悄悄只跑一次。CI 外照旧只跑一次。
    """
    argv = ["docker", *args]
    if retry is not None and os.environ.get("GITHUB_ACTIONS") != "true":
        retry = None
    if retry is not None:
        if not retry.is_file():
            raise DockerError(f"docker {' '.join(args[:3])} … 要经 {retry} 重试，这个文件不存在")
        argv = ["bash", str(retry), *argv]
    result = subprocess.run(
        argv,
        input=input_text,
        stdout=None if retry is not None else subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
        env={**os.environ, **env} if env else None,
    )
    if check and result.returncode != 0:
        reason = failure_reason(result.stderr or result.stdout or "")
        raise DockerError(
            f"docker {' '.join(args[:3])} … 退出码 {result.returncode}\n" + "\n".join(reason)
        )
    return result


def exists(kind: str, name: str) -> bool:
    return docker(kind, "inspect", name, check=False).returncode == 0


def container_running(name: str) -> bool:
    result = docker("inspect", "--format", "{{.State.Running}}", name, check=False)
    return result.returncode == 0 and result.stdout.strip() == "true"


def sh(
    container: str,
    script: str,
    *,
    env: Mapping[str, str] | None = None,
    secret_env: Mapping[str, str] | None = None,
    input_text: str | None = None,
    workdir: str | None = None,
    check: bool = True,
    timeout: float | None = None,
) -> subprocess.CompletedProcess[str]:
    """在容器里用 bash 执行一段脚本（以 root、登录 shell 的 PATH 运行）。

    凭据不要放进命令行参数（宿主机上 `ps` 看得到参数）：环境变量用 `secret_env`
    （参数里只写 `-e 名字`，值经 docker 命令行进程的环境带进去），
    别的用 `input_text` 经标准输入给脚本。
    """
    args: list[str] = ["exec", "-i"]
    for key, value in (env or {}).items():
        args += ["-e", f"{key}={value}"]
    for key in secret_env or {}:
        args += ["-e", key]
    if workdir:
        args += ["-w", workdir]
    args += [container, "bash", "-lc", script]
    return docker(*args, check=check, timeout=timeout, input_text=input_text, env=secret_env)


def detach(container: str, argv: Sequence[str]) -> None:
    docker("exec", "-d", container, *argv)


def copy_in(src: str, container: str, dest: str) -> None:
    docker("cp", src, f"{container}:{dest}")


def copy_out(container: str, src: str, dest: str, check: bool = True) -> bool:
    return docker("cp", f"{container}:{src}", dest, check=check).returncode == 0
