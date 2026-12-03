"""平台臂（#552）的一次会话：经控制面的接口交给平台内的助手，跟着事件流等到这一轮结束，再结束会话。

在评测网络里的镜像站容器（`mirror`）里运行：断网的槽位（`--isolated`）不映射控制面的端口，
宿主机直接连不上控制面。镜像站容器不是工作台，助手的命令够不着它，这个脚本和它的输出不会被助手看到。

0. **登录**（#547：建会话只认用户的凭据）：用初始管理员登录（`POST /auth/login`，带
   `sec-fetch-site: same-origin`），拿 `sfly_login` Cookie，之后每个请求都带它。登录名经
   `--login-name`，**密码经环境变量 `SFLY_ADMIN_PASSWORD`**（宿主机 `docker exec -e
   SFLY_ADMIN_PASSWORD` 只写名字、值在 docker 命令行进程的环境里，不在命令行参数里）；
   密码和 Cookie 不写进任何文件、不打印：写进记录、标准输出的文字先把它们换成 `******`
   （`Client.scrub`）。登录失败（没给密码、连不上、401……）是评测环境没准备好，记成 `login`，
   宿主机归环境故障。
1. **开始前的检查**：`GET /projects/<项目>/sessions` 的 `readiness`（控制面可达、助手服务连上了、
   工作台在线）。没过就不建会话：这是评测环境没准备好（环境故障），不是平台的问题。
2. **先建空会话**（#1134，ADR 0035）：`POST /projects/<项目>/sessions` 不带第一句话，建出一个空闲的
   会话；`GET /sessions/<ID>` 读出它的 `workdir`（会话自己的工作目录，不自己拼路径），输出一行
   `{"event": "workdir", ...}`，在 `<out>/go` 出现之前不往下走：宿主机据此把题目的初始文件放进
   这个目录，放好了写 `go`（一段 JSON：`{"ok": true, "grants": …}`；放文件失败写
   `{"ok": false}`，驱动记问题、不发题目）。`grants` 是勾选，这时才 `PUT /sessions/<ID>/grants`：
   题目要改的场景是放文件时才建的，建会话时还不存在（#495）。然后 `POST /sessions/<ID>/messages`
   发题目的那句话开始第一轮；回应的 `status` 是 `queued` 时记下来
   （每次会话前环境都重建，不该排队；排了就按时限处理，原因写明是排队）。
   **建会话被 503 拒绝、而且原因是环境没准备好**（`model_unavailable`：助手服务说模型没配置
   或连不上；`assistant_not_configured`；`assistant_unavailable` 并且说明是事件流还没连上）
   记成 `not_ready`，宿主机归环境故障（作废、`--fill` 重跑），不算平台的错；别的拒绝仍是
   `control_plane`。
3. `GET /sessions/<ID>/events?after=<序号>`（SSE）：每个事件原样写一行到
   `platform-events.jsonl`（控制面每 15 秒的 `time` 心跳不写），等到这一轮带序号的
   `turn_end`。**事件流断了**（连接出错、结束了、`READ_TIMEOUT_SECONDS` 里一个字节都没有）
   **就从最后一个序号之后重连**，到时限为止。
4. 过了时限（平台自己的上限再加 60 秒）还没等到：`POST /sessions/<ID>/stop`，再接着等
   `STOP_WAIT_SECONDS`。平台该在自己的上限上给出结局，要评测来停是平台的问题（`deadline_passed`）。
5. 不论结果如何，建了会话就 `POST /sessions/<ID>/end`：助手服务关掉这个会话的 pi 进程，
   不靠闲置回收。

读事件流有两道时限：每次读最多等 `READ_TIMEOUT_SECONDS`（心跳 15 秒一次，等不到就当断了、重连），
另有一个计时器在时限那一刻关掉连接（读不会超出时限）。意外（回应不是 JSON、SIGINT、SIGTERM……）
也走收尾：写 `platform.json`、发 `end`。

标准输出上一行 JSON（`done`：结果），结果也写进 `platform.json`。只用标准库，在工作台镜像自带的
python3 里运行。
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import signal
import socket
import sys
import threading
import time
import urllib.parse
from collections.abc import Iterator
from pathlib import Path
from typing import IO, Any

# 停下之后等结局的时间：助手服务停一轮最长 23 秒（协议的 ASSISTANT_STOP_WAIT_MS），再留些余量。
STOP_WAIT_SECONDS = 40.0
# 读事件流时一次最多等多久没有字节就当连接断了：控制面每 15 秒写一次心跳，留三个间隔。
READ_TIMEOUT_SECONDS = 45.0
# 两次重连之间至少隔这么久（控制面重启之类的连不上时不空转）。
RECONNECT_PAUSE_SECONDS = 1.0
# 等宿主机把题目的初始文件放进会话目录（`go` 文件）最长多久；初始化节点包、`uv sync` 要几分钟。
SEED_WAIT_SECONDS = 1200.0
# 控制面的心跳事件名（`packages/schema` 的 `CONTROL_PLANE_TIME_EVENT`，
# apps/server/src/sse/sse.ts 每 15 秒发一次）：不是会话的事件，不写进记录。
HEARTBEAT_EVENT = "time"
# 记下的每个问题是哪一种（`problem_kinds`，和 `problems` 一一对应），宿主机据此归类
# （aeval/platform.py 的 `classify_platform`）：
# - `control_plane`：控制面的接口回了错误、回应不对、连不上（建会话、停止、结束）；
# - `deadline`：时限内没有等到结局；`no_outcome_after_stop`：停止之后也没有等到；
# - `evaluator`：评测自己的问题（驱动出错、写不进自己的事件记录）；`signal`：驱动被结束了；
# - `login`：管理员登录失败；`not_ready`：建会话被 503 拒绝、原因是环境没准备好
#   （模型、助手服务的事件流……）。
CONTROL_PLANE = "control_plane"
DEADLINE = "deadline"
NO_OUTCOME_AFTER_STOP = "no_outcome_after_stop"
EVALUATOR = "evaluator"
# 读回翻到页数上限还没覆盖这条话的序号：不知道题目有没有收下（评测自己的读取上限，不是平台的问题）。
UNKNOWN_TAKEN = "unknown_taken"
SIGNAL = "signal"
LOGIN = "login"
NOT_READY = "not_ready"
# 初始管理员的密码经这个环境变量交进来（和 aeval/env.py 的 `ADMIN_PASSWORD_ENV` 同一个名字）。
ADMIN_PASSWORD_ENV = "SFLY_ADMIN_PASSWORD"
# 建会话被 503 拒绝时，哪些原因是「环境没准备好」（控制面在写任何东西之前挡掉的：
# `AssistantReadiness.ready`）：错误码是 `model_unavailable`、`assistant_not_configured`，或者
# `assistant_unavailable` 而说明里说事件流还没连上（`EVENTS_NOT_CONNECTED_MESSAGE`，控制面刚起、
# 助手服务的事件流在退避重连）。
NOT_READY_CODES = ("model_unavailable", "assistant_not_configured")
EVENTS_NOT_CONNECTED_TEXT = "事件流还没有连上"


def shut(sock: socket.socket | None) -> None:
    """关掉连接的两个方向：另一个线程里卡在读上的马上返回。"""
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


class ControlPlaneError(RuntimeError):
    """控制面的接口回了错误（状态码和返回的内容在消息里），回应不对，或者连不上。
    `not_ready`：建会话被 503 拒绝、原因是环境没准备好（见 `NOT_READY_CODES`）。"""

    def __init__(self, message: str, not_ready: bool = False) -> None:
        super().__init__(message)
        self.not_ready = not_ready


class LoginError(ControlPlaneError):
    """管理员登录没成：没给密码、连不上、被拒绝、没拿到 Cookie。"""


class RecordError(Exception):
    """写不进自己的事件记录（`platform-events.jsonl`，例如磁盘满了）：评测自己的问题，不当成事件流断了。"""


class UnknownTakenError(Exception):
    """读回翻到页数上限还没覆盖发出的那句话：不知道有没有收下，未计时、作废这个样本。"""


class SeedError(Exception):
    """宿主机没把题目的初始文件放进会话目录：评测自己的问题，不发题目。"""


def full_grants(grants: dict[str, Any]) -> dict[str, Any]:
    """`PUT /sessions/<ID>/grants` 整份替换，三类都要给（没勾的类给空数组）。"""
    return {"scenarios": [], "agents": [], "feishu_bots": [], **grants}


# 读回确认收下时最多往前翻几页：翻到上限还没覆盖这条话的序号就是「不知道」
# （按未计时处理，不当成丢题）。
READBACK_MAX_PAGES = 20


def message_taken(client: Client, session_id: str, seq: int | None) -> bool | None:
    """题目那句话有没有收下：按发题请求返回的序号，在读回的持久事件里找这条用户的话。最新一页没覆盖到这个序号、
    而且还有更早的记录（`has_more`）时用 `before=` 往前翻，直到覆盖它或没有更早的；翻页有上限
    （`READBACK_MAX_PAGES`）：到了上限还没覆盖是 None（不知道）。True 收下了、False 没有。
    回应里没有序号（旧控制面）时只看最新一页有没有用户的话。"""
    before = ""
    for _ in range(READBACK_MAX_PAGES):
        page = client.request("GET", f"/sessions/{session_id}{before}")
        events = page.get("events") if isinstance(page, dict) else None
        if not isinstance(events, list):
            return False
        seqs = [e["seq"] for e in events if isinstance(e, dict) and isinstance(e.get("seq"), int)]
        if seq is None:
            return any(isinstance(e, dict) and e.get("type") == "user_message" for e in events)
        if any(e.get("type") == "user_message" and e.get("seq") == seq for e in events):
            return True
        if not seqs or min(seqs) <= seq or not page.get("has_more"):
            return False
        before = f"?before={min(seqs)}"
    return None


def wait_for_seed(go: Path, limit: float) -> dict[str, Any] | None:
    """等宿主机在 `go` 里写 JSON（初始文件放好了）：`ok` 为真时返回它（带勾选）；放文件失败、
    超过 `limit` 秒是 None。"""
    deadline = time.monotonic() + limit
    while time.monotonic() < deadline:
        if go.exists():
            try:
                said = json.loads(go.read_text())
            except ValueError:
                time.sleep(0.1)  # 可能只写了一半
                continue
            return said if isinstance(said, dict) and said.get("ok") is True else None
        time.sleep(0.5)
    return None


class Interrupted(BaseException):
    """收到 SIGTERM（或 SIGINT）：照常收尾（写记录、发 `end`）再退出。"""


def sse_events(lines: Iterator[str]) -> Iterator[tuple[str, dict[str, Any]]]:
    """把 SSE 的行流拆成一个个事件：（事件名，data 的 JSON）。没有 `event:` 的事件名是 `message`；
    注释行、`id:`、`retry:` 不用（序号在 data 里）。"""
    data: list[str] = []
    name = "message"
    for raw in lines:
        line = raw.rstrip("\r\n")
        if line == "":
            if data:
                yield name, json.loads("\n".join(data))
            data, name = [], "message"
            continue
        if line.startswith("data:"):
            data.append(line[5:].removeprefix(" "))
        elif line.startswith("event:"):
            name = line[6:].strip()
    if data:
        yield name, json.loads("\n".join(data))


def is_turn_end(event: dict[str, Any]) -> bool:
    """这一轮的结局：带序号的（持久的）`turn_end`。控制面只发持久的 `turn_end`；看序号是为了和重连时
    「从最后一个序号之后补发」用同一个认法。"""
    return event.get("type") == "turn_end" and isinstance(event.get("seq"), int)


def not_ready_rejection(body: str) -> bool:
    """503 的回应体（`{"error": {"code": …, "message": …}}`）说的是环境没准备好？
    见 `NOT_READY_CODES`。"""
    try:
        error = json.loads(body).get("error") or {}
    except (ValueError, AttributeError):
        return False
    code = error.get("code")
    if code in NOT_READY_CODES:
        return True
    return code == "assistant_unavailable" and EVENTS_NOT_CONNECTED_TEXT in str(
        error.get("message")
    )


class Client:
    def __init__(
        self,
        base: str,
        login_name: str | None = None,
        password: str | None = None,
    ) -> None:
        parsed = urllib.parse.urlsplit(base)
        self.host = parsed.hostname or "localhost"
        self.port = parsed.port or 80
        self.login_name = login_name
        self._password = password
        # 登录拿到的 Cookie（`sfly_login=…`）：一个会话凭据，和密码一样不写进任何文件、不打印。
        self._cookie: str | None = None

    def _connection(self, timeout: float) -> http.client.HTTPConnection:
        return http.client.HTTPConnection(self.host, self.port, timeout=timeout)

    def scrub(self, text: str) -> str:
        """写进记录、标准输出之前，把密码和 Cookie 的值换成 `******`（控制面的错误回应、
        异常消息里不该有，但不靠它们不回显）。认的写法：原文、Cookie 去掉 `sfly_login=` 之后的值、
        它们在 JSON 里转义之后的写法。**只认完整的出现**：不看开头像不像、结尾像不像
        （按它们能一位一位试出值）；所以要截断的文字**先 `clip`（先打码、后截断）**，
        不能先截断：凭据跨过截断点时前半截就认不出来了。"""
        for secret in (self._password, self._cookie):
            if not secret:
                continue
            value = secret.removeprefix("sfly_login=")
            for written in (secret, value, json.dumps(secret)[1:-1], json.dumps(value)[1:-1]):
                text = text.replace(written, "******")
        return text

    def clip(self, text: str, limit: int) -> str:
        """先打码、后截断（#583 的规矩）：对完整的文字打码，再取前 `limit` 个字符。"""
        return self.scrub(text)[:limit]

    def _headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
        if self._cookie:
            # 登录 Cookie 只对同源的请求有效（和控制台页面自己发的请求一样）。
            headers["cookie"] = self._cookie
            headers["sec-fetch-site"] = "same-origin"
        return headers

    def login(self) -> None:
        """用初始管理员登录（没有配登录名时什么也不做，给对着旧控制面的测试用）。
        失败抛 `LoginError`，消息里不带密码。"""
        if not self.login_name:
            return
        if not self._password:
            raise LoginError(f"没有管理员密码（环境变量 {ADMIN_PASSWORD_ENV} 是空的）")
        data = json.dumps(
            {"login_name": self.login_name, "password": self._password}, ensure_ascii=False
        ).encode()
        conn = self._connection(30)
        try:
            conn.request(
                "POST",
                "/auth/login",
                body=data,
                headers={"content-type": "application/json", "sec-fetch-site": "same-origin"},
            )
            response = conn.getresponse()
            raw = response.read()
            cookies = response.msg.get_all("set-cookie") or []
        except (OSError, http.client.HTTPException) as error:
            raise LoginError(f"管理员登录连不上控制面：{self.clip(str(error), 500)}") from error
        finally:
            conn.close()
        if response.status >= 300:
            detail = self.clip(raw.decode(errors="replace"), 500)
            raise LoginError(f"管理员登录返回 {response.status}：{detail}")
        for cookie in cookies:
            match = re.match(r"(sfly_login=[^;\s]+)", cookie)
            if match:
                self._cookie = match.group(1)
                return
        raise LoginError("管理员登录没有拿到登录 Cookie")

    def request(self, method: str, path: str, body: Any = None) -> Any:
        data = None if body is None else json.dumps(body, ensure_ascii=False).encode()
        # 鉴权：建会话只认用户的凭据（#547），所以先登录（`login`），之后每个请求都带 Cookie；
        # 别的接口在 #494 之前不要凭据，一次带上省得到时再改。
        headers = self._headers()
        if data is not None:
            headers["content-type"] = "application/json"
        conn = self._connection(30)
        try:
            conn.request(method, path, body=data, headers=headers)
            response = conn.getresponse()
            raw = response.read()
        except (OSError, http.client.HTTPException) as error:
            raise ControlPlaneError(
                f"{method} {path} 连不上控制面：{self.clip(str(error), 500)}"
            ) from error
        finally:
            conn.close()
        if response.status >= 300:
            # 先打码、后截断：整个回应体先打码，再取前 500 个字符；`not_ready` 看打过码的整个回应体
            # （不看截断之后的：截断可能把 JSON 切坏）。
            body = self.scrub(raw.decode(errors="replace"))
            raise ControlPlaneError(
                f"{method} {path} 返回 {response.status}：{body[:500]}",
                not_ready=response.status == 503 and not_ready_rejection(body),
            )
        try:
            return json.loads(raw or b"null")
        except ValueError as error:
            text = self.clip(raw.decode(errors="replace"), 200)
            raise ControlPlaneError(f"{method} {path} 的回应不是 JSON：{text}") from error

    def stream_once(
        self, session_id: str, after: int, deadline: float, sink: IO[str], received: list[Any]
    ) -> str | None:
        """连一次事件流，从序号 `after` 之后收（先补发、再接实时），到 `turn_end` 为止。
        返回 None 表示等到了，
        否则是这次断开的原因。到了 `deadline` 计时器关掉连接，读不会超出时限。"""
        # 建立连接也不超出时限：连接的超时取读的超时和剩下的时间里小的那个。
        conn = self._connection(max(min(READ_TIMEOUT_SECONDS, deadline - time.monotonic()), 0.05))

        # 计时器在建立连接之前就开始：时限那一刻关掉连接，读不会超出时限。连接要在发出请求之后
        # 记下来（事件流的响应没有长度，`getresponse` 之后 `conn.sock` 就是 None 了）；
        # 计时器先到了、连接还没建好的，建好之后马上关。
        lock = threading.Lock()
        held: list[socket.socket | None] = [None]
        expired = threading.Event()

        def cut() -> None:
            with lock:
                expired.set()
                shut(held[0])

        timer = threading.Timer(max(deadline - time.monotonic(), 0), cut)
        timer.daemon = True
        timer.start()
        try:
            conn.request(
                "GET",
                f"/sessions/{session_id}/events?after={after}",
                headers={"accept": "text/event-stream", **self._headers()},
            )
            with lock:
                held[0] = conn.sock
                if expired.is_set():
                    shut(held[0])
            response = conn.getresponse()
            if response.status != 200:
                return f"事件流返回 {response.status}"

            def lines() -> Iterator[str]:
                while True:
                    raw = response.readline()
                    if not raw:
                        return
                    yield raw.decode()

            for name, event in sse_events(lines()):
                if name == HEARTBEAT_EVENT:
                    continue
                received.append(event)
                try:
                    sink.write(json.dumps(event, ensure_ascii=False) + "\n")
                    sink.flush()
                except OSError as error:
                    raise RecordError(f"写不进事件记录：{error}") from error
                if is_turn_end(event):
                    return None
            return "事件流结束了"
        except TimeoutError:
            return f"事件流 {READ_TIMEOUT_SECONDS:g} 秒没有任何字节"
        except (OSError, ValueError, http.client.HTTPException) as error:
            return f"事件流断了：{error}"
        finally:
            timer.cancel()
            conn.close()

    def follow(
        self, session_id: str, deadline: float, sink: IO[str], received: list[Any]
    ) -> tuple[bool, list[str]]:
        """收事件到这一轮的 `turn_end`，断了就从最后的序号之后重连，到 `deadline` 为止。
        返回（等到了没有，每次断开的原因）。"""
        breaks: list[str] = []
        while time.monotonic() < deadline:
            why = self.stream_once(session_id, last_seq(received), deadline, sink, received)
            if why is None:
                return True, breaks
            # 到了时限是计时器关的连接，不算一次断开。（原因里有异常的文字，`run` 记下来之前打码；
            # 这里不截断，所以不存在「先截断后打码」。）
            if time.monotonic() < deadline:
                breaks.append(why)
            pause = min(RECONNECT_PAUSE_SECONDS, deadline - time.monotonic())
            if pause > 0:
                time.sleep(pause)
        return False, breaks


