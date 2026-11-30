"""待批准的操作（#496）在命令行里：按 HTTP 状态码认，不看响应体的字段。

- 控制面回 202、并且接口在路由清单里标了 `approvable`：命令不当它成功，
  输出「等人批准」、操作 ID、会话 ID 和 `sfly operation wait …`，退出码 7
  （`--json` 时 stdout 是操作加 `next`）；
- 没标 `approvable` 的接口回 202、标了的接口回 200 带着 `pending_operation`、批准的 200 带着
  `pending_operation`：都不是待批准的操作；
- `sfly operation show / wait`：wait 轮询到有结果，执行成功 0，失败、拒绝、失效、作废 1，
  超时 124，Ctrl-C 130。

假控制面（http.server）按表回答，经 `main([...])` 跑真实的命令。
"""

from __future__ import annotations

import io
import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from serving import serve_in_background

from sfly.cli import main, operation
from sfly.cli.client import Client, is_approvable

TOKEN = "sfly_ses_" + "00112233445566778899aabbccddeeff"
SCENARIO = "11111111-1111-4111-8111-111111111111"
SESSION = "22222222-2222-4222-8222-222222222222"
OP = "33333333-3333-4333-8333-333333333333"
OP_PATH = f"/sessions/{SESSION}/operations/{OP}"

SCENARIO_VIEW = {
    "id": SCENARIO,
    "name": "巡检",
    "description": "",
    "head_version": 1,
    "default_agent": None,
    "created_at": "2026-11-20T00:00:00.000Z",
    "updated_at": "2026-11-20T00:00:00.000Z",
    "archived_at": None,
}


def view(status: str = "pending", **extra: Any) -> dict[str, Any]:
    return {
        "id": OP,
        "project": "default",
        "session_id": SESSION,
        "kind": "scenario",
        "method": "PATCH",
        "path": f"/orchestrations/{SCENARIO}",
        "reason": "请在会话页勾选这个场景",
        "status": status,
        "requested_by": "小编",
        "created_at": "2026-11-30T00:00:00.000Z",
        "decided_by": None,
        "decided_at": None,
        "result": None,
        "outcome": None,
        **extra,
    }


ACCEPTED = {"pending_operation": view(), "message": "这个请求超出了会话的权限，等有权限的人批准"}


