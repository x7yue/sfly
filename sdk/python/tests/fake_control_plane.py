"""CLI 登录测试共用的假控制面：一个本地 http.server，只回答令牌相关的几个接口和 `GET /runs`。

它记下每个请求（方法、路径、请求头、请求体），按构造时配置的结果回答；
用例照常经 `main([...])` 跑真实的命令，只把控制面地址和 `SFLY_HOME` 指过来。
"""

from __future__ import annotations

import io
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest
from serving import serve_in_background, stop_server

from sfly.cli import main

TOKEN = "sfly_pat_" + "0123456789abcdef" * 3
OTHER_TOKEN = "sfly_pat_" + "fedcba9876543210" * 3
PASSWORD = "correct-horse-battery-1"


class FakeServer:
    """假控制面：记下每个请求（方法、路径、请求头、请求体），按配置的结果回答。"""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        # POST /account/tokens 的回答：(状态码, 响应体)；None 表示发出令牌。
        self.issue_error: tuple[int, dict[str, Any]] | None = None
        # 按顺序用掉的错误（每次 POST /account/tokens 取一个，用完了再看 issue_error）。
        self.issue_errors: list[tuple[int, dict[str, Any]]] = []
        # POST /projects/:project/packages 的回答状态码（201 是成功）。
        self.publish_status = 201
        # 失败时的错误信息、成功时回的包名和版本（服务端的文字，什么都可能有）。
        self.publish_message = "需要登录或令牌"
        self.publish_name = "demo"
        self.publish_version = "1.0.0"
        # 非空时 GET /redirect 返回 302 跳到这个地址。
        self.redirect_to: str | None = None
        self.revoke_status = 204
        self.revoke_error_code = "unauthorized"
        self.runs_status = 200
        self.runs_error_code = "unauthorized"
        self.issued = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _read(self) -> Any:
                length = int(self.headers.get("content-length") or 0)
                return json.loads(self.rfile.read(length)) if length else None

            def _send(self, status: int, body: Any = None) -> None:
                data = b"" if body is None else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _record(self, body: Any = None) -> None:
                outer.requests.append(
                    {
                        "method": self.command,
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": body,
                    }
                )

            def do_POST(self) -> None:
                if self.path == "/projects/default/packages":
                    length = int(self.headers.get("content-length") or 0)
                    raw = self.rfile.read(length)
                    self._record(raw)
                    if outer.publish_status != 201:
                        return self._send(
                            outer.publish_status,
                            {"error": {"code": "unauthorized", "message": outer.publish_message}},
                        )
                    return self._send(
                        201,
                        {
                            "name": outer.publish_name,
                            "version": outer.publish_version,
                            "sha256": "0" * 64,
                        },
                    )
                body = self._read()
                self._record(body)
                if self.path == "/account/tokens":
                    if outer.issue_errors:
                        status, payload = outer.issue_errors.pop(0)
                        return self._send(status, payload)
                    if outer.issue_error:
                        status, payload = outer.issue_error
                        return self._send(status, payload)
                    outer.issued += 1
                    return self._send(
                        201,
                        {
                            "id": f"00000000-0000-4000-8000-00000000000{outer.issued}",
                            "kind": "personal",
                            "name": body["name"],
                            "prefix": TOKEN[:13],
                            "scopes": body.get("scopes") or ["read", "run", "edit"],
                            "project": None,
                            "created_at": "2026-01-01T00:00:00.000Z",
                            "expires_at": None,
                            "revoked_at": None,
                            "last_used_at": None,
                            "current": False,
                            "token": TOKEN if outer.issued == 1 else OTHER_TOKEN,
                        },
                    )
                self._send(404, {"error": {"code": "not_found", "message": "没有这个接口"}})

            def do_DELETE(self) -> None:
                self._record()
                if outer.revoke_status == 204:
                    return self._send(204)
                self._send(
                    outer.revoke_status,
                    {"error": {"code": outer.revoke_error_code, "message": "凭据无效"}},
                )

            def do_GET(self) -> None:
                self._record()
                path = self.path.split("?")[0]
                if path == "/redirect" and outer.redirect_to:
                    self.send_response(302)
                    self.send_header("location", outer.redirect_to)
                    self.send_header("content-length", "0")
                    self.end_headers()
                    return
                if path == "/landing":
                    return self._send(200, {"landed": True})
                if path == "/account/tokens":
                    if "authorization" not in {k.lower() for k in self.headers}:
                        # 和控制面一样：不带凭据的请求是 401（#494）。
                        return self._send(
                            401, {"error": {"code": "unauthorized", "message": "需要登录或令牌"}}
                        )
                    return self._send(
                        200,
                        {
                            "tokens": [],
                            "user": {
                                "id": "u1",
                                "login_name": "alice",
                                "display_name": "爱丽丝",
                                "is_platform_admin": False,
                            },
                        },
                    )
                if path == "/projects/default/runs":
                    if outer.runs_status != 200:
                        return self._send(
                            outer.runs_status,
                            {"error": {"code": outer.runs_error_code, "message": "需要登录或令牌"}},
                        )
                    return self._send(
                        200,
                        {
                            "runs": [
                                {
                                    "id": "3f9a1c2e-7b4d-4a55-9c1e-0d2b6a8e4f10",
                                    "orchestration_id": "00000000-0000-4000-8000-0000000000a1",
                                    "orchestration_name": "巡检",
                                    "orchestration_version": 1,
                                    "status": "success",
                                    "cancelling": False,
                                    "triggered_by": "爱丽丝",
                                    "triggered_via": None,
                                    "started_at": "2026-01-01T00:00:00.000Z",
                                    "ended_at": "2026-01-01T00:00:05.000Z",
                                    "failures": 0,
                                }
                            ],
                            "counts": {},
                        },
                    )
                self._send(404, {"error": {"code": "not_found", "message": "没有这个接口"}})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = serve_in_background(self.httpd)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self) -> None:
        stop_server(self.httpd)

    def headers_of(self, method: str, path: str) -> dict[str, str]:
        found = [r for r in self.requests if r["method"] == method and r["path"].startswith(path)]
        assert found, (
            f"没有收到 {method} {path}：{[(r['method'], r['path']) for r in self.requests]}"
        )
        headers: dict[str, str] = found[-1]["headers"]
        return headers


def run(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    *argv: str,
    stdin: str | None = None,
) -> tuple[int, str, str]:
    if stdin is not None:
        monkeypatch.setattr("sys.stdin", io.StringIO(stdin))
    code = main(list(argv))
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def login(
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
    *extra: str,
    password: str = PASSWORD,
) -> tuple[int, str, str]:
    return run(
        capsys,
        monkeypatch,
        "login",
        "--login-name",
        "alice",
        "--password-stdin",
        *extra,
        stdin=password + "\n",
    )
