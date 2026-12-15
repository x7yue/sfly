"""平台命令带令牌：`Authorization` 怎么发、不发给谁（ADR 0029「凭据」，#491）。

存下来的令牌放进 `Authorization`；控制面和令牌都由环境变量给出时以环境变量为准；
重定向到别的源时不带令牌；发布也带令牌和归档的字节。
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fake_control_plane import OTHER_TOKEN, TOKEN, FakeServer, login, run

from sfly.cli import main
from sfly.cli.client import Client
from sfly.cli.errors import CliError
from sfly.cli.run_view import resolve_run


class TestPlatformCommandsUseTheToken:
    def test_the_stored_token_goes_in_authorization(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.requests.clear()
        code, _, err = run(capsys, monkeypatch, "run", "list", "--json")
        assert code == 0, err
        headers = server.headers_of("GET", "/projects/default/runs")
        assert headers["authorization"] == f"Bearer {TOKEN}"
        assert headers["x-sfly-client"].startswith("sfly-cli/")
        # 身份只由令牌决定（#494）：不带任何昵称请求头。
        assert not [name for name in headers if "nickname" in name]

    def test_without_a_token_the_request_is_sent_without_an_identity(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 不在命令行里替控制面判断：照样发请求，没有凭据时由控制面回 401（见下）。
        code, _, err = run(capsys, monkeypatch, "run", "list")
        assert code == 0, err
        headers = server.headers_of("GET", "/projects/default/runs")
        assert "authorization" not in headers
        assert not [name for name in headers if "nickname" in name]

    def test_there_is_no_nickname_option_anymore(
        self,
        home: Path,
        capsys: pytest.CaptureFixture[str],
    ) -> None:
        with pytest.raises(SystemExit) as caught:
            main(["run", "list", "--nickname", "小明"])
        assert caught.value.code == 2
        assert "unrecognized arguments: --nickname" in capsys.readouterr().err

    def test_sfly_api_token_beats_the_credentials_file(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        monkeypatch.setenv("SFLY_API_TOKEN", OTHER_TOKEN)
        code, _, err = run(capsys, monkeypatch, "run", "list")
        assert code == 0, err
        assert (
            server.headers_of("GET", "/projects/default/runs")["authorization"]
            == f"Bearer {OTHER_TOKEN}"
        )

    def test_a_401_says_to_run_sfly_login_with_or_without_a_token(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        server.runs_status = 401
        # 旧版命令行不带令牌：控制面开始要求凭据（#494）之后收到 401。
        code, _, err = run(capsys, monkeypatch, "run", "list")
        assert code == 2
        assert "sfly login" in err
        assert "下一步：sfly login" in err
        assert "SFLY_API_TOKEN" in err
        # 带着失效的令牌也一样。
        monkeypatch.setenv("SFLY_API_TOKEN", OTHER_TOKEN)
        code, out, err = run(capsys, monkeypatch, "run", "list", "--json")
        assert code == 2
        body = json.loads(err)["error"]
        assert body["code"] == "unauthorized" and body["next"] == "sfly login"
        assert "sfly login" in body["message"]

    def test_latest_uses_the_display_name_of_the_tokens_user(
        self,
        server: FakeServer,
        home: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        client = Client(server.url, token=TOKEN)
        assert client.owner_name() == "爱丽丝"
        assert resolve_run(client, "latest") == "3f9a1c2e-7b4d-4a55-9c1e-0d2b6a8e4f10"
        asked = [
            r["path"] for r in server.requests if r["path"].startswith("/projects/default/runs")
        ]
        assert asked and "triggered_by=%E7%88%B1%E4%B8%BD%E4%B8%9D" in asked[0]
        # 用户的显示名只问一次。
        assert len([r for r in server.requests if r["path"] == "/account/tokens"]) == 1

    def test_latest_without_a_token_asks_the_control_plane_and_says_to_run_sfly_login(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 没有令牌就没有「自己」：不在本机猜名字，问控制面得到 401，下一步是 sfly login。
        code, _, err = run(capsys, monkeypatch, "run", "show", "latest", "--json")
        assert code == 2
        body = json.loads(err)["error"]
        assert body["code"] == "unauthorized" and body["next"] == "sfly login"
        assert [r["path"] for r in server.requests] == ["/account/tokens"]

    def test_a_project_token_has_no_user_so_latest_says_so(self, server: FakeServer) -> None:
        # 项目令牌不能读 /account/tokens（403）：「自己触发的运行」没有意义。
        class Forbidden(Client):
            def get(self, path: str, query: Any = None) -> Any:
                from sfly.cli.client import ApiError

                raise ApiError(403, "forbidden", "这个接口只认登录和个人令牌")

        with pytest.raises(CliError) as caught:
            Forbidden(server.url, token=TOKEN).owner_name()
        assert caught.value.code == "token_without_user"


class TestTokenNeverLeavesTheControlPlane:
    """令牌只发给控制面：重定向到别的源（协议、主机、端口任一不同）时不带 `Authorization`。"""

    @pytest.fixture
    def other(self) -> Iterator[FakeServer]:
        fake = FakeServer()
        yield fake
        fake.close()

    def test_a_redirect_to_another_host_or_port_drops_the_token(
        self,
        server: FakeServer,
        other: FakeServer,
        home: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 另一个端口的同一台机器也是另一个源。
        server.redirect_to = f"{other.url}/landing"
        client = Client(server.url, token=TOKEN)
        assert client.request("GET", "/redirect") == {"landed": True}
        assert "authorization" not in other.headers_of("GET", "/landing")
        # 控制面自己收到的是带令牌的。
        assert server.headers_of("GET", "/redirect")["authorization"] == f"Bearer {TOKEN}"

    def test_a_redirect_within_the_same_origin_keeps_the_token(
        self, server: FakeServer, home: Path
    ) -> None:
        server.redirect_to = f"{server.url}/landing"
        client = Client(server.url, token=TOKEN)
        assert client.request("GET", "/redirect") == {"landed": True}
        assert server.headers_of("GET", "/landing")["authorization"] == f"Bearer {TOKEN}"

    def test_a_redirect_to_a_different_scheme_is_a_different_origin(self) -> None:
        from sfly.cli.client import origin_of

        assert origin_of("http://cp.example:8080/a") == origin_of("HTTP://CP.example:8080/b")
        assert origin_of("http://cp.example/a") == origin_of("http://cp.example:80/b")
        assert origin_of("http://cp.example/a") != origin_of("https://cp.example/a")
        assert origin_of("http://cp.example:8080/a") != origin_of("http://cp.example:8081/a")
        assert origin_of("http://cp.example/a") != origin_of("http://cp2.example/a")


class TestPublishUsesTheToken:
    def test_publish_sends_the_token_and_the_archive_bytes(
        self,
        server: FakeServer,
        home: Path,
        tmp_path: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        archive = tmp_path / "demo-1.0.0.sflypkg"
        archive.write_bytes(b"archive-bytes")
        code, out, err = run(capsys, monkeypatch, "publish", str(archive))
        assert code == 0, err
        assert "已发布 demo@1.0.0" in out
        request = next(r for r in server.requests if r["path"] == "/projects/default/packages")
        assert request["headers"]["authorization"] == f"Bearer {TOKEN}"
        assert request["headers"]["content-type"] == "application/octet-stream"
        assert request["body"] == b"archive-bytes"
        assert TOKEN not in out + err

    def test_publish_prints_the_servers_text_through_the_filter(
        self,
        server: FakeServer,
        home: Path,
        tmp_path: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """发布失败的错误信息、发布成功回的包名和版本是服务端的文字：CSI 这类转义序列去掉，
        别的控制字符（含串序列的开头和结尾）写成 `\\uXXXX`（#670）。"""
        archive = tmp_path / "demo-1.0.0.sflypkg"
        archive.write_bytes(b"archive-bytes")
        server.publish_status = 409
        server.publish_message = "冲突\x1b[2J\x1b]0;标题\x07\u202e结尾"
        code, out, err = run(capsys, monkeypatch, "publish", str(archive))
        assert code == 1
        assert "\x1b" not in out + err and "\x07" not in out + err
        # CSI 整段去掉，串序列（OSC）的开头和结尾写成转义、正文留着。
        assert "（HTTP 409 unauthorized）：冲突\\u001b]0;标题\\u0007\\u202e结尾" in err

        server.publish_status = 201
        server.publish_name = "demo\x1b[31m\u200b"
        server.publish_version = "1.0.0\x1b]0;t\x07\x85"
        code, out, err = run(capsys, monkeypatch, "publish", str(archive))
        assert code == 0, err
        assert "\x1b" not in out + err and "\x07" not in out + err
        assert out.startswith("已发布 demo\\u200b@1.0.0\\u001b]0;t\\u0007\\u0085（sha256 ")

    def test_publish_without_a_token_still_works_and_a_401_says_to_log_in(
        self,
        server: FakeServer,
        home: Path,
        tmp_path: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        archive = tmp_path / "demo-1.0.0.sflypkg"
        archive.write_bytes(b"archive-bytes")
        code, out, err = run(capsys, monkeypatch, "publish", str(archive))
        assert code == 0, err
        request = next(r for r in server.requests if r["path"] == "/projects/default/packages")
        assert "authorization" not in request["headers"]

        server.publish_status = 401
        code, _, err = run(capsys, monkeypatch, "publish", str(archive))
        assert code == 1
        assert "401" in err and "sfly login" in err
