"""探针读工作台采样记录的时机（#1116）。

工作台上每 0.2 秒采样一次，宿主机在一题做完之后读。命令被中止、被结束之后，
读到的记录里命令消失了没有，取决于读的那一刻采样写到了哪：读早了会判成「不成立」
（最后一个采样恰好落在中止的同一刻）或「没跑完」（中止之后一个采样都还没有）。
这里用事先排好的采样记录把「读早了」固定下来，不靠运气。
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from aeval import docker as docker_module
from aeval import rpcprobe
from aeval.env import Stack
from aeval.rpcprobe import judge
from aeval.rpcprobe_judge import FAILS, HOLDS, UNFINISHED, parse_watch, watch_settled

FIXTURES = Path(__file__).parent / "fixtures" / "rpcprobe"
ABORT_AT = 100.0


def fixture(question: str) -> dict[str, Any]:
    data: dict[str, Any] = json.loads((FIXTURES / f"{question}.json").read_text())
    return data


def q6_raw() -> dict[str, Any]:
    raw = fixture("q6")
    raw["abort_sent_at"] = ABORT_AT
    raw.pop("workbench", None)
    return raw


def log(*samples: str) -> str:
    return "".join(f"{sample}\n" for sample in samples)


# 中止之前命令在跑；中止的同一刻采到的，命令还在。
RUNNING = ("99.8 sleep 602|", "100.002 sleep 602|")
GONE = "100.2 "


class Clock:
    """假的时钟：`sleep` 把它往前拨，不真的等。"""

    def __init__(self, now: float) -> None:
        self.now = now
        self.slept = 0

    def time(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds
        self.slept += 1


def scripted_reads(monkeypatch: pytest.MonkeyPatch, logs: list[str]) -> list[int]:
    """每读一次工作台上的采样记录，给下一份（采样记录一点点长出来的样子）；最后一份重复给。
    返回读了几次（列表里只有一个数，读一次加一）。"""
    reads = [0]

    def sh(_container: str, script: str, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        assert script.startswith("cat ")
        text = logs[min(reads[0], len(logs) - 1)]
        reads[0] += 1
        return subprocess.CompletedProcess([script], 0, text, "")

    monkeypatch.setattr(docker_module, "sh", sh)
    return reads


def read_and_judge(
    monkeypatch: pytest.MonkeyPatch, logs: list[str], raw: dict[str, Any], clock: Clock
) -> tuple[str, list[int]]:
    reads = scripted_reads(monkeypatch, logs)
    targets = rpcprobe.watch_targets("q6", raw)
    watch = rpcprobe.read_watch(Stack(slot=9), targets, clock=clock.time, sleep=clock.sleep)
    rpcprobe.attach_watch(targets, parse_watch(watch))
    return judge("q6", raw).verdict, reads


def test_a_read_taken_at_the_instant_of_the_abort_judges_the_command_as_staying() -> None:
    # 读早了的样子：修之前一次读完就判。
    raw = q6_raw()
    rpcprobe.attach_watch(rpcprobe.watch_targets("q6", raw), parse_watch(log(*RUNNING)))
    assert judge("q6", raw).verdict == FAILS


def test_a_read_before_any_sample_after_the_abort_judges_the_question_unfinished() -> None:
    raw = q6_raw()
    rpcprobe.attach_watch(
        rpcprobe.watch_targets("q6", raw), parse_watch(log("99.6 sleep 602|", "99.8 sleep 602|"))
    )
    assert judge("q6", raw).verdict == UNFINISHED


def test_q6_waits_for_the_sample_after_the_abort_and_holds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    verdict, reads = read_and_judge(
        monkeypatch,
        [log(*RUNNING), log(*RUNNING), log(*RUNNING, GONE)],
        q6_raw(),
        Clock(ABORT_AT + 0.1),
    )
    assert verdict == HOLDS
    assert reads == [3]


def test_q6_waits_when_the_log_has_not_reached_the_abort_yet(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    verdict, reads = read_and_judge(
        monkeypatch,
        [
            log("99.6 sleep 602|"),
            log("99.6 sleep 602|", "99.8 sleep 602|", "100.1 sleep 602|"),
            log("99.6 sleep 602|", "99.8 sleep 602|", "100.1 sleep 602|", "100.3 "),
        ],
        q6_raw(),
        Clock(ABORT_AT + 0.1),
    )
    assert verdict == HOLDS
    assert reads == [3]


def test_q6_does_not_wait_when_the_command_is_already_gone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = Clock(ABORT_AT + 0.5)
    verdict, reads = read_and_judge(monkeypatch, [log(*RUNNING, GONE)], q6_raw(), clock)
    assert verdict == HOLDS
    assert reads == [1]
    assert clock.slept == 0


def test_a_command_that_stays_is_judged_after_the_limit_not_before(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stays = [f"{ABORT_AT + i * 0.2:.1f} sleep 602|" for i in range(-2, 61)]
    before_limit = log(*stays[: int(rpcprobe.WATCH_LIMIT_SECONDS / 0.2)])
    at_limit = log(*stays)
    assert not watch_settled(parse_watch(before_limit), [("sleep 602", ABORT_AT)], 12.0)
    assert watch_settled(parse_watch(at_limit), [("sleep 602", ABORT_AT)], 12.0)
    verdict, reads = read_and_judge(
        monkeypatch, [before_limit, before_limit, at_limit], q6_raw(), Clock(ABORT_AT + 1)
    )
    assert verdict == FAILS
    assert reads == [3]


def test_a_command_that_was_never_sampled_is_not_waited_for(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 记录已经记到中止之后，命令一次都没采到：再等也不会有，判「没跑完」。
    clock = Clock(ABORT_AT + 0.5)
    verdict, reads = read_and_judge(
        monkeypatch, [log("99.8 ", "100.0 ", "100.2 ")], q6_raw(), clock
    )
    assert verdict == UNFINISHED
    assert reads == [1]
    assert clock.slept == 0


def test_the_wait_ends_when_the_sampling_stopped(monkeypatch: pytest.MonkeyPatch) -> None:
    clock = Clock(ABORT_AT + 0.5)
    verdict, reads = read_and_judge(monkeypatch, [log("99.6 sleep 602|")], q6_raw(), clock)
    assert verdict == UNFINISHED
    assert clock.now >= ABORT_AT + rpcprobe.WATCH_LIMIT_SECONDS + 5
    assert reads[0] == clock.slept + 1


def test_every_target_needs_its_own_conclusion() -> None:
    targets = [("sleep 601", 10.0), ("sleep 601", 20.0)]
    one_gone = parse_watch(log("9.9 sleep 601|", "10.2 ", "19.9 sleep 601|", "20.0 sleep 601|"))
    assert not watch_settled(one_gone, targets, 12.0)
    both_gone = parse_watch(log("9.9 sleep 601|", "10.2 ", "19.9 sleep 601|", "20.2 "))
    assert watch_settled(both_gone, targets, 12.0)
    assert not watch_settled([], targets, 12.0)
    assert watch_settled([], [], 12.0)


def test_the_targets_of_each_question() -> None:
    q5 = fixture("q5")
    q5["as_killed"]["killed_at"], q5["half_line"]["killed_at"] = 1.0, 2.0
    assert [(m, s) for _, m, s in rpcprobe.watch_targets("q5", q5)] == [
        ("sleep 601", 1.0),
        ("sleep 601", 2.0),
    ]
    q8 = fixture("q8")
    assert [(h, m, s) for h, m, s in rpcprobe.watch_targets("q8", q8)] == [
        (q8[variant], "sleep 6; echo", q8[variant]["closed_at"])
        for variant in ("mid_turn", "mid_turn_sigterm", "sigterm_only")
    ]
    assert rpcprobe.watch_targets("q6", {"abort_sent_at": 5.0}) == [
        ({"abort_sent_at": 5.0}, "sleep 602", 5.0)
    ]
    assert rpcprobe.watch_targets("q9", fixture("q9")) == []


def test_attach_watch_writes_into_the_holder_of_each_target() -> None:
    raw = q6_raw()
    rpcprobe.attach_watch(rpcprobe.watch_targets("q6", raw), parse_watch(log(*RUNNING, GONE)))
    assert raw["workbench"]["seen"] is True
    assert raw["workbench"]["gone_seconds"] == pytest.approx(0.2, abs=0.01)
