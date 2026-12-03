"""平台臂会话驱动的测试用的假控制面（照真实控制面的 SSE 格式）：`test_platform_driver.py` 用。"""

from __future__ import annotations

import json
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from serving import serve_in_background, stop_server

LOGIN_NAME = "aeval_admin"
PASSWORD = "pw-3f9a-this-must-never-reach-a-file-or-stdout"
COOKIE = "sfly_login=ck-8d21-neither-may-the-cookie"
TURN_END = {"type": "turn_end", "seq": 4, "turn": 1, "outcome": "completed", "reason": "完成了"}
STOPPED = {"type": "turn_end", "seq": 9, "turn": 1, "outcome": "stopped", "reason": "停"}


def straddle(prefix: str, secret: str, keep: int, limit: int, suffix: str = '"}}') -> str:
    """一段文字：`secret` 从第 `limit - keep` 个字符开始，截到 `limit` 个字符时只剩它的前
    `keep` 个字符（驱动先截断后打码时，前半截原样留下来；先打码后截断时整个被换掉）。"""
    assert len(prefix) < limit - keep
    return prefix + "A" * (limit - keep - len(prefix)) + secret + suffix


def ev(body: dict[str, Any], name: str | None = None) -> str:
    head = f"event: {name or body.get('type')}\n"
    if "seq" in body:
        head += f"id: {body['seq']}\n"
    return head + f"data: {json.dumps(body, ensure_ascii=False)}\n\n"


def heartbeat() -> str:
    return ev({"time": "2026-11-25T00:00:00Z"}, "time")


