"""e2e 发题之后的读回确认（#1134）：按 POST 返回的序号找这条用户的话，不只看最新一页。"""

from __future__ import annotations

from pathlib import Path

import pytest
from test_assistant_stack import GOOD, FakeControlPlane, FakeTask, _event, _run


def test_e2e_readback_pages_back_to_the_seq_of_the_message(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """持久事件多于一页、这条话（seq 1）不在最新一页：按 POST 返回的序号往前翻，确认收下并计时。"""
    long = [_event(1, "user_message"), *[_event(n, "assistant_message") for n in range(2, 202)]]
    long.append(_event(202, "turn_end", outcome="completed"))
    control = FakeControlPlane(monkeypatch, (GOOD, None), long)
    control.page_size = 100
    code, record, _ = _run(tmp_path, FakeTask())
    assert record["seconds"] is not None, record["problems"]
    assert not any("没有收下" in p or "不知道" in p for p in record["problems"])
    assert any(call[1].startswith("/sessions/s1?before=") for call in control.calls)


def test_e2e_untimed_when_the_readback_never_reaches_the_message(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """翻页有上限：翻不到是「不知道」，未计时，说明里写不知道、不说没有收下。"""
    rest = [_event(1, "user_message"), *[_event(n, "assistant_message") for n in range(2, 4002)]]
    control = FakeControlPlane(monkeypatch, (GOOD, None), rest)
    control.page_size = 200
    code, record, _ = _run(tmp_path, FakeTask())
    assert record["seconds"] is None
    assert any("不知道" in p for p in record["problems"])
    assert not any("没有收下" in p for p in record["problems"])
    # 最终那句话也只说未计时（不知道是否收下），不说没发出题目。
    out = capsys.readouterr().out
    assert "未计时（不知道是否收下）" in out and "没发出题目" not in out
