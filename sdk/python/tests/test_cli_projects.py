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
        # 按令牌给不同的回答（不在里面的令牌用 projects）；`raw` 非空时原样回这个响应体。
        self.projects_for: dict[str, list[dict[str, Any]]] = {}
        self.raw: Any = None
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

    def interactive(self, monkeypatch: pytest.MonkeyPatch, answers: list[str]) -> Iterator[str]:
        it = iter(answers)
        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setattr("sfly.cli.login.getpass.getpass", lambda prompt: PASSWORD)
        monkeypatch.setattr("builtins.input", lambda prompt="": next(it))
        return it

    def test_in_a_terminal_several_projects_are_asked_for_by_id_on_stderr(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        answers = self.interactive(monkeypatch, ["nope", "", "alpha"])
        # 输错的标识重问，回车取提示里的 default；
        # 列表和提问都在 stderr，--json 的 stdout 只有 JSON。
        argv = ("login", "--server", server.url, "--login-name", "alice", "--json")
        code, out, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert json.loads(out)["project"] == "default"
        assert "alpha" in err and "没有 nope" in err and "命令默认用哪个项目" in err
        assert stored_project(server) == "default"
        # 再登录一次，上次记的还能进，不问（答案还剩 alpha 没用）。
        run(capsys, monkeypatch, *argv)
        assert stored_project(server) == "default"
        assert next(answers) == "alpha"

    def test_a_numeric_project_id_is_taken_as_the_id_not_a_position(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("2"), project("alpha")]
        self.interactive(monkeypatch, ["1", "2"])
        argv = ("login", "--server", server.url, "--login-name", "alice")
        code, _, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert "没有 1" in err
        assert stored_project(server) == "2"

    def test_logging_out_or_switching_login_while_choosing_is_not_overwritten(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha"), project("default")]
        argv = ("login", "--server", server.url, "--login-name", "alice")
        # 选的时候另一个终端 sfly logout --local：选完不能把登录写回来。
        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setattr("sfly.cli.login.getpass.getpass", lambda prompt: PASSWORD)

        def logout_then(answer: str) -> Any:
            def ask(prompt: str = "") -> str:
                credentials.delete(server.url)
                return answer

            return ask

        monkeypatch.setattr("builtins.input", logout_then("alpha"))
        code, out, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert credentials.load(server.url) is None
        assert "没有记下项目" in out and "登录变了" in out
        # 选的时候换成了另一个登录：它原样留着，项目不写到它上面。
        other = credentials.StoredCredential(
            token="sfly_pat_" + "9" * 48, token_id="other", login_name="bob", name="n", saved_at=""
        )

        def switch(prompt: str = "") -> str:
            credentials.save(server.url, other)
            return "alpha"

        monkeypatch.setattr("builtins.input", switch)
        code, out, err = run(capsys, monkeypatch, *argv)
        assert code == 0, err
        assert credentials.load(server.url) == other

    def test_recording_the_project_failing_keeps_the_login_and_says_so(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.projects = [project("alpha")]

        def broken(*args: Any, **kwargs: Any) -> bool:
            raise OSError("磁盘满了")

        monkeypatch.setattr("sfly.cli.credentials.set_project", broken)
        code, out, err = login(capsys, monkeypatch)
        assert code == 0, err
        assert "没有记下项目（磁盘满了）" in out
        stored = credentials.load(server.url)
        assert stored is not None and stored.token == TOKEN and stored.project is None
        monkeypatch.undo()

    def test_a_malformed_project_list_keeps_the_login_and_says_so(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.raw = {"items": []}
        code, out, err = login(capsys, monkeypatch, "--json")
        assert code == 0, err
        assert json.loads(out)["project"] is None
        stored = credentials.load(server.url)
        assert stored is not None and stored.token == TOKEN and stored.project is None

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
