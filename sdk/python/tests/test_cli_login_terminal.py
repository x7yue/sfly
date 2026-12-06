"""`sfly login` 的交互输出都走控制终端（#743）：地址、登录名、项目列表、重问、
http 地址的警告写到 `/dev/tty`，不写 stderr；不在终端里（脚本）时照旧写 stderr，
`--json` 的 stdout 只有 JSON。

在真的伪终端会话里跑真实的命令（子进程有控制终端，stdout、stderr 重定向到文件），
对话由用例按提问文字一问一答。控制面是本地桩（只回答令牌、项目、吊销）。
"""

from __future__ import annotations

import json
import os
import pty
import select
import signal
import subprocess
import sys
import time
from collections.abc import Iterator
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from serving import serve_in_background, stop_server

from sfly.cli import main

TOKEN = "sfly_pat_" + "0123456789abcdef" * 3
PASSWORD = "correct-horse-battery-1"
PLAIN_HTTP_ADDRESS = "http://cp.example.test:1"  # 不是本机地址，请求在客户端里被拒绝，不真连

LAUNCH = r"""
import errno, fcntl, os, sys, termios, urllib.error
if os.environ.get("T_CTTY") == "1":
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
if os.environ.get("T_REFUSE") == "1":
    import sfly.cli.client as client
    def refuse(request, timeout):
        raise urllib.error.URLError(ConnectionRefusedError(errno.ECONNREFUSED, "refused"))
    client._OPENER.open = refuse
from sfly.cli import main
sys.exit(main(sys.argv[1:]))
"""


class Stub:
    """控制面桩：发令牌、列项目、吊销。"""

    def __init__(self, projects: list[str]) -> None:
        self.requests: list[tuple[str, str]] = []
        self.projects = projects
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send(self, status: int, body: Any = None) -> None:
                data = b"" if body is None else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(length)) if length else {}
                outer.requests.append(("POST", self.path))
                if self.path == "/account/tokens":
                    return self._send(
                        201,
                        {
                            "id": "00000000-0000-4000-8000-000000000001",
                            "kind": "personal",
                            "name": body["name"],
                            "prefix": TOKEN[:13],
                            "scopes": ["read", "run", "edit"],
                            "project": None,
                            "created_at": "2026-01-01T00:00:00.000Z",
                            "expires_at": None,
                            "revoked_at": None,
                            "last_used_at": None,
                            "current": False,
                            "token": TOKEN,
                        },
                    )
                self._send(404, {"error": {"code": "not_found", "message": "没有这个接口"}})

            def do_GET(self) -> None:
                outer.requests.append(("GET", self.path))
                if self.path.split("?")[0] == "/projects":
                    return self._send(
                        200,
                        {
                            "projects": [
                                {"id": p, "display_name": f"项目{p}", "role": "editor"}
                                for p in outer.projects
                            ]
                        },
                    )
                self._send(404, {"error": {"code": "not_found", "message": "没有这个接口"}})

            def do_DELETE(self) -> None:
                outer.requests.append(("DELETE", self.path))
                self._send(204)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = serve_in_background(self.httpd)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self) -> None:
        stop_server(self.httpd)


@pytest.fixture
def stub() -> Iterator[Stub]:
    server = Stub(["alpha", "default"])
    yield server
    server.close()


@dataclass
class Session:
    code: int
    terminal: str  # 终端上出现的全部（含键入的字符）
    out: str  # 重定向的 stdout
    err: str  # 重定向的 stderr


Dialogue = list[tuple[str, str | None]]


