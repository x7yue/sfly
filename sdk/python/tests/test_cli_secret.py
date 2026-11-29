"""`sfly secret list|set|delete`（#503）。

假控制面（http.server）按契约（`packages/schema/src/http/secrets.ts`）回答，记下每个请求；
经 `main([...])` 跑真实的命令：值从标准输入（去掉末尾的一个换行）或 `--from-file` 读，
`--json-value` 按 JSON 解析；值不出现在输出、错误信息里；
空的值、不是 JSON 的内容在发请求之前就拒绝。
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

from sfly.cli import main

PERSONAL = "sfly_pat_" + "00112233445566778899aabbccddeeff"
VALUE = "fake-secret-value-4c2e"
VIEW = {
    "name": "db-password",
    "created_at": "2026-11-29T01:00:00.000Z",
    "updated_at": "2026-11-29T02:00:00.000Z",
    "updated_by": "爱丽丝",
}


class FakeControlPlane:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send(self, status: int, body: Any = None) -> None:
                data = b"" if body is None else json.dumps(body, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _record(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length)) if length else None
                outer.requests.append({"method": self.command, "path": self.path, "body": body})

            def do_GET(self) -> None:
                self._record()
                if self.path == "/projects/default/secrets":
                    return self._send(200, {"secrets": [VIEW]})
                self._send(404, {"error": {"code": "not_found", "message": "没有这个接口"}})

            def do_PUT(self) -> None:
                self._record()
                self._send(201, VIEW)

            def do_DELETE(self) -> None:
                self._record()
                self._send(204)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def plane(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeControlPlane]:
    fake = FakeControlPlane()
    monkeypatch.setenv("SFLY_HOME", str(tmp_path / "sfly-home"))
    monkeypatch.setenv("SFLY_SERVER", fake.url)
    monkeypatch.setenv("SFLY_API_TOKEN", PERSONAL)
    for name in ("SFLY_NICKNAME", "SFLY_CONTROL_PLANE_URL", "SFLY_PROJECT"):
        monkeypatch.delenv(name, raising=False)
    yield fake
    fake.close()


def run(capsys: pytest.CaptureFixture[str], *argv: str) -> tuple[int, str, str]:
    code = main(list(argv))
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def stdin(monkeypatch: pytest.MonkeyPatch, text: str) -> None:
    monkeypatch.setattr("sys.stdin", io.StringIO(text))


def test_set_reads_the_value_from_stdin_without_the_trailing_newline(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    stdin(monkeypatch, VALUE + "\n")
    code, out, err = run(capsys, "secret", "set", "db-password")
    assert code == 0, err
    assert plane.requests == [
        {"method": "PUT", "path": "/projects/default/secrets/db-password", "body": {"value": VALUE}}
    ]
    assert VALUE not in out + err
    assert "已设置项目密钥 db-password" in out


def test_set_from_file_keeps_the_content_as_is_and_json_value_parses_it(
    plane: FakeControlPlane,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    file = tmp_path / "value.txt"
    file.write_text(VALUE + "\n", encoding="utf-8")
    assert run(capsys, "secret", "set", "a", "--from-file", str(file))[0] == 0
    file.write_text(json.dumps({"user": "u", "password": VALUE}), encoding="utf-8")
    assert run(capsys, "secret", "set", "b", "--from-file", str(file), "--json-value")[0] == 0
    stdin(monkeypatch, "8080")
    assert run(capsys, "secret", "set", "port", "--json-value")[0] == 0
    assert [r["body"] for r in plane.requests] == [
        {"value": VALUE + "\n"},
        {"value": {"user": "u", "password": VALUE}},
        {"value": 8080},
    ]


def test_empty_values_and_non_json_content_are_refused_before_any_request_without_echoing(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    stdin(monkeypatch, "\n")
    code, _, err = run(capsys, "secret", "set", "empty")
    assert code == 2
    assert "读到的值是空的" in err
    stdin(monkeypatch, VALUE)
    code, out, err = run(capsys, "secret", "set", "x", "--json-value")
    assert code == 2
    assert "不是 JSON" in err
    assert VALUE not in out + err
    assert plane.requests == []


def test_list_shows_names_only_and_delete_sends_the_name(
    plane: FakeControlPlane, capsys: pytest.CaptureFixture[str]
) -> None:
    code, out, err = run(capsys, "secret", "list")
    assert code == 0, err
    assert "db-password" in out and "爱丽丝" in out
    code, out, err = run(capsys, "secret", "delete", "db-password")
    assert code == 0, err
    assert plane.requests[-1] == {
        "method": "DELETE",
        "path": "/projects/default/secrets/db-password",
        "body": None,
    }
    assert "已删除项目密钥 db-password" in out
