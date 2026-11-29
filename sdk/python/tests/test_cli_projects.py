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

from sfly.cli import credentials, main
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
                self._send(
                    201,
                    {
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
                    },
                )

            def do_DELETE(self) -> None:
                outer.requests.append(("DELETE", self.path))
                self._send(204)

            def do_GET(self) -> None:
                outer.requests.append(("GET", self.path))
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


def stored_project(server: FakeServer) -> str | None:
    stored = credentials.load(server.url)
    assert stored is not None
    return stored.project


class TestWhichProject:
    def save(self, server: FakeServer, project: str | None) -> None:
        credentials.save(
            server.url,
            credentials.StoredCredential(
                token=TOKEN,
                token_id="t1",
                login_name="alice",
                name="n",
                saved_at="",
                project=project,
            ),
        )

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

    def test_a_file_without_project_still_loads_and_saving_none_writes_no_key(
        self, server: FakeServer, home: Path
    ) -> None:
        self.save(server, None)
        raw = json.loads((home / "credentials.json").read_text())
        assert "project" not in raw["servers"][server.url]
        assert stored_project(server) is None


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

    def test_in_a_terminal_several_projects_are_asked_for(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        answers = iter(["9", "", "alpha"])
        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setattr("sfly.cli.login.getpass.getpass", lambda prompt: PASSWORD)
        monkeypatch.setattr("builtins.input", lambda prompt="": next(answers))
        # 第一次：输错的序号重问，回车取默认的 default。
        argv = ("login", "--server", server.url, "--login-name", "alice")
        code, _, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert "1. alpha" in err and "没有 9" in err
        assert stored_project(server) == "default"
        # 再登录一次，上次记的还能进，不问（答案还剩 alpha 没用）。
        run(capsys, monkeypatch, *argv)
        assert stored_project(server) == "default"
        assert next(answers) == "alpha"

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

    def test_an_older_control_plane_without_the_project_list_records_nothing(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = None
        code, out, _ = login(capsys, monkeypatch, "--json")
        assert code == 0
        assert json.loads(out)["project"] is None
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
        monkeypatch.setenv("SFLY_PROJECT", "gone")
        code, out, _ = run(capsys, monkeypatch, "project", "list", "--json")
        listed = json.loads(out)
        assert listed["current"] == {"project": "gone", "from": "env"}
        assert [p["id"] for p in listed["projects"]] == ["alpha", "default"]
        code, out, _ = run(capsys, monkeypatch, "project", "list")
        assert "你不在这个项目里" in out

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

    def test_use_needs_a_login(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        code, _, err = run(capsys, monkeypatch, "project", "use", "default")
        assert code == 2 and "sfly login" in err