def run_in_terminal(
    tmp_path: Path,
    argv: list[str],
    dialogue: Dialogue,
    *,
    controlling: bool = True,
    refuse: bool = False,
    timeout: float | None = None,
) -> Session:
    """子进程的 stdin 是伪终端（有控制终端时 `/dev/tty` 也是它），stdout、stderr 写到文件。
    `dialogue` 的每一项（等到出现的文字，随后发送的一行；None 只等不发）按顺序做。"""
    timeout = timeout or float(os.environ.get("T_TIMEOUT", "20"))
    master, slave = pty.openpty()
    out_path, err_path = tmp_path / "stdout", tmp_path / "stderr"
    env = {
        **os.environ,
        "SFLY_HOME": str(tmp_path / "home"),
        "T_CTTY": "1" if controlling else "0",
        "T_REFUSE": "1" if refuse else "0",
    }
    for name in ("SFLY_API_TOKEN", "SFLY_SERVER", "SFLY_CONTROL_PLANE_URL", "SFLY_PROJECT"):
        env.pop(name, None)
    with out_path.open("wb") as out_file, err_path.open("wb") as err_file:
        child = subprocess.Popen(
            [sys.executable, "-c", LAUNCH, *argv],
            stdin=slave,
            stdout=out_file,
            stderr=err_file,
            env=env,
            start_new_session=True,
        )
    os.close(slave)
    seen = ""
    consumed = 0
    deadline = time.monotonic() + timeout

    def pump() -> bool:
        nonlocal seen
        ready, _, _ = select.select([master], [], [], 0.05)
        if not ready:
            return child.poll() is None
        try:
            chunk = os.read(master, 65536)
        except OSError:  # 子进程退出之后，Linux 上从 master 读会报 EIO
            return False
        seen += chunk.decode("utf-8", "replace")
        return bool(chunk)

    try:
        for expect, send in dialogue:
            while expect not in seen[consumed:]:
                if time.monotonic() > deadline or not pump():
                    pytest.fail(f"等不到 {expect!r}；终端上只有：{seen!r}")
            consumed += seen[consumed:].index(expect) + len(expect)
            if send is not None:
                os.write(master, (send + "\n").encode())
        while time.monotonic() < deadline and pump():
            pass
        code = child.wait(timeout=max(0.1, deadline - time.monotonic()))
    except BaseException:
        child.send_signal(signal.SIGKILL)
        raise
    finally:
        os.close(master)
        if child.poll() is None:
            child.kill()
    return Session(code, seen, out_path.read_text("utf-8"), err_path.read_text("utf-8"))


class TestPromptsGoToTheTerminal:
    def test_address_prompt_when_no_server_is_given(self, tmp_path: Path, stub: Stub) -> None:
        """没有 --server 时先问地址、登录名，再问密码；提问在终端上，不在 stderr。"""
        session = run_in_terminal(
            tmp_path,
            ["login", "--name", "t"],
            [
                ("控制面地址", stub.url),
                ("登录名：", "alice"),
                ("密码：", PASSWORD),
                ("命令默认用哪个项目", ""),
            ],
        )
        assert session.code == 0, session
        for text in ("控制面地址", "登录名：", "密码："):
            assert text in session.terminal and text not in session.err, text
        assert "已登录" in session.out

    def test_login_name_prompt(self, tmp_path: Path, stub: Stub) -> None:
        session = run_in_terminal(
            tmp_path,
            ["login", "--server", stub.url, "--name", "t"],
            [("登录名：", "alice"), ("密码：", PASSWORD), ("命令默认用哪个项目", "")],
        )
        assert session.code == 0, session
        assert "登录名：" in session.terminal and "登录名：" not in session.err

    def test_project_list_and_retry_with_json_stdout_pure(self, tmp_path: Path, stub: Stub) -> None:
        """项目列表、输错标识后的重问都在终端上；`--json` 的 stdout 整个是一个 JSON。"""
        session = run_in_terminal(
            tmp_path,
            ["login", "--server", stub.url, "--login-name", "alice", "--json"],
            [
                ("密码：", PASSWORD),
                ("命令默认用哪个项目", "nope"),
                ("没有 nope", None),
                ("命令默认用哪个项目", "alpha"),
            ],
        )
        assert session.code == 0, session
        for text in (
            "你能进这些项目",
            "项目alpha（编辑者）",
            "项目default（编辑者）",
            "没有 nope",
            "命令默认用哪个项目",
        ):
            assert text in session.terminal, text
        for text in (
            "你能进这些项目",
            "项目alpha",
            "项目default",
            "没有 nope",
            "命令默认用哪个项目",
        ):
            assert text not in session.err, text
        summary = json.loads(session.out)  # 整个 stdout 就是一个 JSON
        assert summary["project"] == "alpha"
        for text in ("你能进这些项目", "项目alpha", "没有 nope", "命令默认用哪个项目", "密码"):
            assert text not in session.out, text

    def test_plain_http_warning_comes_before_the_password_prompt_on_the_terminal(
        self, tmp_path: Path
    ) -> None:
        session = run_in_terminal(
            tmp_path,
            ["login", "--server", PLAIN_HTTP_ADDRESS, "--login-name", "alice"],
            [("是 http 地址", None), ("密码：", PASSWORD)],
            refuse=True,
        )
        assert session.code == 2, session
        assert session.terminal.index("是 http 地址") < session.terminal.index("密码：")
        assert session.terminal.count("是 http 地址") == 1
        assert "http 地址" not in session.err

    def test_local_http_address_gets_no_warning(self, tmp_path: Path, stub: Stub) -> None:
        session = run_in_terminal(
            tmp_path,
            ["login", "--server", stub.url, "--login-name", "alice"],
            [("密码：", PASSWORD), ("命令默认用哪个项目", "")],
        )
        assert session.code == 0, session
        assert "http 地址" not in session.terminal and "http 地址" not in session.err