class FakeControlPlane:
    """`answers[(方法, 路径)]` 是 (状态码, 响应体)；`operations` 是 `GET` 这条操作依次回答的状态
    （用完了一直回最后一个）。`raw[(方法, 路径)]` 是原样的回答：(状态码, 声明的长度, 实际写的字节)，
    写完就断开（声明的比写的多就是读到一半断了）。

    `gate`：读这条操作时先写出响应头和正文的第一个字节，再等它放行才写剩下的（`hold` 为真时）；
    测试证明命令行在放行之前就走了，不量时间。"""

    def __init__(self) -> None:
        self.answers: dict[tuple[str, str], tuple[int, Any]] = {
            ("GET", f"/orchestrations/{SCENARIO}"): (200, SCENARIO_VIEW),
        }
        self.raw: dict[tuple[str, str], tuple[int, int, bytes]] = {}
        self.operations: list[dict[str, Any]] = [view()]
        self.requests: list[tuple[str, str]] = []
        self.hold = False
        self.gate = threading.Event()
        self.held = threading.Event()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _answer(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                if length:
                    self.rfile.read(length)
                key = (self.command, self.path)
                outer.requests.append(key)
                try:
                    if key in outer.raw:
                        status, declared, data = outer.raw[key]
                        self.send_response(status)
                        self.send_header("content-type", "application/json")
                        self.send_header("content-length", str(declared))
                        self.end_headers()
                        self.wfile.write(data)
                        self.wfile.flush()
                        self.close_connection = True
                        return
                    if self.command == "GET" and self.path == OP_PATH:
                        current = outer.operations[0]
                        if len(outer.operations) > 1:
                            outer.operations.pop(0)
                        status, body = 200, current
                    else:
                        status, body = outer.answers.get(
                            key, (404, {"error": {"code": "not_found", "message": "没有这个接口"}})
                        )
                    data = json.dumps(body, ensure_ascii=False).encode()
                    self.send_response(status)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    if outer.hold and key == ("GET", OP_PATH):
                        # 慢慢发：先发一个字节，等放行再发剩下的。
                        self.wfile.write(data[:1])
                        self.wfile.flush()
                        outer.held.set()
                        outer.gate.wait(30)
                        self.wfile.write(data[1:])
                    else:
                        self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError):
                    pass  # 命令行先走了

            do_GET = do_POST = do_PATCH = do_PUT = _answer

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        serve_in_background(self.httpd)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self) -> None:
        self.gate.set()
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def plane(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeControlPlane]:
    fake = FakeControlPlane()
    monkeypatch.setenv("SFLY_HOME", str(tmp_path / "sfly-home"))
    monkeypatch.setenv("SFLY_SERVER", fake.url)
    monkeypatch.setenv("SFLY_API_TOKEN", TOKEN)
    for name in ("SFLY_CONTROL_PLANE_URL", "SFLY_PROJECT", "SFLY_SESSION_ID"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(operation, "POLL_SECONDS", 0.01)
    yield fake
    fake.close()


def run(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    code = main(list(argv))
    captured = capsys.readouterr()
    return code, captured.out, captured.err


RENAME = ("scenario", "rename", SCENARIO, "--name", "新名字")
PATCH = ("PATCH", f"/orchestrations/{SCENARIO}")


# ---------------------------------------------------------------- 认出待批准的操作


def test_approvable_route_answering_202_exits_7_with_operation_session_and_wait_command(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    plane.answers[PATCH] = (202, ACCEPTED)

    code, out, err = run(capsys, *RENAME)

    assert code == 7, err
    assert "等人批准" in out
    assert f"待批准的操作：{OP}" in out
    assert f"会话：{SESSION}" in out
    assert f"sfly operation wait {SESSION} {OP}" in out
    assert "已修改场景" not in out


def test_json_output_carries_the_operation_and_the_next_command(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    plane.answers[PATCH] = (202, ACCEPTED)

    code, out, err = run(capsys, *RENAME, "--json")

    assert code == 7, err
    data = json.loads(out)
    assert data["pending_operation"] == ACCEPTED["pending_operation"]
    assert data["message"] == ACCEPTED["message"]
    assert data["next"] == f"sfly operation wait {SESSION} {OP}"


def test_approvable_route_answering_200_with_a_pending_operation_key_is_a_normal_success(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    """按状态码认：200 的响应体里恰好有 `pending_operation` 也不是待批准的操作。"""
    plane.answers[PATCH] = (200, {**SCENARIO_VIEW, "name": "新名字", **ACCEPTED})

    code, out, err = run(capsys, *RENAME)

    assert code == 0, err
    assert "已修改场景「新名字」" in out
    assert "等人批准" not in out


def test_route_without_approvable_answering_202_is_not_a_pending_operation(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """项目密钥的设置没有标 approvable：它回 202（哪怕带着 `pending_operation`）照旧是成功。"""
    assert not is_approvable("PUT", "/projects/default/secrets/db-password")
    saved = {
        "name": "db-password",
        "created_at": "2026-11-29T01:00:00.000Z",
        "updated_at": "2026-11-29T02:00:00.000Z",
        "updated_by": "爱丽丝",
    }
    plane.answers[("PUT", "/projects/default/secrets/db-password")] = (202, {**saved, **ACCEPTED})
    monkeypatch.setattr("sys.stdin", io.StringIO("value\n"))

    code, out, err = run(capsys, "secret", "set", "db-password")

    assert code == 0, err
    assert "已设置项目密钥 db-password" in out
    assert "等人批准" not in out


def test_approve_response_200_carrying_pending_operation_is_returned_as_is(
    plane: FakeControlPlane,
) -> None:
    """批准的 200 `{pending_operation, response}`：`request` 原样返回，不抛待批准的操作。"""
    decided = {"pending_operation": view("succeeded", result={"status": 200}), "response": {}}
    plane.answers[("POST", f"{OP_PATH}/approve")] = (200, decided)

    assert Client(plane.url, token=TOKEN).request("POST", f"{OP_PATH}/approve") == decided


def test_sfly_api_writes_the_202_body_as_is_and_exits_7(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    plane.answers[PATCH] = (202, ACCEPTED)

    code, out, err = run(capsys, "api", *PATCH, "--body", '{"name": "新名字"}')

    assert code == 7, err
    assert json.loads(out) == ACCEPTED
    assert f"sfly operation wait {SESSION} {OP}" in err


def test_approvable_route_answering_202_without_ids_still_exits_7_and_says_it_cannot_be_followed(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    # 认不认只看状态码和接口：响应体不合契约也还是待批准的操作，只是给不出查结果的命令。
    plane.answers[PATCH] = (202, {})

    code, out, err = run(capsys, *RENAME)

    assert code == 7, err
    assert "等人批准" in out
    assert "没有操作 ID 和会话 ID" in out
    assert "sfly operation wait" not in out + err

    code, out, err = run(capsys, *RENAME, "--json")

    assert code == 7, err
    data = json.loads(out)
    assert data["next"] is None
    assert "没有操作 ID" in data["problem"]


def test_sfly_api_202_without_ids_keeps_the_body_and_exits_7(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    plane.answers[PATCH] = (202, {"message": "等人批准"})

    code, out, err = run(capsys, "api", *PATCH, "--body", '{"name": "新名字"}')

    assert code == 7, err
    assert json.loads(out) == {"message": "等人批准"}
    assert "没有操作 ID 和会话 ID" in err
    assert "sfly operation wait" not in err


def test_sfly_publish_answered_with_202_exits_7_and_prints_the_operation(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    # 会话令牌发布正式版本（#496）：控制面把归档存下来回 202；
    # `sfly publish` 不走 `command()`，自己接住，退出 7。
    archive = tmp_path / "demo-1.0.0.sflypkg"
    archive.write_bytes(b"PK fake archive")
    accepted = {
        "pending_operation": view(kind="publish", method="POST", path="/projects/default/packages"),
        "message": "等有「发布」范围的人批准",
    }
    plane.answers[("POST", "/projects/default/packages")] = (202, accepted)

    code, out, err = run(capsys, "publish", str(archive))

    assert code == 7, err
    assert "等人批准" in out
    assert f"待批准的操作：{OP}" in out
    assert f"sfly operation wait {SESSION} {OP}" in out
    assert "已发布" not in out


def test_sfly_publish_answered_with_201_is_published(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    archive = tmp_path / "demo-1.0.0.sflypkg"
    archive.write_bytes(b"PK fake archive")
    plane.answers[("POST", "/projects/default/packages")] = (
        201,
        {"name": "demo", "version": "1.0.0", "sha256": "ab" * 32},
    )

    code, out, err = run(capsys, "publish", str(archive))

    assert code == 0, err
    assert "已发布 demo@1.0.0" in out


@pytest.mark.parametrize(
    ("declared", "data", "problem"),
    [
        (12, b"not json!!!!", "响应体不是 JSON"),
        (200, b'{"pending_operation": {"id"', "读响应体时连接断了"),
    ],
    ids=["not-json", "broken-mid-body"],
)
def test_approvable_202_with_a_bad_body_still_exits_7_for_commands_and_sfly_api(
    plane: FakeControlPlane,
    capsys: pytest.CaptureFixture[str],
    declared: int,
    data: bytes,
    problem: str,
) -> None:
    # 是不是待批准的操作只看状态码和接口：正文不是 JSON、读到一半连接断了，都还是退 7，写明查不了。
    plane.raw[PATCH] = (202, declared, data)

    code, out, err = run(capsys, *RENAME)
    assert code == 7, err
    assert "等人批准" in out
    assert problem in out
    assert "sfly operation wait" not in out + err

    code, out, err = run(capsys, "api", *PATCH, "--body", '{"name": "新名字"}')
    assert code == 7, err
    assert out.startswith(data.decode())  # 读到的正文照样输出
    assert problem in err


def test_sfly_api_202_on_a_route_without_approvable_exits_0(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    decided = {"pending_operation": view("succeeded"), "response": None}
    plane.answers[("POST", f"{OP_PATH}/reject")] = (202, decided)

    code, out, err = run(capsys, "api", "POST", f"{OP_PATH}/reject")

    assert code == 0, err
    assert json.loads(out) == decided
    assert "等人批准" not in err


# ---------------------------------------------------------------- sfly operation show / wait


def test_show_prints_status_reason_and_result_status(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    plane.operations = [view("failed", result={"status": 409}, outcome="场景的版本已经变了")]

    code, out, err = run(capsys, "operation", "show", SESSION, OP)

    assert code == 0, err
    assert f"待批准的操作 {OP}：已批准，执行失败" in out
    assert "原因：请在会话页勾选这个场景" in out
    assert "执行结果：HTTP 409" in out
    assert "说明：场景的版本已经变了" in out


def test_wait_polls_until_it_is_no_longer_pending_or_executing_and_succeeded_exits_0(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    plane.operations = [
        view("pending"),
        view("executing", decided_by="小审"),
        view("succeeded", decided_by="小审", result={"status": 200}),
    ]

    code, out, err = run(capsys, "operation", "wait", SESSION, OP, "--json")

    assert code == 0, err
    assert json.loads(out)["status"] == "succeeded"
    assert plane.requests.count(("GET", OP_PATH)) == 3


@pytest.mark.parametrize("status", ["failed", "rejected", "expired", "void"])
def test_wait_exits_1_when_the_operation_did_not_succeed(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str], status: str
) -> None:
    plane.operations = [view("pending"), view(status)]

    code, out, err = run(capsys, "operation", "wait", SESSION, OP)

    assert code == 1, err
    assert f"待批准的操作 {OP}：{operation.STATUS_LABELS[status]}" in out


def test_wait_times_out_with_124_and_says_how_to_keep_waiting(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    plane.operations = [view("pending")]

    code, out, err = run(capsys, "operation", "wait", SESSION, OP, "--timeout", "0.05")

    assert code == 124
    assert "等待超时" in err
    assert "照旧等人批准" in err
    assert f"sfly operation wait {SESSION} {OP}" in err
    assert out == ""


def test_wait_timeout_does_not_wait_for_a_read_that_is_still_coming(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    # 控制面一直在慢慢发正文（发了一个字节就停住，等测试放行）：--timeout 到了就退 124，不等它放行。
    plane.operations = [view("succeeded", result={"status": 200})]
    plane.hold = True

    code, out, err = run(capsys, "operation", "wait", SESSION, OP, "--timeout", "0.05")

    assert plane.held.is_set()  # 请求确实发出去、读到了一半
    assert not plane.gate.is_set()  # 命令行退出时还没放行
    assert code == 124, err
    assert "等待超时" in err
    assert out == ""


def test_wait_timeout_while_executing_says_it_was_approved(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    plane.operations = [view("executing", decided_by="小审")]

    code, out, err = run(capsys, "operation", "wait", SESSION, OP, "--timeout", "0.05")

    assert code == 124, err
    assert "已经批准、正在执行" in err
    assert "照旧等人批准" not in err


def _interrupt_after_first() -> Any:
    """主线程拿到第一次读到的结果之后，等下一次时按了 Ctrl-C。"""
    real = operation._next
    calls = 0

    def next_or_interrupt(events: Any, timeout: float | None) -> tuple[str, Any]:
        nonlocal calls
        calls += 1
        if calls > 1:
            raise KeyboardInterrupt
        return real(events, timeout)

    return next_or_interrupt


def test_wait_ctrl_c_exits_130(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    plane.operations = [view("pending")]

    monkeypatch.setattr(operation, "_next", _interrupt_after_first())

    code, out, err = run(capsys, "operation", "wait", SESSION, OP)

    assert code == 130
    assert "已停止等待" in err
    assert "照旧等人批准" in err


def test_wait_ctrl_c_after_approval_says_it_is_executing(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    plane.operations = [view("executing", decided_by="小审")]

    monkeypatch.setattr(operation, "_next", _interrupt_after_first())

    code, out, err = run(capsys, "operation", "wait", SESSION, OP)

    assert code == 130
    assert "已经批准、正在执行" in err
    assert "照旧等人批准" not in err
