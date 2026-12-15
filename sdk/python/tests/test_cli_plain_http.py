"""往不是本机的 `http://` 地址发令牌或密码时的明文提示（ADR 0029「凭据」，#491）。

提示只在明文地址上出现一次，本机和 `https://` 都不提；问完密码、真正发请求时不再重复。
"""

from __future__ import annotations

import io
from pathlib import Path

import pytest
from conftest import TerminalFile
from fake_control_plane import PASSWORD, TOKEN, FakeServer, login, run

from sfly.cli.client import Client
from sfly.cli.errors import CliError


class TestPlainHttpNote:
    AGENTS = "/projects/default/agents"  # `sfly agent list` 发的请求

    def test_a_token_over_non_local_http_is_noted_once(
        self,
        home: Path,
        unreachable: list[str],
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 命令行：带着令牌往不是本机的 http:// 地址发请求，提示一次；连不上，退出码 2。
        monkeypatch.setenv("SFLY_API_TOKEN", TOKEN)
        server = "http://cp.example.test:1"
        code, out, err = run(capsys, monkeypatch, "agent", "list", "--server", server)
        assert code == 2 and unreachable == [f"{server}{self.AGENTS}"]
        assert err.count("明文") == 1 and "https" in err
        assert TOKEN not in out + err
        # 同一个客户端接着再发：不再重复提示。
        stderr = io.StringIO()
        client = Client(server, token=TOKEN, stderr=stderr)
        for _ in range(2):
            with pytest.raises(CliError):
                client.get(self.AGENTS)
        assert unreachable[1:] == [f"{server}{self.AGENTS}"] * 2
        assert stderr.getvalue().count("明文") == 1

    def test_no_note_for_localhost_https_or_without_a_token(
        self,
        home: Path,
        unreachable: list[str],
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        for server, token in (
            ("http://127.0.0.1:1", TOKEN),
            ("http://localhost:1", TOKEN),
            ("https://cp.example.test:1", TOKEN),
            ("http://cp.example.test:1", None),
        ):
            if token is None:
                monkeypatch.delenv("SFLY_API_TOKEN", raising=False)
            else:
                monkeypatch.setenv("SFLY_API_TOKEN", token)
            code, _, err = run(capsys, monkeypatch, "agent", "list", "--server", server)
            # 请求发出去了（连不上，退出码 2），没有提示。
            assert code == 2 and unreachable[-1] == f"{server}{self.AGENTS}", (server, token)
            assert "明文" not in err, (server, token)


class TestPlainHttpPasswordNote:
    """第一次 `sfly login`（还没有令牌）往不是本机的 `http://` 地址发密码：发之前也提示。"""

    def test_login_over_non_local_http_notes_that_the_password_is_sent_in_the_clear(
        self,
        home: Path,
        unreachable: list[str],
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        code, out, err = login(capsys, monkeypatch, "--server", "http://cp.example.test:1")
        assert code == 2  # 连不上：提示在发之前
        assert unreachable == ["http://cp.example.test:1/account/tokens"]
        assert err.count("明文") == 1 and "密码" in err and "https" in err
        assert PASSWORD not in out + err

    def test_no_note_for_localhost_or_https(
        self,
        server: FakeServer,
        home: Path,
        unreachable: list[str],
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        code, _, err = login(capsys, monkeypatch)  # 本机的假控制面
        assert code == 0 and "明文" not in err
        for url in (
            "http://localhost:1",
            "http://127.0.0.1:1",
            "http://127.0.0.2:1",
            "http://127.255.255.254:1",
            "http://[::1]:1",
            "https://cp.example.test:1",
        ):
            code, _, err = login(capsys, monkeypatch, "--server", url)
            assert code == 2 and unreachable[-1] == f"{url}/account/tokens", url
            assert "明文" not in err, url

    def test_zero_address_and_non_loopback_addresses_are_still_noted(
        self,
        home: Path,
        unreachable: list[str],
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        for url in ("http://0.0.0.0:1", "http://192.168.1.2:1", "http://10.0.0.5:1"):
            code, _, err = login(capsys, monkeypatch, "--server", url)
            # 发请求之前提示过一次，发的时候不再重复。
            assert code == 2 and unreachable[-1] == f"{url}/account/tokens", url
            assert err.count("明文") == 1, url

    def test_interactive_login_shows_the_note_before_asking_for_the_password(
        self,
        home: Path,
        unreachable: list[str],
        terminal: TerminalFile,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """在终端里运行：先提示、再问密码（想放弃的人不用输完密码才看到）；发请求时不再重复。"""
        asked: list[str] = []

        def fake_getpass(prompt: str = "") -> str:
            asked.append(terminal.read())  # 问密码的这一刻，终端上已经有什么
            return PASSWORD

        monkeypatch.setattr("sfly.cli.login._interactive", lambda: True)
        monkeypatch.setattr("getpass.getpass", fake_getpass)
        code, _, err = run(
            capsys,
            monkeypatch,
            "login",
            "--server",
            "http://cp.example.test:1",
            "--login-name",
            "alice",
        )
        assert code == 2  # 连不上
        assert unreachable == ["http://cp.example.test:1/account/tokens"]  # 问完密码才发
        assert len(asked) == 1 and asked[0].count("明文") == 1 and "密码" in asked[0]
        assert "明文" not in err  # 问完密码之后发请求，不再重复提示