def last_seq(events: list[dict[str, Any]]) -> int:
    seqs = [int(e["seq"]) for e in events if isinstance(e.get("seq"), int)]
    return max(seqs, default=0)


def precheck(client: Client, project: str) -> str | None:
    """开始前的检查：控制面说助手此刻能用（助手服务连上了、工作台在线）。
    返回没过的原因，过了是 None。"""
    try:
        listing = client.request("GET", f"/projects/{project}/sessions")
    except ControlPlaneError as error:
        return str(error)
    readiness = listing.get("readiness") if isinstance(listing, dict) else None
    if not isinstance(readiness, dict):
        text = json.dumps(listing, ensure_ascii=False)
        return f"控制面的回应里没有 readiness：{client.clip(text, 200)}"
    if readiness.get("ready") is True:
        return None
    problems = "；".join(str(p.get("message")) for p in readiness.get("problems") or [])
    return (
        f"助手此刻不能用：{problems or client.clip(json.dumps(readiness, ensure_ascii=False), 200)}"
    )


def run(
    client: Client,
    project: str,
    prompt: str,
    max_seconds: float,
    out: Path,
    say: Any,
) -> dict[str, Any]:
    """一次会话，见文件开头。`seconds` 是评测这一侧量的用时：
    从发出题目（建会话）到看到这一轮的结局，不含开始前的检查和结束会话；没等到结局时量到不再等为止。"""
    record: dict[str, Any] = {
        "precheck": None,
        "session": None,
        "queued": False,
        "turn_end": None,
        "deadline_passed": False,
        "stopped": False,
        "stream_breaks": [],
        "problems": [],
        "problem_kinds": [],
        "seconds": None,
        "workdir": None,
    }

    def problem(kind: str, text: str) -> None:
        # 记下来的文字先把密码和 Cookie 的值换掉：记录和标准输出里不该有凭据。
        record["problems"].append(client.scrub(text))
        record["problem_kinds"].append(kind)

    events: list[dict[str, Any]] = []
    asked: float | None = None
    waited: float | None = None
    out.mkdir(parents=True, exist_ok=True)
    with (out / "platform-events.jsonl").open("w") as sink:
        try:
            failed: str | None = None
            try:
                client.login()
            except LoginError as error:
                failed = f"管理员登录失败：{error}"
                problem(LOGIN, failed)
            if failed is None:
                failed = precheck(client, project)
            record["precheck"] = "ok" if failed is None else client.scrub(failed)
            if failed is None:
                session = client.request("POST", f"/projects/{project}/sessions", {})
                created = session.get("id") if isinstance(session, dict) else None
                if not isinstance(created, str) or not created:
                    text = client.clip(json.dumps(session, ensure_ascii=False), 200)
                    raise ControlPlaneError(f"建会话的回应里没有会话 ID：{text}")
                record["session"] = session_id = created
                # 工作目录从读取接口来，不自己拼；宿主机在这个目录里放好题目的文件，再发题目。
                detail = client.request("GET", f"/sessions/{session_id}")
                workdir = detail.get("workdir") if isinstance(detail, dict) else None
                if not isinstance(workdir, str) or not workdir.startswith("/"):
                    raise ControlPlaneError(f"读会话的回应里没有工作目录：{workdir!r}")
                record["workdir"] = workdir
                say({"event": "workdir", "workdir": workdir, "session": session_id})
                seeded = wait_for_seed(out / "go", SEED_WAIT_SECONDS)
                if seeded is None:
                    raise SeedError("宿主机没有放好题目的初始文件（没等到 go，或放文件失败）")
                # 题目要改事先建好的场景时勾选（#495）：会话令牌只能改会话建的和勾选了的场景。
                if seeded.get("grants"):
                    client.request(
                        "PUT", f"/sessions/{session_id}/grants", full_grants(seeded["grants"])
                    )
                # 起点在发请求之前取，但只有题目确实收下了（请求成功、读回看得到这条用户的话）
                # 才算开始计时：被拒（409……）、回了成功但没收下，都没有答题用时。
                sent_at = time.monotonic()
                sent = client.request("POST", f"/sessions/{session_id}/messages", {"text": prompt})
                record["queued"] = isinstance(sent, dict) and sent.get("status") == "queued"
                seq = sent.get("seq") if isinstance(sent, dict) else None
                taken = message_taken(client, session_id, seq if isinstance(seq, int) else None)
                if taken is False:
                    raise ControlPlaneError(
                        "发题的请求回了成功，读回里没有这条用户的话（没有收下）"
                    )
                if taken is None:
                    raise UnknownTakenError(
                        f"读回翻了 {READBACK_MAX_PAGES} 页还没覆盖这条话的序号，不读更多页"
                    )
                asked = sent_at
                got, breaks = client.follow(session_id, asked + max_seconds, sink, events)
                waited = time.monotonic()
                record["stream_breaks"] += [client.scrub(b) for b in breaks]
                if not got:
                    record["deadline_passed"] = True
                    why = "（这一轮在排队）" if record["queued"] else ""
                    problem(DEADLINE, f"在时限内没有等到 turn_end{why}")
                    record["stopped"] = True
                    client.request("POST", f"/sessions/{session_id}/stop")
                    got, breaks = client.follow(
                        session_id, time.monotonic() + STOP_WAIT_SECONDS, sink, events
                    )
                    waited = time.monotonic()
                    record["stream_breaks"] += [f"停止之后：{client.scrub(b)}" for b in breaks]
                    if not got:
                        problem(NO_OUTCOME_AFTER_STOP, "停止之后没有等到结局")
        except ControlPlaneError as error:
            problem(NOT_READY if error.not_ready else CONTROL_PLANE, str(error))
        except RecordError as error:
            problem(EVALUATOR, str(error))
        except UnknownTakenError as error:
            problem(UNKNOWN_TAKEN, f"不知道是否收下：{error}")
        except SeedError as error:
            problem(EVALUATOR, str(error))
        except Interrupted:
            problem(SIGNAL, "会话驱动被结束了（SIGTERM、SIGINT）")
        except Exception as error:  # 意外也收尾：写记录、发 end
            problem(EVALUATOR, f"会话驱动出错：{type(error).__name__}: {error}")
        finally:
            if asked is not None:
                record["seconds"] = round((waited or time.monotonic()) - asked, 1)
            if record["session"]:
                try:
                    client.request("POST", f"/sessions/{record['session']}/end")
                except ControlPlaneError as error:
                    problem(CONTROL_PLANE, f"结束会话：{error}")
                except Interrupted:
                    problem(SIGNAL, "结束会话时会话驱动被结束了")
    ends = [e for e in events if is_turn_end(e)]
    record["turn_end"] = ends[-1] if ends else None
    (out / "platform.json").write_text(json.dumps(record, ensure_ascii=False, indent=2))
    say({"event": "done", **record})
    return record


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="平台臂的一次会话")
    parser.add_argument("--cp", default="http://sfly.internal:8080")
    parser.add_argument("--project", default="default")
    parser.add_argument(
        "--login-name",
        help=f"初始管理员的登录名；密码只经环境变量 {ADMIN_PASSWORD_ENV} 交进来，不经命令行参数",
    )
    parser.add_argument("--prompt-file", required=True)
    parser.add_argument("--max-seconds", type=float, required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)

    def interrupt(signum: int, frame: Any) -> None:
        raise Interrupted

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGINT, interrupt)

    def say(line: dict[str, Any]) -> None:
        print(json.dumps(line, ensure_ascii=False), flush=True)

    record = run(
        Client(args.cp, args.login_name, os.environ.get(ADMIN_PASSWORD_ENV)),
        args.project,
        Path(args.prompt_file).read_text(),
        args.max_seconds,
        Path(args.out),
        say,
    )
    return 0 if record["session"] else 1


if __name__ == "__main__":
    sys.exit(main())
