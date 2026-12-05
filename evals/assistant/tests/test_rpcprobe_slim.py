"""第 9 题 slim 镜像那一半用的配置（#1115）：和探针容器那一半是同一份，带着能力端口要的票据。"""

from __future__ import annotations

import json
import subprocess
from typing import Any

import pytest
from aeval import docker as docker_module
from aeval import rpcprobe
from aeval.env import Stack


def fake_slim_environment(
    monkeypatch: pytest.MonkeyPatch, ticket: str
) -> list[tuple[tuple[str, ...], str | None]]:
    """`slim_check` 用的 docker：记下每条 docker 命令和喂给它的输入。"""
    calls: list[tuple[tuple[str, ...], str | None]] = []

    def done(args: tuple[str, ...], out: str = "") -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(args, 0, out, "")

    def docker(
        *args: str, input_text: str | None = None, **_kwargs: Any
    ) -> subprocess.CompletedProcess[str]:
        calls.append((args, input_text))
        return done(args)

    def sh(*args: str, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        return done(args)

    monkeypatch.setattr(docker_module, "exists", lambda *_a, **_k: True)
    monkeypatch.setattr(docker_module, "docker", docker)
    monkeypatch.setattr(docker_module, "sh", sh)
    monkeypatch.setattr(Stack, "_run", lambda *_a, **_k: None)
    monkeypatch.setattr(Stack, "peer_ticket", lambda _self, _agent="dev": ticket)
    return calls


def written(calls: list[tuple[tuple[str, ...], str | None]], path: str) -> dict[str, Any]:
    inputs = [text for args, text in calls if args[-1] == f"cat > {path}" and text is not None]
    assert len(inputs) == 1
    config: dict[str, Any] = json.loads(inputs[0])
    return config


def test_the_turn_config_carries_the_ticket_the_capability_port_needs() -> None:
    class Signed(Stack):
        def peer_ticket(self, agent: str = "dev") -> str:
            return f"ticket-for-{agent}"

    config = rpcprobe.turn_config(Signed(slot=9))
    assert config == {**rpcprobe.TURN_CONFIG, "ticket": "ticket-for-dev"}
    assert "ticket" not in rpcprobe.TURN_CONFIG


def test_the_slim_image_gets_the_same_turn_config_as_the_probe_container(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = fake_slim_environment(monkeypatch, "signed-ticket")
    rpcprobe.slim_check(Stack(slot=9))
    config = written(calls, "/root/turn.json")
    assert config["ticket"] == "signed-ticket"
    assert config == rpcprobe.turn_config(Stack(slot=9))


def test_the_ticket_is_signed_when_the_slim_check_runs(monkeypatch: pytest.MonkeyPatch) -> None:
    # reset 之后控制面的钥匙换了：票据不能是模块加载时签好的。
    signed: list[str] = []

    def ticket(_self: Stack, _agent: str = "dev") -> str:
        signed.append("signed")
        return f"ticket-{len(signed)}"

    calls = fake_slim_environment(monkeypatch, "unused")
    monkeypatch.setattr(Stack, "peer_ticket", ticket)
    rpcprobe.slim_check(Stack(slot=9))
    rpcprobe.slim_check(Stack(slot=9))
    tickets = [json.loads(t)["ticket"] for a, t in calls if a[-1] == "cat > /root/turn.json" and t]
    assert tickets == ["ticket-1", "ticket-2"]
