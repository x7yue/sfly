"""`sfly agent list` 里的已停用 Agent（#784）。

假控制面（http.server）按契约（`packages/schema/src/http/agents.ts` 的 `AgentView`）回答：
停用的 Agent（`disabled_at` 不是 null）状态写「已停用」，不再混进「离线」；`--json` 带
`disabled_at` 和 `auth_kind`。旧控制面不给这两个字段时照常列出（按离线）。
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


def _agent(
    name: str,
    *,
    status: str = "offline",
    disabled_at: str | None = None,
    auth_kind: str | None = "agent",
) -> dict[str, Any]:
    return {
        "name": name,
        "status": status,
        "info": {"agent_version": "0.4.0", "slots": 2},
        "version_mismatch": False,
        "running_tasks": [],
        "queued_tasks": [],
        "preparing_since": None,
        "endpoint": {"address": "10.0.0.5", "port": 50051},
        "dev_packages": [],
        "last_seen_at": "2026-11-25T01:00:00.000Z",
        "disabled_at": disabled_at,
        "auth_kind": auth_kind,
    }


class FakeControlPlane:
    """`GET /projects/default/agents` 回给定的列表。"""

    def __init__(self, agents: list[dict[str, Any]]) -> None:
        self.requests: list[str] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                outer.requests.append(self.path)
                if self.path != "/projects/default/agents":
                    self.send_response(404)
                    self.end_headers()
                    return
                data = json.dumps(
                    {
                        "agents": agents,
                        "control_plane_version": "0.4.0",
                        "min_agent_version": "0.3.0",
                        "rejected_agents": [],
                    },
                    ensure_ascii=False,
                ).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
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
    code = main(["agent", "list", *argv])
    captured = capsys.readouterr()
    return code, captured.out, captured.err


DISABLED_AT = "2026-11-25T03:00:00.000Z"


def test_a_disabled_agent_is_not_shown_as_offline(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    plane = FakeControlPlane(
        [
            _agent("worker-1", status="online"),
            _agent("worker-2", disabled_at=DISABLED_AT),
            _agent("worker-3"),
        ]
    )
    try:
        code, out, err = run(plane, monkeypatch, capsys)
    finally:
        plane.close()
    assert code == 0, err
    rows = {line.split()[0]: line for line in out.splitlines() if line.startswith("worker-")}
    assert "在线" in rows["worker-1"]
    assert "离线" not in rows["worker-2"] and "已停用" in rows["worker-2"]
    assert "离线" in rows["worker-3"]


def test_json_has_the_disabled_time_and_the_credential_kind(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    plane = FakeControlPlane([_agent("worker-2", disabled_at=DISABLED_AT, auth_kind="shared")])
    try:
        code, out, err = run(plane, monkeypatch, capsys, "--json")
    finally:
        plane.close()
    assert code == 0, err
    [row] = json.loads(out)
    assert row["name"] == "worker-2"
    assert row["disabled_at"] == DISABLED_AT
    assert row["auth_kind"] == "shared"


def test_a_control_plane_without_the_new_fields_still_lists(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """升级之前的控制面不给这两个字段：照常列出，按离线。"""
    agent = _agent("worker-1")
    del agent["disabled_at"]
    del agent["auth_kind"]
    plane = FakeControlPlane([agent])
    try:
        code, out, err = run(plane, monkeypatch, capsys)
    finally:
        plane.close()
    assert code == 0, err
    assert "离线" in out


def test_an_agent_that_never_reported_dev_packages_shows_unknown(
    home: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """从没上报过清单的 Agent（`dev_packages` 为 null，三态里的「未知」）开发包一栏写「未知」。"""
    agent = _agent("worker-1", status="online")
    agent["dev_packages"] = None
    plane = FakeControlPlane([agent])
    try:
        code, out, err = run(plane, monkeypatch, capsys)
        assert code == 0, err
        row = next(line for line in out.splitlines() if line.startswith("worker-1"))
        assert "未知" in row

        code, out, err = run(plane, monkeypatch, capsys, "--json")
    finally:
        plane.close()
    assert code == 0, err
    [json_row] = json.loads(out)
    assert json_row["dev_packages"] is None
