"""平台臂的会话驱动（container/platform_driver.py）：对着一个假的控制面跑（照真实控制面的 SSE 格式：
`event:`、持久事件带 `id:`、每隔一会儿一条 `time` 心跳）。每种情况再经宿主机的
`classify_platform` 归类：审查（#715）的探测各是一条用例。"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import platform_driver
import pytest
from aeval.platform import ENVIRONMENT, PLATFORM, UNCLASSIFIED, classify_platform
from fake_control_plane import (
    COOKIE,
    LOGIN_NAME,
    PASSWORD,
    STOPPED,
    TURN_END,
    FakeControlPlane,
)
from platform_driver import ADMIN_PASSWORD_ENV, HEARTBEAT_EVENT, Client, run, sse_events
from polling import wait_for

DRIVER = Path(platform_driver.__file__)
CONTRACT = Path(__file__).resolve().parents[3] / "packages/schema/src/http/contract.ts"


def fragments(secret: str, text: str, size: int = 8) -> list[str]:
    """`secret` 里长度为 `size` 的片段，在 `text` 里出现了的。"""
    return [
        secret[i : i + size] for i in range(len(secret) - size + 1) if secret[i : i + size] in text
    ]


@pytest.fixture(autouse=True)
def quick(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(platform_driver, "READ_TIMEOUT_SECONDS", 0.5)
    monkeypatch.setattr(platform_driver, "STOP_WAIT_SECONDS", 1.5)
    monkeypatch.setattr(platform_driver, "RECONNECT_PAUSE_SECONDS", 0.05)


def drive(
    mode: str,
    tmp_path: Path,
    max_seconds: float = 10,
    client: Callable[[str], Client] | None = None,
    grants: dict[str, Any] | None = None,
    **codes: Any,
) -> dict[str, Any]:
    cp = FakeControlPlane(mode, **codes)
    said: list[dict[str, Any]] = []

    def say(line: dict[str, Any]) -> None:
        said.append(line)
        if line.get("event") == "workdir":
            # 宿主机放好了题目的文件（和勾选）
            (tmp_path / "go").write_text(json.dumps({"ok": True, "grants": grants or {}}))

    try:
        started = time.monotonic()
        record = run(
            client(cp.url) if client else Client(cp.url, LOGIN_NAME, PASSWORD),
            "default",
            "写一个节点",
            max_seconds,
            tmp_path,
            say,
        )
        record["took"] = time.monotonic() - started
    finally:
        cp.close()
    record["calls"] = cp.calls
    record["seen"] = cp.seen
    record["created"] = cp.created
    record["sent"] = cp.sent
    record["granted"] = cp.granted
    record["said"] = said
    # 不论怎么结束：都写了 platform.json、说了 done。
    assert json.loads((tmp_path / "platform.json").read_text())["problems"] == record["problems"]
    assert [s["event"] for s in said if s["event"] != "workdir"] == ["done"]
    return record


def released(out: Path) -> None:
    """宿主机放好了题目的初始文件（驱动单独起成进程的用例里，提前写好 `go`）。"""
    out.mkdir(parents=True, exist_ok=True)
    (out / "go").write_text(json.dumps({"ok": True}))


def kinds(record: dict[str, Any]) -> list[str]:
    """会话相关的请求（登录不算：它另有用例）。"""
    return [
        f"{method} {path.split('?')[0]}"
        for method, path in record["calls"]
        if path != "/auth/login"
    ]


def gets(record: dict[str, Any]) -> int:
    return len(
        [
            p
            for m, p in record["calls"]
            if m == "GET" and p.startswith("/sessions/") and "/events" in p
        ]
    )


def test_the_heartbeat_name_is_the_one_in_the_contract() -> None:
    found = re.search(r'CONTROL_PLANE_TIME_EVENT = "([^"]+)"', CONTRACT.read_text())
    assert found is not None and HEARTBEAT_EVENT == found.group(1)


def test_sse_events_keep_the_event_name_and_skip_comments() -> None:
    lines = iter([": hb\n", "\n", "event: x\n", "id: 3\n", 'data: {"a":\n', "data: 1}\n", "\n"])
    assert list(sse_events(lines)) == [("x", {"a": 1})]
    assert list(sse_events(iter(['data: {"b": 2}']))) == [("message", {"b": 2})]


def test_ok_checks_first_waits_for_turn_end_and_ends_the_session(tmp_path: Path) -> None:
    record = drive("ok", tmp_path)
    assert record["precheck"] == "ok"
    assert record["turn_end"] == TURN_END
    assert record["problems"] == [] and record["stream_breaks"] == []
    assert record["problem_kinds"] == []
    assert record["deadline_passed"] is False and record["stopped"] is False
    assert kinds(record) == [
        "GET /projects/default/sessions",
        "POST /projects/default/sessions",
        "GET /sessions/s1",
        "POST /sessions/s1/messages",
        "GET /sessions/s1",
        "GET /sessions/s1/events",
        "POST /sessions/s1/end",
    ]
    # 题目的那句话在会话建好、读出工作目录之后才发。
    assert record["sent"] == [{"text": "写一个节点"}]
    assert record["workdir"] == "/work/sessions/s1"
    # 心跳不写进记录；不持久的事件照写。
    lines = (tmp_path / "platform-events.jsonl").read_text().splitlines()
    assert [json.loads(line)["type"] for line in lines] == [
        "user_message",
        "turn_started",
        "assistant_delta",
        "assistant_message",
        "turn_end",
    ]
    assert classify_platform(record) is None


def test_the_grants_come_after_the_files_and_only_when_given(tmp_path: Path) -> None:
    """建会话是空请求体（不带题目的那句话，也不带勾选）；题目要改的场景是放文件时建的，勾选（#495）
    在放完文件之后经 `PUT /sessions/<ID>/grants` 给，发题目之前；没有要勾的不发这个请求。"""
    grants = {"scenarios": ["0c9d6b0a-2f4e-4a53-9e6b-7d1f3a5c8e22"]}
    record = drive("ok", tmp_path / "granted", grants=grants)
    # 整份替换：没勾的类给空数组。
    full = {"scenarios": grants["scenarios"], "agents": [], "feishu_bots": []}
    assert record["created"] == [{}] and record["granted"] == [full]
    order = kinds(record)
    assert order.index("PUT /sessions/s1/grants") < order.index("POST /sessions/s1/messages")
    record = drive("ok", tmp_path / "plain")
    assert record["created"] == [{}] and record["granted"] == []


def test_precheck_failure_is_an_environment_fault_and_creates_nothing(tmp_path: Path) -> None:
    record = drive("not-ready", tmp_path)
    assert record["precheck"] == "助手此刻不能用：工作台不在线"
    assert kinds(record) == ["GET /projects/default/sessions"]
    assert classify_platform(record) == (
        ENVIRONMENT,
        "开始前的检查没过：助手此刻不能用：工作台不在线",
    )


@pytest.mark.parametrize(
    ("mode", "problem"),
    [
        ("create-503", "返回 503"),
        ("create-no-id", "建会话的回应里没有会话 ID"),
        ("create-not-json", "的回应不是 JSON"),
    ],
)
def test_a_rejected_or_bad_create_is_a_platform_fault(
    mode: str, problem: str, tmp_path: Path
) -> None:
    record = drive(mode, tmp_path)
    assert record["session"] is None
    assert problem in record["problems"][0]
    assert kinds(record) == ["GET /projects/default/sessions", "POST /projects/default/sessions"]
    assert record["problem_kinds"] == ["control_plane"]
    # 用时从发出题目起量：建会话被拒绝时还没发题目，宿主机用自己量的。
    assert record["seconds"] is None
    fault = classify_platform(record)
    assert fault is not None and fault[0] == PLATFORM and problem in fault[1]


def test_a_broken_stream_reconnects_from_the_last_seq_and_is_not_a_fault(tmp_path: Path) -> None:
    record = drive("break-once", tmp_path)
    assert record["turn_end"] == TURN_END
    assert record["stream_breaks"] == ["事件流结束了"]
    assert record["deadline_passed"] is False and record["problems"] == []
    assert [p for m, p in record["calls"] if m == "GET"][3:] == [
        "/sessions/s1/events?after=0",
        "/sessions/s1/events?after=2",
    ]
    assert classify_platform(record) is None


@pytest.mark.parametrize(
    ("mode", "problem"), [("message-409", "返回 409"), ("message-lost", "没有收下")]
)
def test_no_time_is_kept_unless_the_question_was_taken_in(
    mode: str, problem: str, tmp_path: Path
) -> None:
    """只有题目确实收下了（请求成功、读回看得到这条用户的话）才开始计时：发题请求被拒（409，实际收到
    0 条）、请求回了成功但读回没有这条话，用时都是 None；汇总里也是没计时（不是 0.0 秒）。"""
    from aeval.platform import summarize_platform

    record = drive(mode, tmp_path)
    assert record["seconds"] is None and record["turn_end"] is None
    assert problem in " ".join(record["problems"]) and record["problem_kinds"] != []
    assert summarize_platform(record, [], {}, host_seconds=40.0)["wall_seconds"] is None
    assert ("POST", "/sessions/s1/end") in record["calls"]


def test_the_readback_pages_back_until_it_covers_the_seq_of_the_message(tmp_path: Path) -> None:
    """最新一页没有这条话（seq 1 在前一页，最新是 seq 2…201、还有更早的）：按 POST 返回的序号往前翻
    （`before=`）到覆盖它，确认收下并计时；不能因为最新一页里没有就当成丢题。"""
    record = drive("long-history", tmp_path)
    assert record["problems"] == [] and record["seconds"] is not None
    assert record["turn_end"] == TURN_END
    assert ("GET", "/sessions/s1?before=2") in record["calls"]


def test_a_readback_that_never_reaches_the_message_is_unknown_and_not_timed(tmp_path: Path) -> None:
    """翻页有上限：翻不到（每页都说还有更早的）是「不知道」，按未计时处理，说明里写不知道、不说丢题。"""
    from aeval.classify import INFRA
    from aeval.session import judge
    from aeval.tasks import Check

    record = drive("endless-history", tmp_path)
    assert record["seconds"] is None and record["turn_end"] is None
    assert "不知道" in " ".join(record["problems"]) and "没有收下" not in " ".join(
        record["problems"]
    )
    assert ("GET", "/sessions/s1?before=2") not in record["calls"]  # 不读第 21 页
    assert record["problem_kinds"] == ["unknown_taken"]
    # 最终分类：不是平台的有效失败，是无效样本（原因写不知道是否收下），重跑；不追加失败检查。
    fault = classify_platform(record)
    assert fault is not None and fault[0] == ENVIRONMENT and "不知道是否收下" in fault[1]
    goal = [Check("做成了", True)]
    invalid, failure, checks = judge({"invalid": False, "primary": None}, goal, fault)
    assert invalid is True and failure is not None and failure["primary"] == INFRA
    assert checks == goal and not any("平台这一侧" in c.name for c in checks)


def test_the_question_is_not_sent_when_the_host_could_not_put_the_files_in(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """宿主机放文件失败时写 `failed`：驱动不发题目，记成评测自己的问题，照常结束会话。"""
    cp = FakeControlPlane("ok")
    said: list[dict[str, Any]] = []

    def say(line: dict[str, Any]) -> None:
        said.append(line)
        if line.get("event") == "workdir":
            (tmp_path / "go").write_text(json.dumps({"ok": False}))

    try:
        record = run(Client(cp.url, LOGIN_NAME, PASSWORD), "default", "写", 10, tmp_path, say)
    finally:
        cp.close()
    assert cp.sent == [] and record["turn_end"] is None
    assert record["problem_kinds"] == ["evaluator"] and "初始文件" in record["problems"][0]
    assert ("POST", "/sessions/s1/end") in cp.calls
    assert record["seconds"] is None


def test_only_heartbeats_until_the_deadline_stop_then_the_outcome_is_a_platform_fault(
    tmp_path: Path,
) -> None:
    record = drive("heartbeats", tmp_path, max_seconds=1.0)
    # 只有心跳也停得下来：计时器在时限那一刻关掉连接。
    assert record["took"] < 1.0 + 1.5 + 1.0
    assert record["deadline_passed"] is True and record["stopped"] is True
    assert record["turn_end"] == STOPPED
    assert record["problems"] == ["在时限内没有等到 turn_end"]
    assert record["problem_kinds"] == ["deadline"]
    # 到了时限是计时器关的连接，不算一次断开；停止之后的那次连接等到了结局。
    assert record["stream_breaks"] == []
    assert kinds(record)[-3:] == [
        "POST /sessions/s1/stop",
        "GET /sessions/s1/events",
        "POST /sessions/s1/end",
    ]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == PLATFORM and "评测停下了它" in fault[1]


def test_a_connection_that_sends_nothing_times_out_reconnects_and_stays_within_the_deadline(
    tmp_path: Path,
) -> None:
    record = drive("silent", tmp_path, max_seconds=1.6)
    assert record["took"] < 1.6 + 1.5 + 1.0
    assert record["stream_breaks"][0] == "事件流 0.5 秒没有任何字节"
    assert gets(record) >= 3
    assert record["deadline_passed"] is True


def test_reconnects_pause_between_attempts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(platform_driver, "RECONNECT_PAUSE_SECONDS", 0.25)
    record = drive("empty", tmp_path, max_seconds=1.0)
    # 时限 1 秒、每次隔 0.25 秒：时限内最多 5 次，加上停止之后的 1 次；不停顿会是几百次。
    assert 3 <= gets(record) <= 7, gets(record)
    assert record["stream_breaks"][0] == "事件流结束了"
    assert record["turn_end"] == STOPPED


def test_seconds_run_from_asking_to_the_outcome_without_the_precheck_or_end(
    tmp_path: Path,
) -> None:
    record = drive("ok", tmp_path, slow=0.6)
    assert record["took"] > 1.2
    assert record["seconds"] is not None and record["seconds"] < 0.5
    assert json.loads((tmp_path / "platform.json").read_text())["seconds"] == record["seconds"]


def test_the_seconds_after_a_stop_run_to_the_outcome_after_stop(tmp_path: Path) -> None:
    record = drive("heartbeats", tmp_path, max_seconds=0.6, slow=0.6)
    assert 0.6 <= record["seconds"] < 0.6 + 1.5 + 0.2


def test_a_stopped_outcome_nobody_asked_for_is_a_platform_fault(tmp_path: Path) -> None:
    record = drive("self-stopped", tmp_path)
    assert record["turn_end"] == STOPPED and record["stopped"] is False
    assert record["problems"] == []
    assert classify_platform(record) == (
        PLATFORM,
        "评测没有让它停，平台自己停下了这一轮：停",
    )


def test_an_outcome_outside_the_contract_is_unclassified(tmp_path: Path) -> None:
    record = drive("odd-outcome", tmp_path)
    assert classify_platform(record) == (UNCLASSIFIED, "结局不是契约里的值：'paused'")


class FullDisk:
    """写不进去的事件记录（磁盘满了）。"""

    def __init__(self, inner: Any) -> None:
        self.inner = inner

    def __enter__(self) -> FullDisk:
        return self

    def __exit__(self, *args: Any) -> None:
        self.inner.close()

    def write(self, text: str) -> int:
        raise OSError(28, "No space left on device")

    def flush(self) -> None:
        pass


def test_a_record_that_cannot_be_written_is_the_evaluators_problem_not_a_broken_stream(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real_open = Path.open

    def open_(self: Path, *args: Any, **kwargs: Any) -> Any:
        opened = real_open(self, *args, **kwargs)
        return FullDisk(opened) if self.name == "platform-events.jsonl" else opened

    monkeypatch.setattr(Path, "open", open_)
    record = drive("ok", tmp_path)
    # 不当成事件流断了：不重连，马上收尾。
    assert gets(record) == 1 and record["stream_breaks"] == []
    assert record["deadline_passed"] is False
    assert record["problems"] == ["写不进事件记录：[Errno 28] No space left on device"]
    assert record["problem_kinds"] == ["evaluator"]
    assert kinds(record)[-1] == "POST /sessions/s1/end"
    assert classify_platform(record) == (
        ENVIRONMENT,
        "评测自己的问题：写不进事件记录：[Errno 28] No space left on device",
    )


@pytest.mark.parametrize("code", [404, 409, 500])
def test_a_failed_stop_is_recorded_and_the_session_is_still_ended(
    code: int, tmp_path: Path
) -> None:
    record = drive("heartbeats", tmp_path, max_seconds=0.6, stop_code=code)
    assert any(f"stop 返回 {code}" in p for p in record["problems"])
    assert kinds(record)[-1] == "POST /sessions/s1/end"
    fault = classify_platform(record)
    assert fault is not None and fault[0] == PLATFORM


def test_a_failed_end_is_a_platform_fault_even_after_a_good_outcome(tmp_path: Path) -> None:
    record = drive("ok", tmp_path, end_code=500)
    assert record["turn_end"] == TURN_END
    assert record["problem_kinds"] == ["control_plane"]
    assert record["problems"][0].startswith("结束会话：POST /sessions/s1/end 返回 500")
    fault = classify_platform(record)
    assert fault is not None and fault[0] == PLATFORM and "end 返回 500" in fault[1]


def test_a_queued_turn_says_so_and_no_outcome_after_stop_is_a_platform_fault(
    tmp_path: Path,
) -> None:
    record = drive("queued", tmp_path, max_seconds=0.6)
    assert record["queued"] is True and record["turn_end"] is None
    assert record["problems"] == [
        "在时限内没有等到 turn_end（这一轮在排队）",
        "停止之后没有等到结局",
    ]
    assert record["problem_kinds"] == ["deadline", "no_outcome_after_stop"]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == PLATFORM and "排队" in fault[1]


def test_only_a_persistent_turn_end_ends_the_wait(tmp_path: Path) -> None:
    record = drive("ephemeral-end", tmp_path)
    assert record["turn_end"] == TURN_END and record["problems"] == []


def test_an_unexpected_error_is_the_evaluators_problem_and_still_ends_the_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def boom(*args: Any) -> Any:
        raise RuntimeError("意外")

    monkeypatch.setattr(Client, "follow", boom)
    record = drive("ok", tmp_path)
    assert record["problems"] == ["会话驱动出错：RuntimeError: 意外"]
    assert record["problem_kinds"] == ["evaluator"]
    assert kinds(record)[-1] == "POST /sessions/s1/end"
    # 会话已经建了、没有等到结局，也不记成平台的问题。
    assert classify_platform(record) == (
        ENVIRONMENT,
        "评测自己的问题：会话驱动出错：RuntimeError: 意外",
    )


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGINT])
def test_a_signal_ends_the_session_writes_the_record_and_is_an_environment_fault(
    sig: signal.Signals, tmp_path: Path
) -> None:
    cp = FakeControlPlane("heartbeats")
    (tmp_path / "prompt.md").write_text("写一个节点")
    released(tmp_path / "run")
    proc = subprocess.Popen(
        [sys.executable, str(DRIVER), "--cp", cp.url]
        + ["--login-name", LOGIN_NAME]
        + ["--prompt-file", str(tmp_path / "prompt.md"), "--max-seconds", "60"]
        + ["--out", str(tmp_path / "run")],
        stdout=subprocess.PIPE,
        text=True,
        # 密码只经环境变量，不在命令行参数里。
        env={**os.environ, ADMIN_PASSWORD_ENV: PASSWORD},
    )
    try:
        wait_for(
            lambda: any(p.startswith("/sessions/s1/events") for _, p in cp.calls),
            what="驱动连上事件流",
        )
        proc.send_signal(sig)
        output, _ = proc.communicate(timeout=20)
    finally:
        cp.close()
    record = json.loads((tmp_path / "run" / "platform.json").read_text())
    assert ("POST", "/sessions/s1/end") in cp.calls
    assert json.loads(output.strip().splitlines()[-1])["event"] == "done"
    assert record["problems"] == ["会话驱动被结束了（SIGTERM、SIGINT）"]
    assert record["problem_kinds"] == ["signal"]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == ENVIRONMENT


def test_a_deadline_that_passes_while_connecting_still_cuts_the_connection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import http.client

    real_request = http.client.HTTPConnection.request

    def slow_request(self: Any, *args: Any, **kwargs: Any) -> None:
        time.sleep(0.5)  # noqa: TID251 让时限在发请求的时候就到了
        real_request(self, *args, **kwargs)

    monkeypatch.setattr(http.client.HTTPConnection, "request", slow_request)
    cp = FakeControlPlane("heartbeats")  # 心跳每 0.1 秒一条：读一直有字节，读的超时到不了
    try:
        started = time.monotonic()
        with (tmp_path / "events.jsonl").open("w") as sink:
            client = Client(cp.url, LOGIN_NAME, PASSWORD)
            client.login()
            why = client.stream_once("s1", 0, time.monotonic() + 0.3, sink, [])
        took = time.monotonic() - started
    finally:
        cp.close()
    assert why is not None and took < 1.5, (why, took)


def test_every_request_after_the_login_carries_the_cookie_and_the_same_origin_header(
    tmp_path: Path,
) -> None:
    record = drive("ok", tmp_path)
    assert record["problems"] == [] and classify_platform(record) is None
    # 登录先于一切，用对的登录名和密码、带 sec-fetch-site: same-origin；
    # 之后的每个请求（检查、建会话、事件流、结束）都带 Cookie。
    assert record["calls"][0] == ("POST", "/auth/login")
    assert record["seen"][0] == ("POST", "/auth/login", None, "same-origin")
    after = record["seen"][1:]
    assert [m for m, *_ in after] == ["GET", "POST", "GET", "POST", "GET", "GET", "POST"]
    assert all(cookie == COOKIE and same == "same-origin" for _, _, cookie, same in after)


def test_a_create_without_the_login_cookie_is_refused_like_on_dev() -> None:
    from platform_driver import ControlPlaneError

    # 假控制面和 dev 上的一样：没有 Cookie 的建会话回 401
    # （驱动没登录时就会这样，被记成控制面回错）。
    cp = FakeControlPlane("ok")
    try:
        with pytest.raises(ControlPlaneError, match="返回 401"):
            Client(cp.url).request("POST", "/projects/default/sessions", {})
        # 登录之后同一个请求成功。
        client = Client(cp.url, LOGIN_NAME, PASSWORD)
        client.login()
        assert client.request("POST", "/projects/default/sessions", {})["id"] == "s1"
    finally:
        cp.close()


def test_a_refused_login_is_an_environment_fault_and_nothing_else_is_sent(tmp_path: Path) -> None:
    record = drive("login-401", tmp_path)
    assert record["session"] is None and record["seconds"] is None
    assert record["precheck"].startswith("管理员登录失败：管理员登录返回 401")
    assert record["problem_kinds"] == ["login"]
    assert [c for c in record["calls"]] == [("POST", "/auth/login")]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == ENVIRONMENT and "管理员登录失败" in fault[1]


def test_a_wrong_password_is_an_environment_fault_and_the_password_is_not_recorded(
    tmp_path: Path,
) -> None:
    record = drive("ok", tmp_path, client=lambda url: Client(url, LOGIN_NAME, PASSWORD + "-wrong"))
    assert record["problem_kinds"] == ["login"]
    assert "-wrong" not in json.dumps(record["problems"]) + record["precheck"]
    assert "******" in record["precheck"]
    assert classify_platform(record)[0] == ENVIRONMENT  # type: ignore[index]


def test_login_that_gives_no_cookie_is_an_environment_fault(tmp_path: Path) -> None:
    record = drive("login-no-cookie", tmp_path)
    assert record["problem_kinds"] == ["login"]
    assert "没有拿到登录 Cookie" in record["precheck"]
    assert classify_platform(record)[0] == ENVIRONMENT  # type: ignore[index]


def test_login_that_cannot_reach_the_control_plane_is_an_environment_fault(
    tmp_path: Path,
) -> None:
    said: list[dict[str, Any]] = []
    record = run(
        Client("http://127.0.0.1:1", LOGIN_NAME, PASSWORD),
        "default",
        "写一个节点",
        5,
        tmp_path,
        said.append,
    )
    assert record["problem_kinds"] == ["login"] and record["session"] is None
    assert "连不上控制面" in record["precheck"]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == ENVIRONMENT


def test_no_admin_password_is_an_environment_fault_and_says_which_variable(tmp_path: Path) -> None:
    record = drive("ok", tmp_path, client=lambda url: Client(url, LOGIN_NAME, None))
    assert record["problem_kinds"] == ["login"]
    assert ADMIN_PASSWORD_ENV in record["precheck"]
    assert record["calls"] == []


@pytest.mark.parametrize(
    "mode", ["model-unavailable", "events-not-connected", "assistant-not-configured"]
)
def test_a_create_rejected_because_the_environment_is_not_ready_is_an_environment_fault(
    mode: str, tmp_path: Path
) -> None:
    record = drive(mode, tmp_path)
    assert record["session"] is None and record["turn_end"] is None
    assert record["problem_kinds"] == ["not_ready"]
    assert "返回 503" in record["problems"][0]
    # 不发 stop、end（没有建成会话）。
    assert kinds(record) == ["GET /projects/default/sessions", "POST /projects/default/sessions"]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == ENVIRONMENT
    assert "建会话时环境没有准备好" in fault[1]


def test_a_create_rejected_for_another_reason_stays_a_platform_fault(tmp_path: Path) -> None:
    # 助手服务起不了这一轮的进程：同样是 503 `assistant_unavailable`，但不是环境没准备好。
    record = drive("assistant-start-failed", tmp_path)
    assert record["problem_kinds"] == ["control_plane"]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == PLATFORM


def test_only_a_503_can_be_an_environment_not_ready_rejection(tmp_path: Path) -> None:
    record = drive("create-500-model-unavailable", tmp_path)
    assert record["problem_kinds"] == ["control_plane"]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == PLATFORM


@pytest.mark.parametrize(
    "mode",
    [
        "login-401",
        "precheck-echo",
        "model-unavailable",
        "events-not-connected",
        "assistant-start-failed",
    ],
)
def test_neither_the_password_nor_the_cookie_reaches_a_file_or_stdout(
    mode: str, tmp_path: Path
) -> None:
    # 假控制面在错误回应里回显密码和 Cookie：驱动写进记录、标准输出之前把它们换成 ******。
    record = drive(mode, tmp_path)
    written = "".join(p.read_text() for p in tmp_path.rglob("*") if p.is_file())
    stdout = json.dumps(record["said"], ensure_ascii=False)
    for text in (written, stdout, json.dumps(record["problems"], ensure_ascii=False)):
        assert PASSWORD not in text
        assert COOKIE not in text and COOKIE.removeprefix("sfly_login=") not in text
    if mode != "login-401":
        assert "******" in written


def test_the_driver_process_takes_the_password_from_the_environment_only(tmp_path: Path) -> None:
    cp = FakeControlPlane("ok")
    (tmp_path / "prompt.md").write_text("写一个节点")
    released(tmp_path / "run")
    released(tmp_path / "run2")
    argv = [sys.executable, str(DRIVER), "--cp", cp.url]
    argv += ["--login-name", LOGIN_NAME, "--prompt-file", str(tmp_path / "prompt.md")]
    argv += ["--max-seconds", "30", "--out", str(tmp_path / "run")]
    try:
        # 密码不在参数里，也不是参数的一部分：环境里有它，这次会话成功；
        done = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=60,
            env={**os.environ, ADMIN_PASSWORD_ENV: PASSWORD},
        )
        assert PASSWORD not in " ".join(argv)
        assert done.returncode == 0, done.stdout + done.stderr
        record = json.loads((tmp_path / "run" / "platform.json").read_text())
        assert record["problems"] == [] and record["turn_end"] is not None
        assert PASSWORD not in done.stdout and PASSWORD not in done.stderr
        # 没有这个环境变量：登录失败，记成环境故障，退出码不是 0，照样写记录、说 done。
        env = {k: v for k, v in os.environ.items() if k != ADMIN_PASSWORD_ENV}
        missing = subprocess.run(
            [*argv[:-1], str(tmp_path / "run2")],
            capture_output=True,
            text=True,
            timeout=60,
            env=env,
        )
    finally:
        cp.close()
    assert missing.returncode == 1
    lost = json.loads((tmp_path / "run2" / "platform.json").read_text())
    assert lost["problem_kinds"] == ["login"] and ADMIN_PASSWORD_ENV in lost["precheck"]
    assert json.loads(missing.stdout.strip().splitlines()[-1])["event"] == "done"


STRADDLES = [
    # （模式, 凭据, 驱动里这一处截到几个字符）
    ("login-straddle", PASSWORD, 500),
    ("precheck-straddle", PASSWORD, 500),
    ("readiness-straddle", PASSWORD, 200),
    ("readiness-missing-straddle", PASSWORD, 200),
    ("create-503-straddle", COOKIE.removeprefix("sfly_login="), 500),
    ("create-503-not-ready-straddle", COOKIE.removeprefix("sfly_login="), 500),
    ("create-not-json-straddle", PASSWORD, 200),
    ("create-no-id-straddle", PASSWORD, 200),
]


@pytest.mark.parametrize(("mode", "secret", "limit"), STRADDLES)
def test_a_credential_across_the_cut_is_masked_first_and_cut_after(
    mode: str, secret: str, limit: int, tmp_path: Path
) -> None:
    # 回显的凭据跨过驱动截断的那一个字符：先截断后打码时，凭据的前半截认不出来、
    # 原样进 platform.json 和标准输出
    # （审查 #715 第三轮：登录 401 留下 32 位密码的前 31 位）。先打码后截断时，整段凭据换成 ******，
    # 记录里没有它的任何一段（8 个字符的片段也没有）。
    record = drive(mode, tmp_path)
    written = "".join(p.read_text() for p in tmp_path.rglob("*") if p.is_file())
    stdout = json.dumps(record["said"], ensure_ascii=False)
    for text in (written, stdout):
        assert fragments(secret, text) == [], (mode, fragments(secret, text)[:3])
        assert fragments(PASSWORD, text) == [] and fragments(COOKIE, text) == []
    assert "******" in written
    # 问题照样记下来了（不是被吞掉）。
    assert record["problems"] or record["precheck"] != "ok", mode


def test_the_not_ready_verdict_reads_the_whole_body_not_the_cut_one(tmp_path: Path) -> None:
    record = drive("create-503-not-ready-straddle", tmp_path)
    assert record["problem_kinds"] == ["not_ready"]
    fault = classify_platform(record)
    assert fault is not None and fault[0] == ENVIRONMENT


def test_scrub_masks_every_way_the_credentials_are_written() -> None:
    client = Client("http://127.0.0.1:1", LOGIN_NAME, PASSWORD)
    client._cookie = COOKIE
    value = COOKIE.removeprefix("sfly_login=")
    for text in (
        f"密码 {PASSWORD} 结束",
        f"Cookie {COOKIE} 结束",
        # 只有值、没有前缀（`Set-Cookie` 之外的地方回显的写法）：
        # 去掉 `sfly_login=` 前缀的那一次替换。
        f"值 {value} 结束",
        json.dumps({"echo": PASSWORD}),
        json.dumps({"echo": value}),
    ):
        scrubbed = client.scrub(text)
        assert fragments(PASSWORD, scrubbed) == [] and fragments(value, scrubbed) == [], text
        assert "******" in scrubbed
    # 不认的写法不动：没有凭据的文字原样返回；`sfly_login=` 这几个字本身不是秘密。
    assert client.scrub("没有凭据 sfly_login= 的文字") == "没有凭据 sfly_login= 的文字"
    # 只认完整的出现：前半截不换（按它们能一位一位试出值），所以要截断的文字先打码后截断。
    assert client.scrub(PASSWORD[:20]) == PASSWORD[:20]
    assert client.clip(f"{'A' * 490}{PASSWORD}", 500) == "A" * 490 + "******"


def test_scrub_masks_the_json_escaped_writing_of_a_credential() -> None:
    # 回应体是 JSON：值里有引号、反斜杠时，回显出来的是转义之后的写法，和原文不一样。
    password = 'pa"ss\\word-0123456789'
    client = Client("http://127.0.0.1:1", LOGIN_NAME, password)
    escaped = json.dumps({"echo": password})
    assert password not in escaped
    scrubbed = client.scrub(escaped)
    assert fragments(password, scrubbed, 6) == []
    assert "******" in scrubbed


def test_stream_break_reasons_are_scrubbed_before_they_are_recorded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 事件流断开的原因里有异常的文字（可能带着凭据）：记进 stream_breaks 和标准输出之前先打码。
    real = Client.stream_once
    calls: list[int] = []

    def breaking(self: Client, *args: Any) -> str | None:
        calls.append(1)
        if len(calls) <= 2:
            return f"事件流断了：回显 {PASSWORD} 和 {COOKIE}"
        return real(self, *args)

    monkeypatch.setattr(Client, "stream_once", breaking)
    record = drive("ok", tmp_path)
    assert record["stream_breaks"] and all("******" in b for b in record["stream_breaks"])
    written = "".join(p.read_text() for p in tmp_path.rglob("*") if p.is_file())
    stdout = json.dumps(record["said"], ensure_ascii=False)
    for text in (written, stdout, json.dumps(record["stream_breaks"], ensure_ascii=False)):
        assert fragments(PASSWORD, text) == [] and fragments(COOKIE, text) == []


def test_stream_break_reasons_after_a_stop_are_scrubbed_too(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = Client.follow

    def following(self: Client, session_id: str, deadline: float, sink: Any, received: Any) -> Any:
        got, breaks = real(self, session_id, deadline, sink, received)
        return got, [*breaks, f"停止之后断了 {PASSWORD}"]

    monkeypatch.setattr(Client, "follow", following)
    record = drive("heartbeats", tmp_path, max_seconds=0.6)
    assert any(b.startswith("停止之后：") and "******" in b for b in record["stream_breaks"])
    written = "".join(p.read_text() for p in tmp_path.rglob("*") if p.is_file())
    assert fragments(PASSWORD, written) == []


def test_snapshot_on_every_connect_and_the_commit_event_before_turn_end(tmp_path: Path) -> None:
    # 真实控制面（#761、#546）：每次连上先发一条不带序号的 snapshot；一轮结束时平台提交工作区，
    # platform（commit）在 turn_end 之前。驱动原样记下，不把它们当结局，断开之后按最后一个序号
    # （seq 3）之后重连、补回 platform 和 turn_end。
    record = drive("snapshot-commit", tmp_path)
    lines = [json.loads(x) for x in (tmp_path / "platform-events.jsonl").read_text().splitlines()]
    assert [x["type"] for x in lines] == [
        "snapshot",
        "user_message",
        "turn_started",
        "assistant_message",
        "snapshot",
        "platform",
        "turn_end",
    ]
    assert "seq" not in lines[0] and "seq" not in lines[4]
    assert lines[5]["kind"] == "commit" and lines[6]["seq"] == 5
    assert [p for m, p in record["calls"] if m == "GET"][-2:] == [
        "/sessions/s1/events?after=0",
        "/sessions/s1/events?after=3",
    ]
    assert record["turn_end"]["seq"] == 5 and record["problems"] == []
    assert record["stream_breaks"] == ["事件流结束了"]
    assert classify_platform(record) is None


def test_the_text_that_marks_events_not_connected_is_in_the_control_planes_message() -> None:
    # 驱动认「事件流还没连上」的子串（`EVENTS_NOT_CONNECTED_TEXT`）：从控制面的原文里读，
    # 不在这里抄一份——
    # 控制面改了措辞，这条就红，不会悄悄把这种 503 变回平台故障。
    from platform_driver import EVENTS_NOT_CONNECTED_TEXT

    source = (
        Path(__file__).resolve().parents[3] / "apps/server/src/sessions/assistant-readiness.ts"
    ).read_text()
    found = re.search(r'EVENTS_NOT_CONNECTED_MESSAGE =\s*"([^"]+)"', source)
    assert found is not None, "assistant-readiness.ts 里找不到 EVENTS_NOT_CONNECTED_MESSAGE"
    assert EVENTS_NOT_CONNECTED_TEXT in found.group(1)
