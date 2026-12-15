"""`sfly login`：用密码换令牌、存进凭据文件（ADR 0029「凭据」，#491）。

凭据文件的权限（文件 0600、目录 0700，松 umask 也不变）、已存在时不覆盖、
令牌和密码不出现在输出和命令行参数里；登录的回应里不带昵称。
以及读凭据文件时的提示：文件谁都能读时提醒一次。

用本地的假控制面（`fake_control_plane.py`）经 `main([...])` 跑真实的命令。
"""

from __future__ import annotations

import io
import json
import os
import stat
from pathlib import Path

import pytest
from fake_control_plane import OTHER_TOKEN, PASSWORD, TOKEN, FakeServer, login, run

from sfly.cli import credentials, main


class TestCredentialsFile:
    def test_saved_file_is_0600_and_the_directory_0700_even_with_a_loose_umask(
        self, tmp_path: Path
    ) -> None:
        path = tmp_path / "newdir" / "credentials.json"
        old = os.umask(0)
        try:
            credentials.save(
                "http://sfly.example:8080/",
                credentials.StoredCredential(
                    TOKEN, "id-1", "alice", "笔记本", "2026-01-01T00:00:00Z"
                ),
                path,
            )
        finally:
            os.umask(old)
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data["servers"]["http://sfly.example:8080"]["token"] == TOKEN
        # 重写（覆盖已有的文件）之后权限不变。
        credentials.save(
            "http://sfly.example:8080",
            credentials.StoredCredential(
                OTHER_TOKEN, "id-2", "alice", "笔记本", "2026-01-02T00:00:00Z"
            ),
            path,
        )
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        assert not [p for p in path.parent.iterdir() if p != path], "没有留下临时文件"

    def test_several_servers_each_keep_their_own_and_removing_the_last_deletes_the_file(
        self, tmp_path: Path
    ) -> None:
        path = tmp_path / "credentials.json"
        a = credentials.StoredCredential(TOKEN, "a", "alice", "n", "t")
        b = credentials.StoredCredential(OTHER_TOKEN, "b", "bob", "n", "t")
        credentials.save("http://a.example", a, path)
        credentials.save("http://b.example/", b, path)
        assert credentials.load("http://a.example/", path) == a
        assert credentials.load("http://b.example", path) == b
        assert credentials.load("http://c.example", path) is None
        assert credentials.delete("http://a.example", path) is True
        assert credentials.delete("http://a.example", path) is False
        assert credentials.load("http://b.example", path) == b
        assert credentials.delete("http://b.example", path) is True
        assert not path.exists()

    def test_a_broken_or_foreign_file_is_treated_as_no_credentials(self, tmp_path: Path) -> None:
        path = tmp_path / "credentials.json"
        for text in ("", "not json", "[]", '{"servers": []}', '{"servers": {"http://a": 1}}'):
            path.write_text(text, encoding="utf-8")
            assert credentials.load("http://a", path) is None, text

    def test_env_token_beats_the_file_and_the_file_beats_nothing(self, tmp_path: Path) -> None:
        path = tmp_path / "credentials.json"
        stored = credentials.StoredCredential(TOKEN, "a", "alice", "n", "t")
        credentials.save("http://a.example", stored, path)
        assert credentials.resolve_token("http://a.example", {}, path) == credentials.ResolvedToken(
            TOKEN, "file", stored
        )
        env = {"SFLY_API_TOKEN": f"  {OTHER_TOKEN} "}
        resolved = credentials.resolve_token("http://a.example", env, path)
        assert resolved and resolved.token == OTHER_TOKEN and resolved.source == "env"
        assert credentials.resolve_token("http://nowhere", {}, path) is None
        # 不用 SFLY_TOKEN：它是 Agent 的共享注册令牌，会和这里混。
        assert (
            credentials.resolve_token("http://nowhere", {"SFLY_TOKEN": "agent-secret"}, path)
            is None
        )


