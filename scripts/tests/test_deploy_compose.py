"""deploy/docker-compose.yml：只有控制面一个服务，变量齐了就能展开，端口只映射控制面的两个。

用 `docker compose config --format json`（compose 自己解析、展开变量）检查，
不起任何容器；没有 docker compose 时跳过。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

DEPLOY = Path(__file__).resolve().parents[2] / "deploy"
# 控制面必填的两项（docker-compose.yml 里是 ${变量:?}）。其余都不设，不设时必须能展开。
REQUIRED = {
    "DATABASE_URL": "postgres://sfly:secret@db.internal:5432/sfly",
    "SFLY_PUBLIC_URL": "http://sfly.internal:8080",
}
pytestmark = pytest.mark.skipif(
    shutil.which("docker") is None
    or subprocess.run(["docker", "compose", "version"], capture_output=True).returncode != 0,
    reason="需要 docker compose",
)


def compose_command(
    tmp_path: Path,
    variables: dict[str, str],
) -> subprocess.CompletedProcess[str]:
    """`docker compose config` 的结果。"""
    # 空的 env 文件：不读部署者放在 deploy/ 里的 .env。
    empty = tmp_path / "empty.env"
    empty.write_text("")
    env = {key: os.environ[key] for key in ("PATH", "HOME", "DOCKER_HOST") if key in os.environ}
    env.update(variables)
    compose_file = str(DEPLOY / "docker-compose.yml")
    command = ["docker", "compose", "--env-file", str(empty), "-f", compose_file]
    command += ["config", "--format", "json"]
    return subprocess.run(command, env=env, capture_output=True, text=True, cwd=tmp_path)


def render(tmp_path: Path, variables: dict[str, str]) -> dict[str, Any]:
    result = compose_command(tmp_path, variables)
    assert result.returncode == 0, result.stderr
    rendered: dict[str, Any] = json.loads(result.stdout)
    return rendered


def environment(service: dict[str, Any]) -> dict[str, str]:
    values: dict[str, str] = service.get("environment", {})
    return values


def test_only_the_control_plane_exists(tmp_path: Path) -> None:
    config = render(tmp_path, REQUIRED)

    assert list(config["services"]) == ["sfly"]
    # 卷只有控制面的数据卷。
    assert list(config["volumes"]) == ["sfly-data"]


def test_the_control_plane_publishes_its_two_ports_only(tmp_path: Path) -> None:
    services = render(tmp_path, REQUIRED)["services"]

    # 控制面映射 HTTP 和 Agent 网关两个端口。
    assert len(services["sfly"]["ports"]) == 2


def test_the_old_shared_agent_token_does_not_reach_the_control_plane(tmp_path: Path) -> None:
    # #848 起 SFLY_AGENT_TOKEN 不再支持，设了非空值控制面启动就报错；compose 也不再传它，
    # 这样旧 .env 里还留着的值不会让升级后的控制面起不来。
    shared = "shared-agent-token-value-0123456789"
    services = render(tmp_path, {**REQUIRED, "SFLY_AGENT_TOKEN": shared})["services"]

    assert "SFLY_AGENT_TOKEN" not in environment(services["sfly"])


def test_each_required_variable_is_required(tmp_path: Path) -> None:
    # ${变量:?}：少了哪一个，docker compose 就报错，不会带着空值起控制面。
    for missing in REQUIRED:
        rest = {key: value for key, value in REQUIRED.items() if key != missing}
        result = compose_command(tmp_path, rest)
        assert result.returncode != 0, missing
        assert missing in result.stderr, missing