class FakeControlPlane:
    """假的控制面。`mode`：
    - `ok`：补发三个事件、一个心跳和 turn_end；
    - `not-ready`：`readiness.ready` 是 false；
    - `create-503`、`create-no-id`、`create-not-json`：建会话出错的三种；
    - `break-once`：第一次连事件流发两个事件就断开，重连之后从断开处接着发到 turn_end；
    - `heartbeats`：事件流只发心跳；收到 stop 之后的下一次连接发 `stopped` 的 turn_end；
    - `silent`：事件流发了响应头之后一个字节都不来（直到 stop）；
    - `queued`：建会话回 `status: queued`，之后只有心跳，stop 之后也没有结局；
    - `ephemeral-end`：先一个不带序号的 turn_end，再一个带序号的；
    - `self-stopped`：没有收到 stop，平台自己给了 `stopped` 的 turn_end；
    - `odd-outcome`：turn_end 的结局不是契约里的值；
    - `empty`：事件流只发一个心跳就结束（每次重连都这样），stop 之后发 `stopped` 的 turn_end。
    - `login-401`、`login-no-cookie`：登录被拒绝（回应体里回显了密码）、登录成功但没有 Cookie；
    - `precheck-echo`：开始前的检查回 500、回应体里回显了密码和 Cookie；
    - `*-straddle`：回显的凭据**跨过驱动截断的那一个字符**（登录 401 的回应体 500、建会话 503 的
      500、建会话回应不是 JSON 的 200、建会话回应没有 ID 的 200、就绪状态没过的 200、开始前的检查
      500）：先截断后打码时前半截会留下；
    - `readiness-missing-straddle`：就绪状态的回应里没有 `readiness`，回显跨过 200；
    - `assistant-not-configured`：建会话回 503 `assistant_not_configured`；
    - `snapshot-commit`：每次连上先发一条不带序号的 `snapshot`，第一次连接发到 seq 3 就断，
      重连之后补
      `platform`（`commit`，seq 4）和 `turn_end`（seq 5）；
    - `create-500-model-unavailable`：建会话回 500（不是 503）、错误码是 `model_unavailable`；
    - `model-unavailable`、`events-not-connected`、`assistant-start-failed`：建会话回 503，
      错误码和说明照真实控制面（回应体里回显了密码和 Cookie，看记录里有没有）。
    **和 dev 上的控制面一样要登录**：`POST /auth/login` 要 `sec-fetch-site: same-origin` 和对的
    登录名密码，回 `Set-Cookie: sfly_login=…`；别的请求没有这个 Cookie 一律 401（建会话在 dev 上就是
    这样）。
    `stop_code`、`end_code`：stop、end 回什么状态码；`slow`：开始前的检查和 end 各慢这么多秒。"""

    def __init__(
        self, mode: str, stop_code: int = 202, end_code: int = 202, slow: float = 0
    ) -> None:
        self.mode = mode
        self.stop_code = stop_code
        self.end_code = end_code
        self.slow = slow
        self.calls: list[tuple[str, str]] = []
        # 每个请求带的凭据：（方法、路径、cookie、sec-fetch-site）。
        self.seen: list[tuple[str, str, str | None, str | None]] = []
        self.created: list[Any] = []
        self.sent: list[Any] = []
        self.granted: list[Any] = []
        self.stopped = threading.Event()
        self.closing = threading.Event()
        self.streams = 0
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: Any) -> None:
                pass

            def _json(self, status: int, body: Any, raw: bytes | None = None) -> None:
                data = raw if raw is not None else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _unauthorized(self) -> bool:
                """没有登录 Cookie 的请求回 401（和 dev 上的控制面一样）；记下每个请求带了什么。"""
                cookie = self.headers.get("cookie")
                same = self.headers.get("sec-fetch-site")
                owner.seen.append((self.command, self.path, cookie, same))
                if cookie == COOKIE and same == "same-origin":
                    return False
                self._json(401, {"error": {"code": "unauthorized", "message": "要登录"}})
                return True

            def do_POST(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length).decode() if length else None
                owner.calls.append(("POST", self.path))
                mode = owner.mode
                if self.path == "/auth/login":
                    owner.seen.append(("POST", self.path, None, self.headers.get("sec-fetch-site")))
                    sent = json.loads(body or "{}")
                    good = sent == {"login_name": LOGIN_NAME, "password": PASSWORD}
                    if self.headers.get("sec-fetch-site") != "same-origin" or not good:
                        # 回应体里回显了请求的密码：看驱动写记录之前有没有把它换掉。
                        text = f"登录名或密码不对：{sent.get('password')}"
                        return self._json(401, {"error": {"code": "unauthorized", "message": text}})
                    if mode == "login-401":
                        return self._json(401, {"error": {"message": f"拒绝了 {PASSWORD}"}})
                    if mode == "login-straddle":
                        body = straddle('{"error": {"code": "x", "message": "', PASSWORD, 31, 500)
                        return self._json(401, None, raw=body.encode())
                    data = b"{}"
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    if mode != "login-no-cookie":
                        self.send_header(
                            "set-cookie", f"{COOKIE}; Path=/; HttpOnly; SameSite=Strict"
                        )
                    self.send_header("content-length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                if self._unauthorized():
                    return
                if self.path == "/projects/default/sessions":
                    owner.created.append(json.loads(body or "{}"))
                    # 建会话不带第一句话（先建空会话，放好文件再发，#1134）。
                    assert "text" not in owner.created[-1]
                    if mode == "create-503":
                        return self._json(503, {"code": "assistant_unavailable"})
                    if mode == "create-500-model-unavailable":
                        # 不是 503：就算错误码对，也不是「环境没准备好」的拒绝。
                        refusal = {"error": {"code": "model_unavailable", "message": "x"}}
                        return self._json(500, refusal)
                    if mode == "create-503-straddle":
                        value = COOKIE.removeprefix("sfly_login=")
                        body = straddle('{"error": {"code": "x", "message": "', value, 12, 500)
                        return self._json(503, None, raw=body.encode())
                    if mode == "create-503-not-ready-straddle":
                        # 回应体是合法的 JSON，错误码是环境没准备好；凭据跨过 500 个字符的截断点：
                        # 判「环境没准备好」看整个（打过码的）回应体，不看被截断的。
                        value = COOKIE.removeprefix("sfly_login=")
                        head = '{"error": {"code": "model_unavailable", "message": "'
                        # 凭据之后还有很长的话：打码之后整个回应体仍比 500 个字符长，截断确实发生。
                        body = straddle(head, value, 12, 500, "B" * 300 + '"}}')
                        return self._json(503, None, raw=body.encode())
                    if mode == "create-not-json-straddle":
                        body = straddle("<html>", PASSWORD, 20, 200, "</html>")
                        return self._json(201, None, raw=body.encode())
                    if mode == "create-no-id-straddle":
                        body = straddle('{"echo": "', PASSWORD, 20, 200, '"}')
                        return self._json(201, None, raw=body.encode())
                    if mode == "assistant-not-configured":
                        refusal = {
                            "error": {"code": "assistant_not_configured", "message": "助手没有开启"}
                        }
                        return self._json(503, refusal)
                    echo = f"（回显：{PASSWORD} {COOKIE}）"
                    for name, code, message in (
                        ("model-unavailable", "model_unavailable", "没有配置模型：缺 MODEL_KEY"),
                        (
                            "events-not-connected",
                            "assistant_unavailable",
                            "助手服务的事件流还没有连上（控制面刚启动或正在重新连接），过几秒再试",
                        ),
                        (
                            "assistant-start-failed",
                            "assistant_unavailable",
                            "助手服务起不了这一轮的进程",
                        ),
                    ):
                        if mode == name:
                            return self._json(
                                503, {"error": {"code": code, "message": message + echo}}
                            )
                    if mode == "create-no-id":
                        return self._json(201, {"status": "running"})
                    if mode == "create-not-json":
                        return self._json(201, None, raw=b"<html>oops</html>")
                    return self._json(201, {"id": "s1", "status": "idle"})
                if self.path == "/sessions/s1/messages":
                    if mode == "message-409":
                        # 发题的请求被拒：消息没有收下（实际收到 0 条）。
                        refusal = {"error": {"code": "turn_running", "message": "这个会话在做"}}
                        return self._json(409, refusal)
                    owner.sent.append(json.loads(body or "{}"))
                    result = {"seq": 1, **({"status": "queued"} if mode == "queued" else {})}
                    return self._json(202, result)
                if self.path.endswith("/stop"):
                    owner.stopped.set()
                    return self._json(owner.stop_code, {"code": "x"})
                if self.path.endswith("/end"):
                    time.sleep(owner.slow)  # noqa: TID251 假的控制面：模拟回应慢
                    return self._json(owner.end_code, {"code": "x"})
                self._json(404, {})

            def _readback(self) -> None:
                """读回会话：分页和真实控制面一样（没有 before 是最新的一页，往前翻用 before）。
                `long-history`：这条话（seq 1）在前一页，最新一页是 seq 2…201、has_more 为真；
                `endless-history`：翻 20 页也翻不到这条话（4001 条记录、每页 200）。"""
                mode = owner.mode
                before = int(self.path.split("before=")[1]) if "before=" in self.path else None
                base = {"id": "s1", "workdir": "/work/sessions/s1"}
                if mode in ("long-history", "endless-history") and owner.sent:
                    if mode == "endless-history":
                        # 收下的话是 seq 1，共 4001 条记录（2…4001 是别的事件），每页 200 条，
                        # 只返回严格小于 before 的：第 20 页是 2…201，seq 1 在第 21 页。
                        older = [n for n in range(1, 4002) if before is None or n < before]
                        page = older[-200:]
                        events = [
                            {"type": "user_message" if n == 1 else "assistant_message", "seq": n}
                            for n in page
                        ]
                        return self._json(
                            200, {**base, "events": events, "has_more": len(older) > len(page)}
                        )
                    if before is None:
                        events = [{"type": "assistant_message", "seq": n} for n in range(2, 202)]
                        return self._json(200, {**base, "events": events, "has_more": True})
                    return self._json(
                        200,
                        {**base, "events": [{"type": "user_message", "seq": 1}], "has_more": False},
                    )
                taken = bool(owner.sent) and mode != "message-lost"
                events = [{"type": "user_message", "seq": 1}] if taken else []
                return self._json(200, {**base, "events": events, "has_more": False})

            def do_PUT(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length).decode() if length else None
                owner.calls.append(("PUT", self.path))
                if self._unauthorized():
                    return
                if self.path == "/sessions/s1/grants":
                    owner.granted.append(json.loads(body or "{}"))
                    return self._json(200, {"id": "s1"})
                self._json(404, {})

            def do_GET(self) -> None:
                owner.calls.append(("GET", self.path))
                if self._unauthorized():
                    return
                if self.path.startswith("/sessions/s1") and "/events" not in self.path:
                    return self._readback()
                if self.path == "/projects/default/sessions":
                    time.sleep(owner.slow)  # noqa: TID251 假的控制面：模拟回应慢
                    if owner.mode == "readiness-straddle":
                        head = '{"ready": false, "problems": [], "echo": "'
                        echo = straddle(head, PASSWORD, 20, 200, '"}')
                        return self._json(200, None, raw=('{"readiness": ' + echo + "}").encode())
                    if owner.mode == "readiness-missing-straddle":
                        echo = straddle('{"echo": "', PASSWORD, 20, 200, '"}')
                        return self._json(200, None, raw=echo.encode())
                    if owner.mode == "precheck-straddle":
                        body = straddle('{"error": {"message": "', PASSWORD, 31, 500)
                        return self._json(500, None, raw=body.encode())
                    if owner.mode == "precheck-echo":
                        # 开始前的检查出错、回应体里回显了凭据。
                        return self._json(500, {"error": {"message": f"炸了 {PASSWORD} {COOKIE}"}})
                    ready = owner.mode != "not-ready"
                    problems = [] if ready else [{"message": "工作台不在线"}]
                    return self._json(200, {"readiness": {"ready": ready, "problems": problems}})
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.end_headers()
                try:
                    for chunk in owner.stream(self.path):
                        self.wfile.write(chunk.encode())
                        self.wfile.flush()
                except OSError:
                    return
                self.close_connection = True

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        serve_in_background(self.server)

    def stream(self, path: str) -> Iterator[str]:
        self.streams += 1
        yield "retry: 3000\n\n"
        yield heartbeat()
        if self.stopped.is_set():
            if self.mode != "queued":
                yield ev(STOPPED)
            return
        mode = self.mode
        if mode in ("ok", "long-history"):
            yield ev({"type": "user_message", "seq": 1})
            yield ev({"type": "turn_started", "seq": 2})
            yield ev({"type": "assistant_delta", "text": "不持久的"})
            yield ev({"type": "assistant_message", "seq": 3})
            yield ev(TURN_END)
            return
        if mode == "self-stopped":
            yield ev({"type": "user_message", "seq": 1})
            yield ev(STOPPED)
            return
        if mode == "odd-outcome":
            yield ev({**TURN_END, "outcome": "paused"})
            return
        if mode == "empty":
            return
        if mode == "ephemeral-end":
            yield ev({"type": "turn_end", "turn": 1, "outcome": "completed"})
            yield ev({"type": "user_message", "seq": 1})
            yield ev(TURN_END)
            return
        if mode == "snapshot-commit":
            after = int(path.split("after=")[1])
            snap = {
                "type": "snapshot",
                "status": "running",
                "partial_text": "",
                "running_tool": None,
            }
            yield ev(snap, "snapshot")
            events: list[dict[str, Any]] = [
                {"type": "user_message", "seq": 1},
                {"type": "turn_started", "seq": 2},
                {"type": "assistant_message", "seq": 3},
                {"type": "platform", "kind": "commit", "seq": 4},
                TURN_END | {"seq": 5},
            ]
            for event in events:
                if event["seq"] <= after:
                    continue
                yield ev(event)
                if self.streams == 1 and event["seq"] == 3:
                    return  # 第一次连接在这里断
            return
        if mode == "break-once":
            if self.streams == 1:
                yield ev({"type": "user_message", "seq": 1})
                yield ev({"type": "turn_started", "seq": 2})
                return
            assert path.endswith("after=2"), path
            yield ev({"type": "assistant_message", "seq": 3})
            yield ev(TURN_END)
            return
        if mode == "silent":
            until = time.monotonic() + 8
            while not (self.stopped.is_set() or self.closing.is_set()) and time.monotonic() < until:
                time.sleep(0.05)  # noqa: TID251 假的事件流：一直不说话，直到被停下或到时
            return
        yield ev({"type": "user_message", "seq": 1})
        # 最多 8 秒（驱动该在时限那一刻自己断开；没断开的话，用例按用时判出来，不一直挂着）。
        until = time.monotonic() + 8
        while not (self.stopped.is_set() or self.closing.is_set()) and time.monotonic() < until:
            yield heartbeat()
            time.sleep(0.1)  # noqa: TID251 假的事件流：每 0.1 秒一次心跳

    def close(self) -> None:
        self.closing.set()
        stop_server(self.server)
