"""命令用哪个项目（#499）：`--project` > `SFLY_PROJECT` > 登录时记下的 > `default`；
`sfly login` 记下一个项目，
`sfly project list` 列出我能进的项目、标出现在用的，`sfly project use` 换掉记下的。

假控制面（http.server）回答换令牌、吊销、`GET /projects` 和 `GET /projects/<项目>/secrets`
（看命令打到了哪个项目），经 `main([...])` 跑真实的命令。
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
from conftest import TerminalFile

from sfly.cli import credentials, main, project_record
from sfly.cli.client import Client

TOKEN = "sfly_pat_" + "0123456789abcdef" * 3
PASSWORD = "correct-horse-battery-1"


def project(id: str, role: str | None = "editor") -> dict[str, Any]:
    return {"id": id, "display_name": f"{id} 的名字", "role": role, "scopes": ["read"]}


class FakeServer:
    def __init__(self) -> None:
        self.requests: list[tuple[str, str]] = []
        # GET /projects 的回答；None 表示没有这个接口（旧版控制面）。
        self.projects: list[dict[str, Any]] | None = [project("default")]
        # 按令牌给不同的回答（不在里面的令牌用 projects）；`raw` 非空时原样回这个响应体。
        self.projects_for: dict[str, list[dict[str, Any]]] = {}
        self.raw: Any = None
        # 签发令牌的响应里改掉或去掉的字段（测形状不对时用）。
        self.issued_changes: dict[str, Any] = {}
        self.issued_without: tuple[str, ...] = ()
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
                body = json.loads(self.rfile.read(length))
                outer.requests.append(("POST", self.path))
                issued = {
                    "id": "00000000-0000-4000-8000-000000000001",
                    "kind": "personal",
                    "name": body["name"],
                    "prefix": TOKEN[:13],
                    "scopes": ["read"],
                    "project": None,
                    "created_at": "2026-01-01T00:00:00.000Z",
                    "expires_at": None,
                    "revoked_at": None,
                    "last_used_at": None,
                    "current": False,
                    "token": TOKEN,
                    **outer.issued_changes,
                }
                for key in outer.issued_without:
                    issued.pop(key)
                self._send(201, issued)

            def do_DELETE(self) -> None:
                outer.requests.append(("DELETE", self.path))
                self._send(204)

            def do_GET(self) -> None:
                outer.requests.append(("GET", self.path))
                if self.path == "/projects" and outer.raw is not None:
                    return self._send(200, outer.raw)
                token = (self.headers.get("authorization") or "").removeprefix("Bearer ")
                if self.path == "/projects" and token in outer.projects_for:
                    return self._send(200, {"projects": outer.projects_for[token]})
                if self.path == "/projects" and outer.projects is not None:
                    return self._send(200, {"projects": outer.projects})
                if self.path.endswith("/secrets"):
                    return self._send(200, {"secrets": []})
                self._send(404, {"error": {"code": "not_found", "message": "没有这个接口"}})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()

    def secrets_paths(self) -> list[str]:
        return [path for method, path in self.requests if path.endswith("/secrets")]


@pytest.fixture
def server() -> Iterator[FakeServer]:
    fake = FakeServer()
    yield fake
    fake.close()


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, server: FakeServer) -> Path:
    root = tmp_path / "sfly-home"
    monkeypatch.setenv("SFLY_HOME", str(root))
    monkeypatch.setenv("SFLY_SERVER", server.url)
    for name in ("SFLY_API_TOKEN", "SFLY_CONTROL_PLANE_URL", "SFLY_PROJECT"):
        monkeypatch.delenv(name, raising=False)
    return root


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
    capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch, *extra: str
) -> tuple[int, str, str]:
    return run(
        capsys,
        monkeypatch,
        "login",
        "--login-name",
        "alice",
        "--password-stdin",
        *extra,
        stdin=PASSWORD + "\n",
    )


def unreadable(monkeypatch: pytest.MonkeyPatch, target: Path) -> None:
    """只让读这一个文件得到 PermissionError（父目录照样可写）：root 跑测试时 chmod 拦不住读。"""
    original = Path.read_text

    def read_text(self: Path, *args: Any, **kwargs: Any) -> str:
        if self == target:
            raise PermissionError(13, "Permission denied", str(self))
        return original(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", read_text)


def stored_project(server: FakeServer) -> str | None:
    """本机登录的这台控制面记下的项目（和命令读的是同一个函数）。"""
    stored = credentials.load(server.url)
    assert stored is not None
    return project_record.recorded(server.url, stored)


class TestWhichProject:
    def save(self, server: FakeServer, project: str | None, token_id: str = "t1") -> None:
        credentials.save(
            server.url,
            credentials.StoredCredential(
                token=TOKEN, token_id="t1", login_name="alice", name="n", saved_at=""
            ),
        )
        if project is not None:
            project_record.record(server.url, token_id, project)

    def test_sfly_project_beats_the_recorded_project_which_beats_default(
        self, server: FakeServer, home: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        assert (Client.from_options(None).project, Client.from_options(None).project_source) == (
            "default",
            "default",
        )
        self.save(server, "alpha")
        client = Client.from_options(None)
        assert (client.project, client.project_source) == ("alpha", "login")
        monkeypatch.setenv("SFLY_PROJECT", "beta")
        client = Client.from_options(None)
        assert (client.project, client.project_source) == ("beta", "env")

    def test_an_empty_project_option_is_an_error_not_a_fallback(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        self.save(server, "alpha")
        code, out, err = run(capsys, monkeypatch, "secret", "list", "--project", "  ")
        assert code == 2 and out == ""
        assert "--project 不能是空的" in err
        assert server.secrets_paths() == []

    def test_the_project_option_does_not_read_a_broken_record(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        self.save(server, "alpha")
        path = project_record.record_path(server.url)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{not json")
        assert Client.from_options(None, project="gamma").project == "gamma"
        assert run(capsys, monkeypatch, "secret", "list", "--project", "gamma")[0] == 0
        assert server.secrets_paths() == ["/projects/gamma/secrets"]

    def test_the_recorded_project_belongs_to_that_login_not_to_sfly_api_token(
        self, server: FakeServer, home: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        self.save(server, "alpha")
        monkeypatch.setenv("SFLY_API_TOKEN", "sfly_prj_" + "a" * 48)
        assert Client.from_options(None).project == "default"

    def test_commands_put_the_project_in_the_path(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        self.save(server, "alpha")
        assert run(capsys, monkeypatch, "secret", "list")[0] == 0
        monkeypatch.setenv("SFLY_PROJECT", "beta")
        assert run(capsys, monkeypatch, "secret", "list")[0] == 0
        assert server.secrets_paths() == ["/projects/alpha/secrets", "/projects/beta/secrets"]

    def test_the_project_option_beats_everything_else(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        self.save(server, "alpha")
        monkeypatch.setenv("SFLY_PROJECT", "beta")
        client = Client.from_options(None, project="gamma")
        assert (client.project, client.project_source) == ("gamma", "option")
        assert run(capsys, monkeypatch, "secret", "list", "--project", "gamma")[0] == 0
        assert server.secrets_paths() == ["/projects/gamma/secrets"]
        server.projects = [project("gamma")]
        code, out, _ = run(capsys, monkeypatch, "project", "list", "--project", "gamma")
        assert code == 0 and "命令行的 --project" in out

    def test_a_record_for_another_login_is_ignored(
        self, server: FakeServer, home: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # 记录是上一个登录（另一个 token_id）记下的：现在的登录当没记，命令用 default。
        self.save(server, "alpha", token_id="previous-login")
        client = Client.from_options(None)
        assert (client.project, client.project_source) == ("default", "default")
        assert (
            "project"
            not in json.loads((home / "credentials.json").read_text())["servers"][server.url]
        )

    @pytest.mark.parametrize(
        "content",
        [
            "{not json",
            "[]",
            '{"server": "S", "token_id": "t1", "project": 7}',
            '{"server": "S", "project": "alpha"}',
            # token_id 对得上，别的字段缺了或类型不对：形状检查要完整。
            '{"token_id": "t1", "project": "alpha"}',
            '{"server": 7, "token_id": "t1", "project": "alpha"}',
            '{"server": "S", "token_id": "t1"}',
            '{"server": "S", "token_id": "t1", "project": ""}',
            '{"server": "S", "token_id": 5, "project": "alpha"}',
        ],
    )
    def test_a_broken_record_file_is_an_error_not_default(
        self, content: str, server: FakeServer, home: Path
    ) -> None:
        # 文件在、内容坏了：不当成没记过（那样命令会悄悄用 default，作用到另一个项目上）。
        self.save(server, None)
        path = project_record.record_path(server.url)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content.replace('"S"', json.dumps(server.url)))
        client = Client.from_options(None)
        with pytest.raises(project_record.RecordUnreadable) as raised:
            _ = client.project
        assert (
            raised.value.code == "project_record_unreadable" and str(path) in raised.value.message
        )

    def test_an_unreadable_record_fails_commands_that_need_the_project_and_project_use_repairs_it(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        self.save(server, "alpha")
        # 只在这一段里让读记录文件失败；出了这一段只还原这个补丁，环境（SFLY_HOME、SFLY_SERVER、没有
        # SFLY_PROJECT 和 SFLY_API_TOKEN）仍然是 home 夹具设好的。
        with monkeypatch.context() as unreadable_record:
            unreadable(unreadable_record, project_record.record_path(server.url))
            code, out, err = run(capsys, monkeypatch, "project", "list", "--json")
            assert code == 2 and out == ""
            assert json.loads(err)["error"]["code"] == "project_record_unreadable"
            assert "Permission denied" in json.loads(err)["error"]["message"]
            # SFLY_PROJECT 指定了项目时不读记录。
            with monkeypatch.context() as pinned:
                pinned.setenv("SFLY_PROJECT", "alpha")
                assert Client.from_options(None).project == "alpha"
            # sfly project use 整份替换记录（不读旧的），之后照常。
            code, out, err = run(capsys, monkeypatch, "project", "use", "default")
            assert code == 0, err
        assert Client.from_options(None).project == "default"

    def test_project_use_never_reads_the_old_record(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # use 整份替换记录，不读旧的（读不了的旧记录靠它修好）：客户端初始化也不读。
        server.projects = [project("alpha"), project("default")]
        self.save(server, "alpha")
        path = project_record.record_path(server.url)
        reads: list[Path] = []
        original = Path.read_text

        def counting(self: Path, *args: Any, **kwargs: Any) -> str:
            if self == path:
                reads.append(self)
            return original(self, *args, **kwargs)

        monkeypatch.setattr(Path, "read_text", counting)
        code, _, err = run(capsys, monkeypatch, "project", "use", "default")
        assert code == 0, err
        assert len(reads) == 0
        # 对照：要用到项目的命令照样读（读的是 use 写下的新记录）。
        code, out, err = run(capsys, monkeypatch, "project", "list", "--json")
        assert code == 0, err
        assert len(reads) == 1
        assert [p["id"] for p in json.loads(out) if p["current"]] == ["default"]

    def test_a_record_that_cannot_be_written_is_said_so(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha")]
        self.save(server, None)

        def denied(*args: Any, **kwargs: Any) -> None:
            raise PermissionError(13, "Permission denied")

        monkeypatch.setattr("sfly.cli.credentials.write_private_json", denied)
        code, _, err = run(capsys, monkeypatch, "project", "use", "alpha")
        assert code == 2 and "写不了本机的项目记录" in err and "Permission denied" in err


class TestLoginRecordsAProject:
    def test_the_only_project_is_recorded_and_used_by_later_commands(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha")]
        code, out, err = login(capsys, monkeypatch)
        assert code == 0, err
        assert stored_project(server) == "alpha"
        assert "命令默认用项目 alpha" in out
        run(capsys, monkeypatch, "secret", "list")
        assert server.secrets_paths() == ["/projects/alpha/secrets"]

    def test_the_project_is_asked_only_after_the_new_token_is_stored_and_the_old_one_revoked(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 问项目失败或被打断都不能影响登录：所以放在换令牌的两步都做完之后。
        # test_cli_login 只看前两步。
        assert login(capsys, monkeypatch)[0] == 0
        server.requests.clear()
        assert login(capsys, monkeypatch)[0] == 0
        assert [method for method, _ in server.requests] == ["POST", "DELETE", "GET"]
        assert server.requests[-1] == ("GET", "/projects")

    def test_without_a_terminal_several_projects_pick_default_or_else_the_first(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default"), project("zeta")]
        assert login(capsys, monkeypatch)[0] == 0
        assert stored_project(server) == "default"
        credentials.delete(server.url)
        server.projects = [project("alpha"), project("zeta")]
        assert login(capsys, monkeypatch)[0] == 0
        assert stored_project(server) == "alpha"

    def test_logging_in_again_keeps_the_previous_choice_while_it_is_still_open_to_me(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        login(capsys, monkeypatch)
        assert run(capsys, monkeypatch, "project", "use", "alpha")[0] == 0
        login(capsys, monkeypatch)
        assert stored_project(server) == "alpha"
        server.projects = [project("default")]
        login(capsys, monkeypatch)
        assert stored_project(server) == "default"

    def interactive(self, monkeypatch: pytest.MonkeyPatch, answers: list[str]) -> Iterator[str]:
        it = iter(answers)
        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setattr("sfly.cli.login.getpass.getpass", lambda prompt: PASSWORD)
        monkeypatch.setattr("builtins.input", lambda prompt="": next(it))
        return it

    def test_in_a_terminal_several_projects_are_asked_for_by_id_on_the_terminal(
        self,
        server: FakeServer,
        home: Path,
        terminal: TerminalFile,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        answers = self.interactive(monkeypatch, ["nope", "", "alpha"])
        # 输错的标识重问，回车取提示里的 default；
        # 列表和提问都在终端上（不在 stderr），--json 的 stdout 只有 JSON。
        argv = ("login", "--server", server.url, "--login-name", "alice", "--json")
        code, out, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert json.loads(out)["project"] == "default"
        shown = terminal.read()
        assert "alpha" in shown and "没有 nope" in shown and "命令默认用哪个项目" in shown
        assert "你能进这些项目" not in err and "没有 nope" not in err
        assert stored_project(server) == "default"
        # 再登录一次，上次记的还能进，不问（答案还剩 alpha 没用）。
        run(capsys, monkeypatch, *argv)
        assert stored_project(server) == "default"
        assert next(answers) == "alpha"

    def test_the_questions_text_from_the_server_is_made_printable(
        self,
        server: FakeServer,
        home: Path,
        terminal: TerminalFile,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 提问里出现的服务端文字（项目标识、显示名、角色、提示里的默认项目）都先过 printable：
        # CSI 去掉，双向控制字符、串序列的开头写成 \uXXXX，和别的命令输出服务端字段一样。
        evil = "ev\x1b[2Jil\u202e"
        server.projects = [
            {"id": evil, "display_name": "名\x1b]0;t\x07字", "role": "r\u202eole", "scopes": []},
            project("beta"),
        ]
        self.interactive(monkeypatch, [""])
        argv = ("login", "--server", server.url, "--login-name", "alice", "--json")
        code, out, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        shown = terminal.read()
        assert "\x1b" not in shown and "\u202e" not in shown and "\x07" not in shown
        assert "\\u202e" in shown  # 写成看得见的转义
        assert "命令默认用哪个项目？输入项目标识，直接回车是 evil\\u202e：" in shown
        assert "r\\u202eole" in shown

    def test_a_numeric_project_id_is_taken_as_the_id_not_a_position(
        self,
        server: FakeServer,
        home: Path,
        terminal: TerminalFile,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("2"), project("alpha")]
        self.interactive(monkeypatch, ["1", "2"])
        argv = ("login", "--server", server.url, "--login-name", "alice")
        code, _, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert "没有 1" in terminal.read()
        assert stored_project(server) == "2"

    def test_logging_out_or_switching_login_while_choosing_never_touches_the_credentials(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        argv = ("login", "--server", server.url, "--login-name", "alice")
        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setattr("sfly.cli.login.getpass.getpass", lambda prompt: PASSWORD)

        # 选的时候另一个终端 sfly logout --local：项目记在别的文件里，登录不会回来。
        def logout(prompt: str = "") -> str:
            credentials.delete(server.url)
            return "alpha"

        monkeypatch.setattr("builtins.input", logout)
        code, _, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert credentials.load(server.url) is None
        # 选的时候换成了另一个登录：凭据文件一个字节都不变，记下的项目也不算到它头上。
        other = credentials.StoredCredential(
            token="sfly_pat_" + "9" * 48, token_id="other", login_name="bob", name="n", saved_at=""
        )
        saved: list[bytes] = []

        def switch(prompt: str = "") -> str:
            credentials.save(server.url, other)
            saved.append((home / "credentials.json").read_bytes())
            return "alpha"

        monkeypatch.setattr("builtins.input", switch)
        code, _, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert (home / "credentials.json").read_bytes() == saved[0]
        assert project_record.recorded(server.url, other) is None

    def test_project_use_does_not_touch_the_credentials_file(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        login(capsys, monkeypatch)
        before = (home / "credentials.json").read_bytes()
        assert run(capsys, monkeypatch, "project", "use", "alpha")[0] == 0
        assert (home / "credentials.json").read_bytes() == before
        assert stored_project(server) == "alpha"

    def test_recording_the_project_failing_keeps_the_login_and_says_so_in_json_too(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha")]

        def broken(*args: Any, **kwargs: Any) -> None:
            raise OSError("磁盘满了")

        monkeypatch.setattr("sfly.cli.project_record.record", broken)
        code, out, err = login(capsys, monkeypatch)
        assert code == 0, err
        assert "已登录" in out and "没有记下项目（写不了本机的项目记录：磁盘满了）" in out
        code, out, err = login(capsys, monkeypatch, "--json")
        assert code == 0, err
        summary = json.loads(out)
        assert summary["project"] is None
        assert summary["project_unrecorded"]["code"] == "failed"
        assert "磁盘满了" in summary["project_unrecorded"]["message"]
        assert "没有记下项目" in err
        stored = credentials.load(server.url)
        assert stored is not None and stored.token == TOKEN

    @pytest.mark.parametrize(
        "raw",
        [
            {"items": []},
            {"projects": [{"id": "alpha", "display_name": "甲", "role": {"x": 1}}]},
            {"projects": [{"id": "alpha", "display_name": 7, "role": "editor"}]},
            {"projects": [{"id": "", "display_name": "甲", "role": None}]},
            # 缺 role：契约要求字段存在（平台管理员不是成员时是 null），不能当成 null。
            {"projects": [{"id": "alpha", "display_name": "甲"}]},
        ],
    )
    def test_a_malformed_project_list_keeps_the_login_and_says_so(
        self,
        raw: Any,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.raw = raw
        code, out, err = login(capsys, monkeypatch, "--json")
        assert code == 0, err
        summary = json.loads(out)
        assert summary["project"] is None
        assert summary["project_unrecorded"]["code"] == "failed"
        assert "不是约定的形状" in err
        stored = credentials.load(server.url)
        assert stored is not None and stored.token == TOKEN
        assert stored_project(server) is None

    def test_a_malformed_role_while_asking_in_a_terminal_keeps_the_login(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.raw = {
            "projects": [
                {"id": "alpha", "display_name": "甲", "role": {"x": 1}},
                {"id": "beta", "display_name": "乙", "role": "editor"},
            ]
        }
        self.interactive(monkeypatch, ["alpha"])
        code, out, err = run(
            capsys, monkeypatch, "login", "--server", server.url, "--login-name", "a"
        )
        assert code == 0, err
        assert "已登录" in out and "没有记下项目" in out

    def test_ctrl_c_while_choosing_keeps_the_login(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setattr("sfly.cli.login.getpass.getpass", lambda prompt: PASSWORD)

        def interrupt(prompt: str = "") -> str:
            raise KeyboardInterrupt

        monkeypatch.setattr("builtins.input", interrupt)
        code, out, err = run(
            capsys, monkeypatch, "login", "--server", server.url, "--login-name", "a"
        )
        assert code == 0, err
        assert "已登录" in out and "没有记下项目（记项目时中断了）" in out
        assert credentials.load(server.url) is not None and stored_project(server) is None

    @pytest.mark.parametrize(
        ("changes", "without"),
        [
            ({"scopes": "read"}, ()),
            ({}, ("expires_at",)),
            ({"expires_at": 7}, ()),
            ({}, ("prefix",)),
        ],
        ids=["scopes-not-a-list", "no-expires_at", "expires_at-not-a-string", "no-prefix"],
    )
    def test_a_malformed_issued_token_fails_before_anything_is_saved(
        self,
        changes: dict[str, Any],
        without: tuple[str, ...],
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        code, _, err = login(capsys, monkeypatch)
        assert code == 0, err
        before = credentials.load(server.url)
        server.requests.clear()
        server.issued_changes, server.issued_without = changes, without
        code, out, err = login(capsys, monkeypatch)
        assert code == 2 and "签发令牌的响应不是约定的形状" in err and out == ""
        # 原来的登录原封不动：凭据没换，旧令牌也没吊销。
        assert credentials.load(server.url) == before
        assert [m for m, _ in server.requests] == ["POST"]

    def test_an_unreadable_previous_record_keeps_the_new_login_and_neither_picks_nor_rewrites(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 第一次登录记下 alpha；之后记录文件读不了（目录照样可写），第二次登录签发另一个令牌。
        server.projects = [project("alpha")]
        code, _, err = login(capsys, monkeypatch)
        assert code == 0, err
        first = credentials.load(server.url)
        assert first is not None and stored_project(server) == "alpha"
        path = project_record.record_path(server.url)
        before = path.read_bytes()
        server.projects = [project("alpha"), project("default")]
        new_token = "sfly_pat_" + "fedcba9876543210" * 3
        new_id = "00000000-0000-4000-8000-000000000002"
        server.issued_changes = {"token": new_token, "id": new_id}
        server.requests.clear()
        unreadable(monkeypatch, path)
        code, out, err = login(capsys, monkeypatch, "--json")
        assert code == 0, err
        summary = json.loads(out)
        assert summary["token_id"] == new_id
        assert summary["project"] is None
        assert summary["project_unrecorded"]["code"] == "failed"
        assert "读不了本机记下的项目" in summary["project_unrecorded"]["message"]
        assert "没有记下项目（读不了本机记下的项目" in err
        # 新令牌存好了、旧的吊销了；没有去选项目，记录一个字节都没改。
        stored = credentials.load(server.url)
        assert stored is not None and (stored.token, stored.token_id) == (new_token, new_id)
        assert ("DELETE", f"/account/tokens/{first.token_id}") in server.requests
        assert ("GET", "/projects") not in server.requests
        assert path.read_bytes() == before

    def test_a_previous_record_that_is_not_utf8_says_what_the_next_command_will_do(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 记录文件不是 UTF-8：重新登录照常成功，但下一条不指定项目的命令会拒绝（不退回 default）。
        # 登录说的话要和下一条命令的行为一致：不能说「命令先用 default」。
        server.projects = [project("alpha"), project("default")]
        code, _, err = login(capsys, monkeypatch)
        assert code == 0, err
        path = project_record.record_path(server.url)
        path.write_bytes(b"\xff\xfe\x00 not utf-8")
        server.issued_changes = {"id": "00000000-0000-4000-8000-000000000002"}
        code, out, err = login(capsys, monkeypatch, "--json")
        assert code == 0, err
        assert json.loads(out)["project_unrecorded"]["code"] == "failed"
        assert "不是 UTF-8" in err
        assert "命令先用 default" not in err
        assert "sfly project use" in err and "SFLY_PROJECT" in err
        # 下一条命令：照说的那样拒绝。
        code, out, next_err = run(capsys, monkeypatch, "project", "list", "--json")
        assert code == 2 and out == ""
        assert json.loads(next_err)["error"]["code"] == "project_record_unreadable"
        # 提示里说的办法有用：sfly project use 换掉它，之后的命令照常。
        code, _, err = run(capsys, monkeypatch, "project", "use", "alpha")
        assert code == 0, err
        code, out, err = run(capsys, monkeypatch, "project", "list", "--json")
        assert code == 0, err
        assert [p["id"] for p in json.loads(out) if p["current"]] == ["alpha"]

    def test_ctrl_c_while_reading_the_previous_project_keeps_the_new_login(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        code, _, err = login(capsys, monkeypatch)
        assert code == 0, err

        def interrupt(*args: Any) -> str | None:
            raise KeyboardInterrupt

        monkeypatch.setattr("sfly.cli.project_record.recorded", interrupt)
        code, out, err = login(capsys, monkeypatch, "--json")
        assert code == 0, err
        summary = json.loads(out)
        assert summary["token_id"] == "00000000-0000-4000-8000-000000000001"
        assert summary["project"] is None
        assert summary["project_unrecorded"]["code"] == "failed"
        assert "没有记下项目（记项目时中断了）" in err
        stored = credentials.load(server.url)
        assert stored is not None and stored.token == TOKEN

    def test_no_project_yet_says_whom_to_ask_and_the_login_still_works(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = []
        code, out, _ = login(capsys, monkeypatch)
        assert code == 0
        assert "还没有加入任何项目" in out
        assert stored_project(server) is None
        code, out, err = login(capsys, monkeypatch, "--json")
        assert json.loads(out)["project_unrecorded"]["code"] == "no_projects"
        assert "还没有加入任何项目" in err

    def test_an_older_control_plane_without_the_project_list_records_nothing_quietly(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = None
        code, out, err = login(capsys, monkeypatch, "--json")
        assert code == 0
        summary = json.loads(out)
        assert (summary["project"], summary["project_unrecorded"]) == (None, None)
        assert "项目" not in err
        assert stored_project(server) is None


class TestProjectCommands:
    def test_list_marks_the_project_in_use_and_where_it_came_from(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha", "project_admin"), project("default", None)]
        login(capsys, monkeypatch)
        code, out, _ = run(capsys, monkeypatch, "project", "list")
        assert code == 0
        lines = out.splitlines()
        assert any(line.startswith("*") and "default" in line for line in lines)
        assert "项目管理员" in out and "平台管理员（不是成员）" in out
        assert "登录时记下的" in out
        code, out, err = run(capsys, monkeypatch, "project", "list", "--json")
        listed = json.loads(out)
        assert [(p["id"], p["current"]) for p in listed] == [("alpha", False), ("default", True)]
        assert "登录时记下的" in err
        monkeypatch.setenv("SFLY_PROJECT", "gone")
        code, out, _ = run(capsys, monkeypatch, "project", "list")
        assert "你不在这个项目里" in out

    def test_list_follows_the_list_convention_but_judges_with_every_project(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project(f"p{i:02d}") for i in range(60)]
        login(capsys, monkeypatch)
        monkeypatch.setenv("SFLY_PROJECT", "p55")
        code, out, _ = run(capsys, monkeypatch, "project", "list")
        assert code == 0
        assert "p49" in out and "p50" not in out
        assert "还有 10 个项目没有显示（共 60 个项目），加 --limit 60 查看全部" in out
        # 现在用的 p55 没显示出来，但在能进的项目里：不说「你不在这个项目里」。
        assert "你不在这个项目里" not in out
        code, out, _ = run(capsys, monkeypatch, "project", "list", "--limit", "60", "--json")
        assert len(json.loads(out)) == 60
        # use 也看全部：第 60 个照样能选。
        assert run(capsys, monkeypatch, "project", "use", "p59")[0] == 0
        assert stored_project(server) == "p59"

    def test_list_with_no_project(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = []
        login(capsys, monkeypatch)
        code, out, _ = run(capsys, monkeypatch, "project", "list")
        assert code == 0 and "还没有加入任何项目" in out

    def test_use_records_a_project_i_can_enter_and_refuses_others(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        login(capsys, monkeypatch)
        code, out, err = run(capsys, monkeypatch, "project", "use", "nope")
        assert code == 2 and "alpha、default" in err
        assert stored_project(server) == "default"
        monkeypatch.setenv("SFLY_PROJECT", "beta")
        code, out, err = run(capsys, monkeypatch, "project", "use", "alpha")
        assert code == 0 and "alpha" in out and "SFLY_PROJECT=beta 仍然优先" in out
        assert stored_project(server) == "alpha"

    def test_use_checks_with_the_stored_logins_own_token_not_sfly_api_token(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 文件里的登录只能进 alpha，环境变量里别人的个人令牌只能进 beta。
        env_token = "sfly_pat_" + "e" * 48
        server.projects_for = {TOKEN: [project("alpha")], env_token: [project("beta")]}
        login(capsys, monkeypatch)
        assert stored_project(server) == "alpha"
        monkeypatch.setenv("SFLY_API_TOKEN", env_token)
        code, _, err = run(capsys, monkeypatch, "project", "use", "beta")
        assert code == 2 and "不能进项目 beta" in err and "alpha" in err
        assert stored_project(server) == "alpha"

    def test_use_needs_a_login(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        code, _, err = run(capsys, monkeypatch, "project", "use", "default")
        assert code == 2 and "sfly login" in err