class TestNoControllingTerminal:
    """stdin 是终端、但进程没有控制终端（`/dev/tty` 打不开）：交互的步骤报错并说不用终端的做法，
    不退回 stderr、不退回标准输入。"""

    @pytest.mark.parametrize(
        "argv",
        [
            ["login"],  # 要问地址
            ["login", "--server", "http://127.0.0.1:1"],  # 要问登录名
            ["login", "--server", "http://127.0.0.1:1", "--login-name", "alice"],  # 要问密码
            ["login", "--server", PLAIN_HTTP_ADDRESS, "--login-name", "alice"],  # 要先出警告
        ],
        ids=["address", "login-name", "password", "plain-http-warning"],
    )
    def test_interactive_steps_stop_with_the_non_interactive_way(
        self, tmp_path: Path, argv: list[str]
    ) -> None:
        session = run_in_terminal(tmp_path, argv, [], controlling=False, refuse=True, timeout=10)
        assert session.code == 2, session
        assert "没有控制终端" in session.err and "--password-stdin" in session.err
        assert session.out == "" and session.terminal == ""

    def test_without_a_terminal_file_a_missing_terminal_is_not_created(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
    ) -> None:
        """没有 `/dev/tty` 时报错，不能因为写它而建出一个普通文件。"""
        missing = tmp_path / "no-such-tty"
        monkeypatch.setattr("sfly.cli.login.TERMINAL", str(missing))
        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setenv("SFLY_HOME", str(tmp_path / "home"))
        code = main(["login", "--server", "http://127.0.0.1:1", "--login-name", "alice"])
        assert code == 2 and "没有控制终端" in capsys.readouterr().err
        assert not missing.exists()


class TestNotInATerminalKeepsStderr:
    def test_plain_http_warning_goes_to_stderr_and_json_stdout_stays_json(
        self, tmp_path: Path, stub: Stub
    ) -> None:
        env = {**os.environ, "SFLY_HOME": str(tmp_path / "home"), "T_CTTY": "0", "T_REFUSE": "1"}
        for name in ("SFLY_API_TOKEN", "SFLY_SERVER", "SFLY_CONTROL_PLANE_URL", "SFLY_PROJECT"):
            env.pop(name, None)
        done = subprocess.run(
            [
                sys.executable,
                "-c",
                LAUNCH,
                "login",
                "--server",
                PLAIN_HTTP_ADDRESS,
                "--login-name",
                "alice",
                "--password-stdin",
                "--json",
            ],
            input=PASSWORD + "\n",
            capture_output=True,
            text=True,
            env=env,
            start_new_session=True,
            timeout=20,
        )
        assert done.returncode == 2, done
        assert done.stderr.count("是 http 地址") == 1  # 非终端：照旧写 stderr，只一次
        assert done.stdout == ""

    def test_success_prints_only_json_on_stdout(self, tmp_path: Path, stub: Stub) -> None:
        env = {**os.environ, "SFLY_HOME": str(tmp_path / "home"), "T_CTTY": "0", "T_REFUSE": "0"}
        for name in ("SFLY_API_TOKEN", "SFLY_SERVER", "SFLY_CONTROL_PLANE_URL", "SFLY_PROJECT"):
            env.pop(name, None)
        done = subprocess.run(
            [
                sys.executable,
                "-c",
                LAUNCH,
                "login",
                "--server",
                stub.url,
                "--login-name",
                "alice",
                "--password-stdin",
                "--json",
            ],
            input=PASSWORD + "\n",
            capture_output=True,
            text=True,
            env=env,
            start_new_session=True,
            timeout=20,
        )
        assert done.returncode == 0, done
        assert json.loads(done.stdout)["server"] == stub.url
