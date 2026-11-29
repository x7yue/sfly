"""`sfly scenario show` 显示正在改场景的会话和最新版本经哪个会话保存，`sfly scenario list --session`
只列某个会话建的场景（#495）。

两个字段比命令行旧的控制面没有：不显示、`--json` 里不出现，不报错。
"""

from __future__ import annotations

import argparse
import io
import json
from typing import Any

import pytest

from sfly.cli.errors import CliError
from sfly.cli.output import Output
from sfly.cli.scenario import _list, _show
from sfly.cli.session import Session

SCENARIO = "11111111-1111-4111-8111-111111111111"
S1 = "0b7e6a52-2d0c-4f7e-9d43-6a1f0c2e9b11"
S2 = "5c1d9e40-8a3b-4c6d-b2f1-7e9a0d4c3b22"
SAVED_AT = "2026-11-28T08:00:00.000Z"

#: 场景列表里的一项：不带 `editing_sessions`。
SUMMARY: dict[str, Any] = {
    "id": SCENARIO,
    "name": "支付回归",
    "description": "",
    "head_version": 2,
    "default_agent": None,
    "created_at": "2026-11-20T00:00:00.000Z",
    "updated_at": SAVED_AT,
    "archived_at": None,
    "session_id": S1,
}
EDITING = [{"id": S1, "title": "修登录接口"}, {"id": S2, "title": "加探针"}]
HEAD: dict[str, Any] = {
    "orchestration_id": SCENARIO,
    "number": 2,
    "author": "alice",
    "author_via": None,
    "created_at": SAVED_AT,
    "document": {
        "name": "支付回归",
        "default_agent": None,
        "nodes": [{"id": "entry", "kind": "entry", "params": []}],
        "edges": [],
    },
}


class FakeClient:
    """只回答 `scenario show`、`scenario list` 发的请求；`view` 是 `GET /orchestrations/:id`，
    `head` 是 `GET /orchestrations/:id/head`。"""

    def __init__(
        self,
        view: dict[str, Any],
        head: dict[str, Any],
        listed: list[dict[str, Any]] | None = None,
    ) -> None:
        self.view = view
        self.head = head
        self.listed = [SUMMARY] if listed is None else listed
        self.requests: list[tuple[str, dict[str, Any]]] = []

    def in_project(self, path: str) -> str:
        return f"/projects/default{path}"

    def get(self, path: str, query: dict[str, Any] | None = None) -> Any:
        self.requests.append((path, query or {}))
        if path == "/projects/default/orchestrations":
            return {"orchestrations": self.listed, "archived_count": 0}
        if path == f"/orchestrations/{SCENARIO}":
            return self.view
        if path == f"/orchestrations/{SCENARIO}/head":
            return self.head
        if path == f"/orchestrations/{SCENARIO}/presets":
            return {"presets": []}
        raise AssertionError(f"没想到的请求 {path}")


def show(
    view: dict[str, Any], head: dict[str, Any], *, ref: str = SCENARIO, json_mode: bool = False
) -> str:
    client = FakeClient(view, head)
    stdout = io.StringIO()
    session = Session(client, Output(json_mode=json_mode, stdout=stdout))  # type: ignore[arg-type]
    _show(session, argparse.Namespace(scenario=ref))
    return stdout.getvalue()


def test_show_lists_the_sessions_editing_it_and_the_session_that_saved_the_head() -> None:
    text = show(
        {**SUMMARY, "editing_sessions": EDITING},
        {**HEAD, "session": EDITING[0]},
    )

    assert text.splitlines()[1:4] == [
        f"最新版本：2，alice 经 会话「修登录接口」（{S1}） 保存于 {SAVED_AT}",
        f"正在改它的会话：「修登录接口」（{S1}）、「加探针」（{S2}）",
        "默认 Agent：未设置",
    ]


def test_show_json_carries_both() -> None:
    data = json.loads(
        show(
            {**SUMMARY, "editing_sessions": EDITING},
            {**HEAD, "session": EDITING[0]},
            json_mode=True,
        )
    )

    assert data["editing_sessions"] == EDITING
    assert data["version"] == {
        "number": 2,
        "author": "alice",
        "created_at": SAVED_AT,
        "session": EDITING[0],
    }


@pytest.mark.parametrize(
    "view",
    [
        pytest.param({**SUMMARY, "editing_sessions": []}, id="没有会话在改"),
        pytest.param(SUMMARY, id="旧控制面没有这个字段"),
    ],
)
def test_without_sessions_nothing_is_shown(view: dict[str, Any]) -> None:
    text = show(view, HEAD)
    data = json.loads(show(view, HEAD, json_mode=True))

    assert text.splitlines()[1:3] == [f"最新版本：2，alice 保存于 {SAVED_AT}", "默认 Agent：未设置"]
    assert "会话" not in text
    assert "editing_sessions" not in data
    assert data["version"] == {"number": 2, "author": "alice", "created_at": SAVED_AT}


def test_show_by_name_reads_the_scenario_view_for_the_editing_sessions() -> None:
    # 按名称找到的是场景列表里的一项，不带 `editing_sessions`。
    text = show({**SUMMARY, "editing_sessions": EDITING[:1]}, HEAD, ref="支付回归")

    assert f"正在改它的会话：「修登录接口」（{S1}）" in text


def list_scenarios(
    session_id: str | None, listed: list[dict[str, Any]] | None = None
) -> tuple[FakeClient, str]:
    client = FakeClient(SUMMARY, HEAD, listed)
    stdout = io.StringIO()
    session = Session(client, Output(json_mode=False, stdout=stdout))  # type: ignore[arg-type]
    _list(session, argparse.Namespace(search=None, agent=None, session=session_id, limit=50))
    return client, stdout.getvalue()


def test_list_session_is_sent_as_session_id() -> None:
    client, text = list_scenarios(S1)

    assert client.requests == [
        ("/projects/default/orchestrations", {"q": None, "agent": None, "session_id": S1})
    ]
    assert SCENARIO in text


def test_list_without_session_does_not_filter_by_session() -> None:
    client, _ = list_scenarios(None)

    assert client.requests[0][1]["session_id"] is None


def test_list_session_filters_again_when_the_control_plane_ignores_the_parameter() -> None:
    # 控制面不认参数、返回了全部（行里已经带 `session_id`）：本地按行里的会话再筛一遍。
    other = "22222222-2222-4222-8222-222222222222"
    by_human = "33333333-3333-4333-8333-333333333333"
    others = [
        {**SUMMARY, "id": other, "name": "别的", "session_id": S2},
        {**SUMMARY, "id": by_human, "name": "人建的", "session_id": None},
    ]
    _, text = list_scenarios(S1, [SUMMARY, *others])

    assert SCENARIO in text
    assert "别的" not in text and "人建的" not in text


def test_list_session_on_a_control_plane_without_the_field_refuses() -> None:
    # #495 之前的控制面：行里没有 `session_id`，分不出是谁建的，报错而不是列出全部。
    old = {k: v for k, v in SUMMARY.items() if k != "session_id"}
    with pytest.raises(CliError) as caught:
        list_scenarios(S1, [old])

    assert caught.value.code == "unsupported"
    assert "--session" in caught.value.message
    assert "升级控制面" in caught.value.message


def test_list_without_session_on_an_old_control_plane_still_works() -> None:
    old = {k: v for k, v in SUMMARY.items() if k != "session_id"}
    _, text = list_scenarios(None, [old])

    assert SCENARIO in text
