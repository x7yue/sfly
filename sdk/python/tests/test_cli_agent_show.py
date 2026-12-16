"""`sfly agent show` 和 `sfly agent list` 的主机读数（#287）。

假控制面（http.server）按契约（`packages/schema/src/http/agents.ts` 的 `AgentView`）回答
`GET /projects/default/agents` 和 `GET /projects/default/agents/<名称>`：
- `show` 的人类可读输出写出主机、CPU、内存、磁盘、快照时间和每个任务的占用；
- 三种「没有数据」和控制台同一套口径：从来没有收到过（`host` 为 null）、这一项没采到、
  完整；过期（`host_stale`）是独立的一维；
- `--json` 顶层就是 `AgentView` 的字段，不包一层；
- 旧版本控制面没有 `host` 字段时照常输出，当成从来没有收到过；
- `list` 多出 CPU、内存、磁盘三列，没有快照的写「—」。
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from serving import serve_in_background, stop_server

from sfly.cli import main

PERSONAL = "sfly_pat_" + "00112233445566778899aabbccddeeff"
# 控制面时间（响应头 x-sfly-time）：相对时间都按它算，不看本机时钟。
NOW = "2026-12-16T10:00:45.000Z"
GiB = 1024**3


def _disk(
    mount: str,
    *,
    total: int,
    available: int,
    used_percent: float,
    agent_home: bool = False,
) -> dict[str, Any]:
    return {
        "mount_point": mount,
        "device": "/dev/vda1",
        "fs_type": "ext4",
        "total_bytes": total,
        "available_bytes": available,
        "used_bytes": total - available,
        "used_percent": used_percent,
        "inode_used_percent": 12.0,
        "agent_home": agent_home,
    }


def _ready_host() -> dict[str, Any]:
    return {
        "host": {
            "hostname": "build-01",
            "os_pretty_name": "Debian GNU/Linux 13",
            "kernel_release": "6.8.0-45-generic",
            "cpu_count": 16,
            "uptime_seconds": 9 * 86_400 + 3 * 3600,
        },
        "cpu": {"percent": 18.5, "load1": 0.42, "load5": 0.35, "load15": 0.30},
        "memory": {
            "total_bytes": 16 * GiB,
            "available_bytes": 6 * GiB,
            "used_bytes": 10 * GiB,
            "used_percent": 62.5,
            "swap_total_bytes": 4 * GiB,
            "swap_used_bytes": 1 * GiB,
        },
        "disks": [
            _disk("/", total=50 * GiB, available=30 * GiB, used_percent=40.0),
            _disk(
                "/home/qa/.local/share/sfly",
                total=50 * GiB,
                available=20 * GiB,
                used_percent=60.0,
                agent_home=True,
            ),
        ],
        "tasks": [
            {
                "task_id": "task-1",
                "attempt": 2,
                "processes": 3,
                "cpu_percent": 12.5,
                "rss_bytes": 96 * 1024**2,
            },
            # 同一次任务的上一回尝试：不能拿来充当下一次尝试的占用。
            {
                "task_id": "task-1",
                "attempt": 1,
                "processes": 9,
                "cpu_percent": 99.0,
                "rss_bytes": 999 * 1024**2,
            },
        ],
        "problems": [],
    }


def _task(
    status: str,
    *,
    chain_name: str | None,
    attempt: int = 2,
    display_name: str | None = "浸泡",
) -> dict[str, Any]:
    task = {
        "task_id": "task-1",
        "run_id": "5e2d1c7a-9f00-4c11-8a22-1234567890ab",
        "orchestration_id": "orchestration-1",
        "orchestration_name": "撮合压测",
        "node_id": "soak",
        "node_type": "matching/soak",
        "chain_instance_id": "chain-1",
        "chain_name": chain_name,
        "attempt": attempt,
    }
    if display_name is not None:
        task["display_name"] = display_name
    if status == "queued":
        task["queued_at"] = "2026-12-16T10:00:15.000Z"
        task["queue_expires_at"] = "2026-12-16T10:15:15.000Z"
    else:
        task["status"] = status
        task["started_at"] = "2026-12-16T09:57:35.000Z"
        task["current_action"] = None
        task["progress"] = None
    return task


def _agent(
    name: str = "build-01",
    *,
    host: dict[str, Any] | None,
    measured_at: str | None = "2026-12-16T10:00:30.000Z",
    stale: bool = False,
    running: list[dict[str, Any]] | None = None,
    queued: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "name": name,
        "status": "online",
        "info": {
            "agent_version": "0.5.0",
            "os": "linux",
            "arch": "x86_64",
            "slots": 2,
            "installed_packages": [],
        },
        "last_seen_at": "2026-12-16T10:00:40.000Z",
        "preparing_since": None,
        "installed_packages": [],
        "install": None,
        "dev_packages": [],
        "dev_packages_reported_at": None,
        "running_tasks": running or [],
        "queued_tasks": queued or [],
        "version_mismatch": False,
        "update": {"state": "none", "remaining_tasks": 0, "reason": ""},
        "clock_offset": None,
        "host": host,
        "host_measured_at": measured_at,
        "host_stale": stale,
        "referencing_orchestrations": 1,
        "capabilities": [],
        "endpoint": {"address": "10.0.0.5", "address_source": "connection", "port": 50051},
        "auth_kind": "agent",
        "disabled_at": None,
    }


class FakeControlPlane:
    """列表和详情回给定的 Agent；响应头带控制面时间。"""

    def __init__(self, agents: list[dict[str, Any]]) -> None:
        self.requests: list[str] = []
        by_name = {agent["name"]: agent for agent in agents}
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                outer.requests.append(self.path)
                if self.path == "/projects/default/agents":
                    body: Any = {
                        "agents": agents,
                        "control_plane_version": "0.5.0",
                        "min_agent_version": "0.4.0",
                        "rejected_agents": [],
                    }
                elif self.path.startswith("/projects/default/agents/"):
                    name = self.path.rsplit("/", 1)[1]
                    if name not in by_name:
                        self.send_response(404)
                        self.end_headers()
                        return
                    body = by_name[name]
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                data = json.dumps(body, ensure_ascii=False).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("x-sfly-time", NOW)
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        serve_in_background(self.httpd)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self) -> None:
        stop_server(self.httpd)


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SFLY_HOME", str(tmp_path / "sfly-home"))
    monkeypatch.delenv("SFLY_CONTROL_PLANE_URL", raising=False)
    monkeypatch.setenv("SFLY_API_TOKEN", PERSONAL)


def _plane(agents: list[dict[str, Any]]) -> Iterator[FakeControlPlane]:
    fake = FakeControlPlane(agents)
    yield fake
    fake.close()


def run(
    plane: FakeControlPlane,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    *argv: str,
) -> tuple[int, str, str]:
    monkeypatch.setenv("SFLY_SERVER", plane.url)
    code = main(["agent", *argv])
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def test_never_reported_writes_one_line(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """`host` 为 null（旧版本 Agent 或从没上报过）：只有一行「还没有收到过快照」，状态照写。"""
    plane = FakeControlPlane([_agent(host=None, measured_at=None)])
    try:
        code, out, err = run(plane, monkeypatch, capsys, "show", "build-01")
        assert code == 0, err
        assert "还没有收到过快照" in out
        assert "（在线）" in out
        assert "— 这轮没采到" not in out
        assert "已过期" not in out
    finally:
        plane.close()


def test_partial_writes_not_collected_for_each_item(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """快照在、但主机信息 / CPU / 内存 / 磁盘没采到：每一项写「— 这轮没采到」，采集问题照写。"""
    host = {
        "host": None,
        "cpu": None,
        "memory": None,
        "disks": [],
        "tasks": [],
        "problems": ["磁盘: 读取超时", "内存: 读不到 /proc/meminfo"],
    }
    plane = FakeControlPlane([_agent(host=host)])
    try:
        code, out, err = run(plane, monkeypatch, capsys, "show", "build-01")
    finally:
        plane.close()
    assert code == 0, err
    assert out.count("— 这轮没采到") == 4
    assert "磁盘: 读取超时；内存: 读不到 /proc/meminfo" in out


def test_ready_writes_every_reading(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """完整的一份快照：主机、CPU 与三个 load、内存与交换、每块磁盘，SFLY_HOME 那块单独标出。"""
    plane = FakeControlPlane([_agent(host=_ready_host())])
    try:
        code, out, err = run(plane, monkeypatch, capsys, "show", "build-01")
    finally:
        plane.close()
    assert code == 0, err
    assert "build-01 · Debian GNU/Linux 13 · 6.8.0-45-generic · 16 核 · 运行 9 天 3 小时" in out
    assert "18.5% · 负载 0.42 / 0.35 / 0.30" in out
    assert "62.5%" in out
    assert "已用 10.0 GB / 共 16.0 GB" in out
    assert "可用 6.0 GB" in out
    assert "交换 1.0 GB / 4.0 GB" in out
    assert "/  40.0% · 已用 20.0 GB / 共 50.0 GB · 可用 30.0 GB" in out
    assert (
        "/home/qa/.local/share/sfly  60.0% · 已用 30.0 GB / 共 50.0 GB · 可用 20.0 GB（SFLY_HOME）"
    ) in out
    assert "快照     15 秒前" in out
    assert "已过期" not in out


def test_stale_is_its_own_dimension(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """读数完整也可能过期：写「已过期」并给出理由，不等于「这轮没采到」。"""
    plane = FakeControlPlane(
        [_agent(host=_ready_host(), measured_at="2026-12-16T10:00:00.000Z", stale=True)]
    )
    try:
        code, out, err = run(plane, monkeypatch, capsys, "show", "build-01")
    finally:
        plane.close()
    assert code == 0, err
    assert "快照     45 秒前 · 已过期（每 10 秒采一次，超过 3 个间隔没有新快照就算过期）" in out
    assert "这轮没采到" not in out


def test_tasks_show_scenario_run_chain_node_attempt_and_usage(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """正在执行和排队的任务都要有；占用按 task_id + 尝试号对，不拿上一回尝试的数。"""
    plane = FakeControlPlane(
        [
            _agent(
                host=_ready_host(),
                running=[_task("running", chain_name=None)],
                queued=[_task("queued", chain_name="重试子流程", display_name=None)],
            )
        ]
    )
    try:
        code, out, err = run(plane, monkeypatch, capsys, "show", "build-01")
    finally:
        plane.close()
    assert code == 0, err
    running = next(line for line in out.splitlines() if "撮合压测" in line and "浸泡" in line)
    assert "5e2d1c7a" in running
    assert "main" in running
    assert "执行中" in running
    assert "3 分 10 秒" in running
    assert "整机 CPU 12.5% · 96.0 MB · 3 个进程" in running
    # 上一回尝试（attempt 1，99.0%）不能出现。
    assert "99.0%" not in out
    queued = next(line for line in out.splitlines() if "排队中" in line and "重试子流程" in line)
    assert "soak" in queued
    assert "30 秒" in queued


def test_usage_waits_for_the_next_sample_when_cpu_is_null(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """`cpu_percent` 为 null（还没有两个采样点）：写「CPU 待下次采样」，和控制台同口径。"""
    usage = {
        "task_id": "task-1",
        "attempt": 2,
        "processes": 1,
        "cpu_percent": None,
        "rss_bytes": 8 * 1024**2,
    }
    host = {**_ready_host(), "tasks": [usage]}
    plane = FakeControlPlane([_agent(host=host, running=[_task("running", chain_name=None)])])
    try:
        code, out, err = run(plane, monkeypatch, capsys, "show", "build-01")
    finally:
        plane.close()
    assert code == 0, err
    assert "CPU 待下次采样 · 8.0 MB · 1 个进程" in out


def test_json_is_the_agent_view_without_a_wrapper(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """`--json` 顶层就是 AgentView 的字段（snake_case），host 里是契约的字段。"""
    plane = FakeControlPlane(
        [_agent(host=_ready_host(), running=[_task("running", chain_name=None)])]
    )
    try:
        code, out, err = run(plane, monkeypatch, capsys, "show", "build-01", "--json")
    finally:
        plane.close()
    assert code == 0, err
    payload = json.loads(out)
    assert payload["name"] == "build-01"
    assert payload["host_measured_at"] == "2026-12-16T10:00:30.000Z"
    assert payload["host_stale"] is False
    assert payload["host"]["cpu"]["load15"] == 0.30
    assert payload["host"]["memory"]["swap_total_bytes"] == 4 * GiB
    assert payload["host"]["disks"][1]["agent_home"] is True
    assert payload["host"]["tasks"][0]["cpu_percent"] == 12.5
    assert payload["running_tasks"][0]["run_id"].startswith("5e2d1c7a")
    assert "agents" not in payload


def test_old_control_plane_without_host_fields_still_works(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """升级之前的控制面没有 host、host_measured_at、host_stale：show 和 list 都不崩。"""
    agent = _agent(host=None, measured_at=None)
    del agent["host"]
    del agent["host_measured_at"]
    del agent["host_stale"]
    plane = FakeControlPlane([agent])
    try:
        code, out, err = run(plane, monkeypatch, capsys, "show", "build-01")
        assert code == 0, err
        assert "还没有收到过快照" in out

        code, out, err = run(plane, monkeypatch, capsys, "list")
    finally:
        plane.close()
    assert code == 0, err
    assert "build-01" in out


def test_list_has_cpu_memory_and_disk_columns(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """`list` 每台一行汇总：有快照的写读数和最紧的磁盘，没有快照的三列都是「—」。"""
    plane = FakeControlPlane(
        [_agent("build-01", host=_ready_host()), _agent("build-02", host=None, measured_at=None)]
    )
    try:
        code, out, err = run(plane, monkeypatch, capsys, "list")
    finally:
        plane.close()
    assert code == 0, err
    header = next(line for line in out.splitlines() if line.startswith("Agent"))
    assert "CPU" in header and "内存" in header and "磁盘" in header
    ready = next(line for line in out.splitlines() if line.startswith("build-01"))
    assert "18.5%" in ready
    assert "62.5%" in ready
    assert "2 块 · 最少可用 20.0 GB" in ready
    never = next(line for line in out.splitlines() if line.startswith("build-02"))
    assert "—" in never
    assert never.count("—") == 3
