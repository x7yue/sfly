"""`sfly logout`：让令牌自己撤销，然后删掉本地那一条（ADR 0029「凭据」，#491）。

只删这个控制面下的、由 `sfly login` 存的令牌；`SFLY_API_TOKEN` 不归它管；
撤销失败时本地那一条留着，提示里说清楚。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fake_control_plane import OTHER_TOKEN, TOKEN, FakeServer, login, run

from sfly.cli import credentials


class TestLogout:
    def test_the_token_revokes_itself_then_the_local_entry_is_deleted(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.requests.clear()
        code, out, err = run(capsys, monkeypatch, "logout")
        assert code == 0, err
        assert [(r["method"], r["path"]) for r in server.requests] == [
            ("DELETE", "/account/tokens/00000000-0000-4000-8000-000000000001")
        ]
        assert server.requests[0]["headers"]["authorization"] == f"Bearer {TOKEN}"
        assert credentials.load(server.url) is None
        assert not (home / "credentials.json").exists()
        assert "令牌已吊销" in out
        assert TOKEN not in out + err

    def test_an_already_invalid_token_is_fine_and_an_unreachable_server_keeps_the_file(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.revoke_status = 401
        code, _, err = run(capsys, monkeypatch, "logout")
        assert code == 0, err
        assert credentials.load(server.url) is None

        # 再登录，然后让控制面连不上：不删本机的（令牌还没吊销），--local 才删。
        server.revoke_status = 204
        server.issued = 0
        assert login(capsys, monkeypatch)[0] == 0
        monkeypatch.setenv("SFLY_SERVER", "http://127.0.0.1:1")
        credentials.save(
            "http://127.0.0.1:1",
            credentials.StoredCredential(TOKEN, "id-1", "alice", "n", "t"),
        )
        code, _, err = run(capsys, monkeypatch, "logout")
        assert code == 2
        assert "没有被吊销" in err and "sfly logout --local" in err
        assert credentials.load("http://127.0.0.1:1") is not None
        code, _, err = run(capsys, monkeypatch, "logout", "--local")
        assert code == 0, err
        assert credentials.load("http://127.0.0.1:1") is None

    def test_a_401_deletes_the_local_entry_but_says_the_token_was_not_revoked_by_this_logout(
        self,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        # 令牌已经失效了（账号被停用时令牌照样能吊销它自己，不是这个原因）
        server.revoke_status = 401
        code, out, err = run(capsys, monkeypatch, "logout")
        assert code == 0, err
        assert credentials.load(server.url) is None
        # 如实说：这次登出没有吊销令牌；去哪里核对。
        assert "本机的凭据已删除" in out and "令牌已吊销" not in out
        assert "401" in out and "没有吊销" in out and "令牌」页" in out
        assert "账号被停用" not in out
        assert TOKEN not in out + err
        # --json 里分得清：没有吊销，被控制面拒绝了。
        assert login(capsys, monkeypatch)[0] == 0
        code, out, _ = run(capsys, monkeypatch, "logout", "--json")
        summary = json.loads(out)
        assert (summary["logged_out"], summary["revoked"], summary["rejected"]) == (
            True,
            False,
            True,
        )

    @pytest.mark.parametrize("status", [403, 500])
    def test_a_failed_revoke_that_is_not_a_401_keeps_the_local_entry(
        self,
        status: int,
        server: FakeServer,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        assert login(capsys, monkeypatch)[0] == 0
        server.revoke_status = status
        server.revoke_error_code = "forbidden" if status == 403 else "internal"
        code, _, err = run(capsys, monkeypatch, "logout")
        assert code == 2
        assert "sfly logout --local" in err
        # 说明令牌没有被吊销、本机的凭据保留着（和连不上时一样），不只是给下一步。
        assert "令牌没有被吊销" in err and "本机的凭据保留着" in err
        # 令牌没有被吊销，本机的凭据保留着：不能让本机以为登出了、令牌还有效。
        stored = credentials.load(server.url)
        assert stored and stored.token == TOKEN

    def test_not_logged_in_says_so_and_the_env_token_is_not_ours_to_remove(
        self,
        home: Path,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        code, out, _ = run(capsys, monkeypatch, "logout")
        assert code == 0 and "本机没有登录过" in out
        monkeypatch.setenv("SFLY_API_TOKEN", OTHER_TOKEN)
        code, out, _ = run(capsys, monkeypatch, "logout")
        assert code == 0 and "SFLY_API_TOKEN" in out and "不归 sfly logout 管" in out