class TestCredentialsFilePermissions:
    def test_a_world_readable_file_is_noted(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        path = home / "credentials.json"
        assert credentials.loose_permissions(path) is None
        code, _, err = run(capsys, monkeypatch, "run", "list")
        assert code == 0 and "权限" not in err

        path.chmod(0o644)
        assert credentials.loose_permissions(path) == "0644"
        code, _, err = run(capsys, monkeypatch, "run", "list")
        assert code == 0
        assert "0644" in err and "chmod 600" in err
        assert TOKEN not in err

    def test_the_environment_token_does_not_trigger_it(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        (home / "credentials.json").chmod(0o644)
        monkeypatch.setenv("SFLY_API_TOKEN", OTHER_TOKEN)
        _, _, err = run(capsys, monkeypatch, "run", "list")
        assert "权限" not in err


class TestLogin:
    def test_exchanges_the_password_for_a_token_and_stores_it_0600_without_printing_it(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        code, out, err = login(capsys, monkeypatch, "--name", "我的电脑")
        assert code == 0, err
        # 令牌的原值和密码都不出现在输出里。
        for text in (out, err):
            assert TOKEN not in text
            assert PASSWORD not in text
        assert server.url in out and "alice" in out and "我的电脑" in out
        request = next(r for r in server.requests if r["method"] == "POST")
        assert request["path"] == "/account/tokens"
        assert request["body"] == {
            "name": "我的电脑",
            "login_name": "alice",
            "password": PASSWORD,
        }
        path = home / "credentials.json"
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        stored = credentials.load(server.url)
        assert stored and stored.token == TOKEN and stored.login_name == "alice"
        assert stored.token_id == "00000000-0000-4000-8000-000000000001"

    def test_json_output_has_no_token_either(
        self,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        code, out, err = login(capsys, monkeypatch, "--json")
        assert code == 0, err
        summary = json.loads(out)
        assert summary["login_name"] == "alice"
        assert summary["credentials_file"] == str(home / "credentials.json")
        assert "token" not in summary
        assert TOKEN not in out

    def test_the_exchange_request_never_carries_an_existing_token(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setenv("SFLY_API_TOKEN", OTHER_TOKEN)
        code, _, err = login(capsys, monkeypatch)
        assert code == 0, err
        assert "authorization" not in server.headers_of("POST", "/account/tokens")

    def test_the_password_cannot_be_given_on_the_command_line(
        self,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        with pytest.raises(SystemExit) as caught:
            main(["login", "--login-name", "alice", "--password", PASSWORD])
        assert caught.value.code == 2
        assert "unrecognized arguments" in capsys.readouterr().err

    def test_no_terminal_and_no_password_stdin_is_an_error_that_says_what_to_do(
        self,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.setattr("sys.stdin", io.StringIO(""))
        code, _, err = run(capsys, monkeypatch, "login", "--login-name", "alice")
        assert code == 2
        assert "--password-stdin" in err and "SFLY_API_TOKEN" in err
        assert not (home / "credentials.json").exists()
        code, _, err = run(
            capsys, monkeypatch, "login", "--login-name", "alice", "--password-stdin", stdin=""
        )
        assert code == 2 and "没有从标准输入读到密码" in err

    def test_wrong_password_is_reported_plainly_and_nothing_is_stored(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.issue_error = (
            401,
            {"error": {"code": "invalid_credentials", "message": "登录名或密码不对"}},
        )
        code, _, err = login(capsys, monkeypatch, password="wrong-password-1")
        assert code == 2
        assert "登录名或密码不对" in err
        # 登录名或密码不对不是「没登录」：不叫人再运行 sfly login。
        assert "下一步：sfly login" not in err
        assert "wrong-password-1" not in err
        assert not (home / "credentials.json").exists()

    def test_rate_limited_and_name_taken_say_what_to_do_next(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.issue_error = (
            429,
            {"error": {"code": "too_many_attempts", "message": "失败次数太多，请 30 秒之后再试"}},
        )
        code, _, err = login(capsys, monkeypatch)
        assert code == 2 and "30 秒之后再试" in err and "稍后再运行 sfly login" in err
        server.issue_error = (
            409,
            {"error": {"code": "token_name_taken", "message": "已经有一个同名的有效令牌"}},
        )
        code, _, err = login(capsys, monkeypatch)
        assert code == 2 and "sfly login --name" in err

    def test_logging_in_again_issues_the_new_token_first_then_revokes_the_previous_with_itself(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.requests.clear()
        assert login(capsys, monkeypatch)[0] == 0
        methods = [(r["method"], r["path"]) for r in server.requests]
        # 先换到新的（存好），再吊销旧的：反过来的话密码输错时旧登录没了、新的又没签出来。
        assert methods[:2] == [
            ("POST", "/account/tokens"),
            ("DELETE", "/account/tokens/00000000-0000-4000-8000-000000000001"),
        ]
        # 旧令牌用它自己吊销它自己；新令牌换进了凭据文件。
        assert server.requests[1]["headers"]["authorization"] == f"Bearer {TOKEN}"
        stored = credentials.load(server.url)
        assert stored and stored.token == OTHER_TOKEN

    def test_a_failing_revoke_of_the_old_token_does_not_block_logging_in(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.revoke_status = 401  # 旧令牌已经失效
        assert login(capsys, monkeypatch)[0] == 0
        stored = credentials.load(server.url)
        assert stored and stored.token == OTHER_TOKEN

    def test_a_wrong_password_on_a_second_login_leaves_the_working_login_alone(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.requests.clear()
        server.issue_error = (
            401,
            {"error": {"code": "invalid_credentials", "message": "登录名或密码不对"}},
        )
        code, _, err = login(capsys, monkeypatch, password="wrong-password-1")
        assert code == 2 and "登录名或密码不对" in err
        # 没有吊销任何令牌，凭据文件里原来的令牌原封不动，之后的命令照常。
        assert [(r["method"], r["path"]) for r in server.requests] == [("POST", "/account/tokens")]
        stored = credentials.load(server.url)
        assert stored and stored.token == TOKEN
        assert run(capsys, monkeypatch, "run", "list")[0] == 0

    def test_rate_limited_or_unreachable_second_login_also_keeps_the_old_one(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.requests.clear()
        server.issue_error = (429, {"error": {"code": "too_many_attempts", "message": "太快了"}})
        assert login(capsys, monkeypatch)[0] == 2
        assert [r["method"] for r in server.requests] == ["POST"]
        stored = credentials.load(server.url)
        assert stored and stored.token == TOKEN

    def test_the_old_token_holding_the_default_name_does_not_block_the_new_one(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.requests.clear()
        # 旧令牌还有效，占着这个名字：第一次换新的撞上同名，带后缀再换一次；成功之后才吊销旧的。
        server.issue_errors = [
            (409, {"error": {"code": "token_name_taken", "message": "已经有一个同名的有效令牌"}})
        ]
        code, _, err = login(capsys, monkeypatch, "--name", "我的电脑")
        assert code == 0, err
        posts = [r for r in server.requests if r["method"] == "POST"]
        assert [r["body"]["name"] for r in posts] == ["我的电脑", "我的电脑·新"]
        assert [r["method"] for r in server.requests] == ["POST", "POST", "DELETE", "GET"]
        stored = credentials.load(server.url)
        assert stored and stored.token == OTHER_TOKEN and stored.name == "我的电脑·新"

    def test_a_name_taken_without_a_previous_login_is_not_retried(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.issue_errors = [
            (409, {"error": {"code": "token_name_taken", "message": "已经有一个同名的有效令牌"}})
        ]
        code, _, err = login(capsys, monkeypatch)
        assert code == 2 and "sfly login --name" in err
        assert [r["method"] for r in server.requests] == ["POST"]

    def test_the_password_prompt_is_hidden_getpass_not_input(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        asked: list[str] = []

        def fake_getpass(prompt: str = "") -> str:
            asked.append(prompt)
            return PASSWORD

        def no_input(prompt: str = "") -> str:
            raise AssertionError(f"密码不能用会回显的 input 读：{prompt!r}")

        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setattr("getpass.getpass", fake_getpass)
        monkeypatch.setattr("builtins.input", no_input)
        code, _, err = run(
            capsys, monkeypatch, "login", "--server", server.url, "--login-name", "alice"
        )
        assert code == 0, err
        assert asked == ["密码："]
        request = next(r for r in server.requests if r["method"] == "POST")
        assert request["body"]["password"] == PASSWORD
