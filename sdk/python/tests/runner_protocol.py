"""执行器测试共用的准备：写节点模块、按本地协议跑一次、读事件、被终止、看失败的堆栈。

本地协议（docs/ARCHITECTURE.md §5.4）：Agent 写好 task.json，通过环境变量
SFLY_TASK / SFLY_OUTPUT / SFLY_ARTIFACTS / SFLY_EVENTS / SFLY_CANCEL 启动执行器；
执行器调用节点后把结果写到 SFLY_OUTPUT。

拆成几个测试文件后（#1026）这些准备只留一份，测试见同目录的 test_runner*.py。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import textwrap
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from polling import communicate_or_dump, wait_for

SDK_SRC = Path(__file__).resolve().parents[1] / "src"


@dataclass
class Execution:
    returncode: int
    output: dict[str, Any] | None
    stderr: str


def write_module(code_dir: Path, name: str, source: str) -> None:
    (code_dir / f"{name}.py").write_text(textwrap.dedent(source), encoding="utf-8")


def execute(
    tmp_path: Path,
    code_dir: Path,
    entry: str,
    inputs: dict[str, Any] | None = None,
    env: dict[str, str | None] | None = None,
    task_fields: dict[str, Any] | None = None,
) -> Execution:
    """`env` 里的变量覆盖默认的；值为 None 的变量不设置。"""
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    task = work / "task.json"
    spec = {"task_id": "t-1", "attempt": 1, "entry": entry, "inputs": inputs or {}}
    task.write_text(json.dumps({**spec, **(task_fields or {})}), encoding="utf-8")
    output = work / "output.json"
    merged: dict[str, str | None] = {
        **{k: v for k, v in os.environ.items() if not k.startswith("SFLY_")},
        "PYTHONPATH": os.pathsep.join([str(SDK_SRC), str(code_dir)]),
        "SFLY_TASK": str(task),
        "SFLY_OUTPUT": str(output),
        "SFLY_ARTIFACTS": str(work / "artifacts"),
        "SFLY_EVENTS": str(work / "events.jsonl"),
        "SFLY_CANCEL": str(work / "cancel"),
        **(env or {}),
    }
    result = subprocess.run(
        [sys.executable, "-m", "sfly.runner"],
        cwd=work,
        env={k: v for k, v in merged.items() if v is not None},
        capture_output=True,
        text=True,
        timeout=60,
    )
    parsed = json.loads(output.read_text(encoding="utf-8")) if output.exists() else None
    return Execution(result.returncode, parsed, result.stderr)


#
# 事件文件是 JSONL，每行一个事件：
# - 日志 {"type": "log", "ts": <毫秒时间戳>, "level": "debug|info|warn|error", "message": "..."}
# - 进度 {"type": "progress", "ts": ..., "current": 1, "total": 3, "message": "..."}
#   （total 可以是 null）
# - 指标 {"type": "metric", "ts": ..., "name": "tps", "kind": "gauge|counter", "value": 1.5}


def events_of(tmp_path: Path) -> list[dict[str, Any]]:
    path = tmp_path / "work" / "events.jsonl"
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def terminate(
    tmp_path: Path,
    code_dir: Path,
    entry: str,
    ready: Path,
    *,
    extra_path: Path | None = None,
    task_fields: dict[str, Any] | None = None,
) -> Execution:
    """启动执行器，等节点写出 `ready` 后像 Agent 那样先写取消标记再发 SIGTERM，等它退出。

    `extra_path` 是再多加进导入路径的目录（装第三方库、标准节点包的 site-packages），
    `task_fields` 是写进 task.json 的其他字段（例如 `package`）。"""
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    (work / "task.json").write_text(
        json.dumps({"entry": entry, "inputs": {}, **(task_fields or {})})
    )
    env = {
        **{k: v for k, v in os.environ.items() if not k.startswith("SFLY_")},
        "PYTHONPATH": os.pathsep.join(
            [str(SDK_SRC), str(code_dir), *([str(extra_path)] if extra_path else [])]
        ),
        "SFLY_TASK": str(work / "task.json"),
        "SFLY_OUTPUT": str(work / "output.json"),
        "SFLY_EVENTS": str(work / "events.jsonl"),
        "SFLY_CANCEL": str(work / "cancel"),
    }
    proc = subprocess.Popen(
        [sys.executable, "-X", "faulthandler", "-m", "sfly.runner"],
        cwd=work,
        env=env,
        stderr=subprocess.PIPE,
        text=True,
    )
    wait_for(ready.exists, 30, what="节点启动")
    (work / "cancel").write_text("")
    proc.terminate()
    _, stderr = communicate_or_dump(proc)
    output = work / "output.json"
    parsed = json.loads(output.read_text(encoding="utf-8")) if output.exists() else None
    return Execution(proc.returncode, parsed, stderr)


RAISED_HERE = "# 在这一行抛出"


def raised_line(directory: Path, module: str) -> int:
    lines = (directory / f"{module}.py").read_text(encoding="utf-8").splitlines()
    return next(i for i, line in enumerate(lines, 1) if RAISED_HERE in line)


def failed(
    tmp_path: Path,
    code_dir: Path,
    entry: str,
    env: dict[str, str | None] | None = None,
    **task_fields: Any,
) -> tuple[Execution, dict[str, Any]]:
    """执行一个会失败的节点，返回执行结果和 output.json 里的 error。"""
    run = execute(tmp_path, code_dir, entry, env=env, task_fields=task_fields)
    assert run.returncode == 1, run.stderr
    assert run.output is not None
    assert run.output["status"] == "failed"
    error: dict[str, Any] = run.output["error"]
    return run, error


def frame_files(traceback_text: str) -> list[str]:
    """堆栈里每一帧的文件名（`File "…", line N, in f` 那一行）。"""
    return [
        line.split('"')[1] for line in traceback_text.splitlines() if line.startswith('  File "')
    ]
