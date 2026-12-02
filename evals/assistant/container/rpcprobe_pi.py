"""rpcprobe 容器里那一半（入口 rpcprobe_run.py）的 RPC 客户端：路径常量、助手服务起 pi 的
命令和环境、`RpcPi`（起一个 pi 的 RPC 进程，发命令、收事件）、读假模型端点存下的请求。
路径常量只在这里定义。
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import IO, Any

ROOT = Path("/root/rpcprobe")
AGENT_DIR = ROOT / "agent"
SESSIONS = ROOT / "sessions"
DUMP = ROOT / "dump"
EXTENSION = "/opt/aeval-product/extension.mjs"
# 产品的远程工具扩展读这一轮的配置的地方（apps/assistant/src/launch-env.ts 的 TURN_CONFIG_ENV）。
TURN_CONFIG_ENV = "SFLY_ASSISTANT_TURN_CONFIG"
TURN_CONFIG = ROOT / "turn.json"
WORKSPACE = "/work/tc"
PROVIDER = "aeval"
MODEL = "fake"
TOOLCHECK_PROMPT = "AEVAL-TOOLCHECK：按剧本依次调用工具。"

Record = dict[str, Any]


def split_lines(stream: IO[bytes]) -> Iterator[bytes]:
    """按 LF 切分 JSONL，去掉行尾可选的 CR。"""
    pending = b""
    while True:
        chunk = stream.read1(65536)  # type: ignore[attr-defined]  # Popen 的 stdout 是 BufferedReader
        if not chunk:
            break
        pending += chunk
        *lines, pending = pending.split(b"\n")
        for line in lines:
            yield line[:-1] if line.endswith(b"\r") else line
    if pending:
        yield pending


def turn_config() -> Record:
    """产品的这一轮的配置（apps/assistant/src/turn-config.ts 的 TurnConfig）：宿主机准备探针容器时
    写在 `/root/rpcprobe/turn.json` 里的那份（aeval/rpcprobe.py 的 `TURN_CONFIG`，只在那里写一份，
    昵称也是那里引用评测集的常量）。"""
    config: Record = json.loads(TURN_CONFIG.read_text())
    return config


def base_env() -> dict[str, str]:
    """只给 PATH、HOME、PI_CODING_AGENT_DIR、PI_TELEMETRY 和扩展的配置文件路径
    （助手服务起 pi 时给的那几项，apps/assistant/src/launch.ts）。配置文件由宿主机准备探针容器时写好
    （aeval/rpcprobe.py 的 `prepare`，内容就是 `turn_config()` 读的那份）。"""
    return {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": os.environ.get("HOME", "/root"),
        "PI_CODING_AGENT_DIR": str(AGENT_DIR),
        "PI_TELEMETRY": "0",
        TURN_CONFIG_ENV: str(TURN_CONFIG),
    }


def rpc_command(
    session_id: str, *, drop: tuple[str, ...] = (), add: tuple[str, ...] = ()
) -> list[str]:
    """助手服务的启动命令（#539 「已定的」）。`drop` 去掉某个开关（对照实验用），`add` 追加参数。"""
    parts: list[list[str]] = [
        ["--mode", "rpc"],
        ["--offline"],
        ["--no-extensions"],
        ["-e", EXTENSION],
        ["--tools", "read,bash,edit,write"],
        ["--no-approve"],
        ["--no-skills"],
        ["--skill", f"{WORKSPACE}/.agents/skills"],
        ["--no-context-files"],
        ["--append-system-prompt", str(ROOT / "context.md")],
        ["--no-prompt-templates"],
        ["--session-dir", str(SESSIONS / session_id)],
        ["--session-id", session_id],
        ["--provider", PROVIDER],
        ["--model", MODEL],
    ]
    cmd = ["pi"]
    for part in parts:
        if part[0] not in drop:
            cmd += part
    return cmd + list(add)


class RpcPi:
    """一个 RPC 模式的 pi 进程：发命令、等响应和事件。每条记录带上收到时的单调时钟。"""

    def __init__(
        self,
        cmd: list[str],
        *,
        cwd: str = WORKSPACE,
        stderr: Path | None = None,
        env: dict[str, str] | None = None,
    ) -> None:
        self.cmd = cmd
        self.started = time.monotonic()
        err = (stderr or ROOT / "pi-stderr.log").open("ab")
        self.proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env={**base_env(), **(env or {})},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=err,
        )
        self.records: list[Record] = []
        self.lock = threading.Condition()
        self.next_id = 0
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self) -> None:
        assert self.proc.stdout is not None
        for raw in split_lines(self.proc.stdout):
            try:
                record = json.loads(raw)
            except ValueError:
                record = {"type": "unparsed", "raw": raw.decode("utf-8", "replace")}
            if not isinstance(record, dict):
                continue
            record["_t"] = round(time.monotonic() - self.started, 3)
            with self.lock:
                self.records.append(record)
                self.lock.notify_all()
        with self.lock:
            self.lock.notify_all()

    def now(self) -> float:
        return round(time.monotonic() - self.started, 3)

    def send(self, command: Record) -> str:
        self.next_id += 1
        cid = f"probe-{self.next_id}"
        assert self.proc.stdin is not None
        self.proc.stdin.write(
            (json.dumps({"id": cid, **command}, ensure_ascii=False) + "\n").encode()
        )
        self.proc.stdin.flush()
        return cid

    def wait_for(self, pred: Callable[[Record], bool], timeout: float, start: int = 0) -> Record:
        deadline = time.monotonic() + timeout
        with self.lock:
            while True:
                for record in self.records[start:]:
                    if pred(record):
                        return record
                left = deadline - time.monotonic()
                if left <= 0 or (self.proc.poll() is not None and not self.reader.is_alive()):
                    raise TimeoutError(f"没有等到记录（{timeout} 秒）")
                self.lock.wait(min(left, 0.5))

    def call(self, command: Record, timeout: float = 60) -> Record:
        cid = self.send(command)
        return self.wait_for(lambda r: r.get("type") == "response" and r.get("id") == cid, timeout)

    def prompt_and_settle(self, message: str, timeout: float = 300) -> Record:
        mark = len(self.records)
        response = self.call({"type": "prompt", "message": message})
        if not response.get("success"):
            return response
        self.wait_for(lambda r: r.get("type") == "agent_settled", timeout, start=mark)
        return response

    def close(self, timeout: float = 60) -> float | None:
        """关 stdin 请求有序退出，返回从关 stdin 到进程退出的秒数（超时时结束进程，返回 None）。"""
        assert self.proc.stdin is not None
        begin = time.monotonic()
        self.proc.stdin.close()
        try:
            self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
            return None
        self.reader.join(timeout=5)
        return round(time.monotonic() - begin, 3)

    def events(self) -> list[Record]:
        with self.lock:
            return list(self.records)


def dumped_requests(since: int = 0) -> list[Record]:
    files = sorted(DUMP.glob("*.json"))[since:]
    return [json.loads(f.read_text()) for f in files]


def dump_count() -> int:
    return len(list(DUMP.glob("*.json")))
