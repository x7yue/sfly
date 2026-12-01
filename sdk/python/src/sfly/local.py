"""本地执行：不经过控制面和 Agent，在开发机上执行一个节点（本地调试）。只用标准库（ADR 0002）。

`sfly.testing` 和 `sfly debug` 共用这里。和 Agent 一样按本地协议（docs/ARCHITECTURE.md §5.4）
启动执行器子进程 `python -u -m sfly.runner`，只把读取事件、存放产物的一端换成本地实现：

- 事件：和 Agent 一样经工作目录里的命名管道 `events.fifo` 读取（ADR 0015），不写事件文件；

- 参数校验：按节点类型的输入 schema 检查必填和类型（与控制面派发前的检查相同，
  packages/orchestration/src/inputs.ts），不通过时以 `config_error` 失败，不启动执行器；
  输入里有节点没有声明的名字则由执行器在调用节点函数之前拒绝（`sfly.runner`，Agent 上也一样），
  同样是 `config_error`；
- 输出上限、指标声明检查、产物引用：由执行器和 `Context` 负责，与 Agent 上完全相同
  （本地没有产物下载地址，产物引用是本地文件路径）；
- 日志：标准输出 → 来源 stdout、级别 info，标准错误 → 来源 stderr、级别 error，
  事件管道里的日志 → 来源 sdk、级别取 SDK 记录的级别，不认识的行原样记成 sdk info 日志
  （agent/src/logs.rs；读取规则与 Agent 共用用例表 testdata/local-protocol-cases.json）；
  进度和指标保留每一次上报（Agent 上报前按秒合并）；
- 任务信息与后台进程目录：task.json 里任务 ID 是 `local`、attempt 是 1，
  运行 ID 和节点 ID 由调用方给出；
  `SFLY_PROCS` 默认是工作目录下的 `procs/`
  （`sfly debug` 改为项目下的 `.sfly/procs/<运行目录名>/`）；
- 下载产物：本地没有控制面，`SFLY_DOWNLOADS` 指向下载内容表 `downloads.json`
  （产物引用 → 本地文件路径，只有本地执行会设置），`ctx.artifacts.download` 遇到表里的引用时
  直接复制对应的文件；本地保存的产物的引用是本地文件路径，不用登记就能下载；
- Agent 能力：本地没有 Agent，`ctx.agent()` 直接操作本机的文件系统；`SFLY_LOCAL_AGENTS`
  指向映射表 `local-agents.json`（「Agent」类型的输入引用的每台 Agent → 本地目录，没有映射的
  为 null；只有本地执行会设置），`ctx.agent(名称)` 把那台 Agent 上的路径落到映射的目录里，
  不在表里的名称不能访问（见 `sfly.capabilities.local`）；
- 飞书通知：本地没有控制面，`ctx.notify` 不真的发送。和控制面一样只认「飞书机器人」类型的
  输入引用的机器人，按同样的规则组装请求体、校验原始消息（`sfly.feishu`，镜像
  apps/server/src/feishu/messages.ts），记成 `Notification`；其他机器人、不合格的原始消息不记，
  日志里写一行来源 system、级别 warn 的警告（apps/server/src/feishu/task-notifications.ts）；
- 动作和标记：`ctx.action`、`ctx.mark` 写的四种事件（格式见 `sfly.context`）记成
  `Execution.actions`（动作和标记，按 ID 排列）和 `Execution.action_summary`（最新的一份摘要）；
  节点结束时还没结束的动作记为 `unfinished`，结束时间取节点结束的时刻，摘要里「正在做」同时清空
  （和控制面在任务结束时做的一样）；
- 取消：先写取消标记，再向进程组发 SIGTERM，宽限期过后 SIGKILL；强制取消时立即杀掉
  （agent/src/executor.rs、process_tree.rs，docs/SEMANTICS.md §3.4）。
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Mapping
from pathlib import Path
from typing import Any

# 拆出去的公开名字照旧可以从 sfly.local 导入（`X as X` 是明确的转出）。
from sfly.inputs import input_problems as input_problems
from sfly.inputs import referenced_agents as referenced_agents
from sfly.inputs import referenced_feishu_bots as referenced_feishu_bots
from sfly.local_events import _STDERR_TAIL_BYTES, _EventsPipe, _loads_strict, _Pump
from sfly.local_events import ActionCount as ActionCount
from sfly.local_events import ActionRecord as ActionRecord
from sfly.local_events import ActionSummary as ActionSummary
from sfly.local_events import Execution as Execution
from sfly.local_events import LogLine as LogLine
from sfly.local_events import MetricPoint as MetricPoint
from sfly.local_events import NodeError as NodeError
from sfly.local_events import Notification as Notification
from sfly.local_events import Progress as Progress
from sfly.local_events import Status as Status

#: 取消时从 SIGTERM 到强制杀掉的默认宽限期（秒，docs/SEMANTICS.md §3.4）。
DEFAULT_GRACE = 10.0
#: 处理读到的日志与事件、检查取消和进程状态的间隔（秒）。
_TICK = 0.05


class Cancellation:
    """取消请求：`cancel()` 优雅取消（取消标记 + SIGTERM + 宽限期），`cancel(force=True)` 立即杀掉。

    可以在其他线程或信号处理函数里调用。
    """

    def __init__(self) -> None:
        self.requested = False
        self.forced = False

    def cancel(self, force: bool = False) -> None:
        self.requested = True
        if force:
            self.forced = True


def _signal_group(pgid: int, sig: int) -> None:
    try:
        os.killpg(pgid, sig)
    except (ProcessLookupError, PermissionError):
        pass


def _group_alive(pgid: int) -> bool:
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def execute(
    entry: str,
    inputs: Mapping[str, Any],
    work_dir: str | os.PathLike[str],
    *,
    schema: Mapping[str, Any] | None = None,
    pythonpath: Iterable[str | os.PathLike[str]] = (),
    python: str = sys.executable,
    grace: float = DEFAULT_GRACE,
    cancellation: Cancellation | None = None,
    signal_delay: float = 0.0,
    on_log: Callable[[LogLine], None] | None = None,
    on_progress: Callable[[Progress], None] | None = None,
    on_metric: Callable[[MetricPoint], None] | None = None,
    on_notify: Callable[[Notification], None] | None = None,
    on_action: Callable[[ActionRecord], None] | None = None,
    on_tick: Callable[[Execution], None] | None = None,
    run_id: str = "local",
    node_id: str | None = None,
    procs_dir: str | os.PathLike[str] | None = None,
    downloads: Mapping[str, bytes | str | os.PathLike[str]] | None = None,
    agents: Mapping[str, str | os.PathLike[str]] | None = None,
) -> Execution:
    """在 `work_dir`（不存在时创建）里执行节点入口 `模块:函数`，等它结束并返回结果。

    - `schema`：节点类型的输入 schema（`sfly build` 生成的 inputs），给出时先校验参数；
    - `pythonpath`：执行器子进程额外的模块搜索路径（放在 PYTHONPATH 最前面）；
    - `cancellation`：取消请求；`on_tick` 在执行期间定期以部分结果调用，可以在里面请求取消；
    - `signal_delay`：取消时写好取消标记之后过这么久才发 SIGTERM（默认 0，和平台一样；
      见 `_cancel`）；
    - `on_log` / `on_progress` / `on_metric` / `on_notify`：每读到一条就调用（实时显示用）；
      `on_action`：动作开始、标记发生、动作结束时调用，参数是变化后的记录（`kind` 为 `mark` 的是
      标记，只调用一次；`kind` 为 `action` 的，没有 `result` 是开始，有 `result` 是结束）；
      节点结束时还没结束的动作也以 `unfinished` 调用一次；
    - `run_id`、`node_id`（默认取入口的函数名）：写进 task.json，节点里是 `ctx.task`；
    - `procs_dir`：后台进程目录（`ctx.procs_dir`），默认 `work_dir/procs`；
    - `downloads`：产物引用 → 本地内容（bytes / str 是内容，str 按 UTF-8；路径是本地文件）。
      节点用 `ctx.artifacts.download` 下载表里的引用时得到这份内容，不访问网络。
    - `agents`：Agent 名称 → 本地目录：节点用 `ctx.agent(名称)` 访问那台 Agent 时，
      那台 Agent 上的绝对路径落在这个目录里（`/var/log` 是 `<目录>/var/log`）。
    """
    work = Path(work_dir)
    execution = Execution(status="running", work_dir=work)

    def fail(kind: str, message: str) -> Execution:
        execution.status = "failed"
        execution.error = NodeError(kind, message)
        return execution

    if not isinstance(inputs, Mapping):
        return fail("config_error", "任务输入不是 JSON 对象")
    try:
        inputs = json.loads(json.dumps(dict(inputs), ensure_ascii=False, allow_nan=False))
    except (TypeError, ValueError) as error:
        return fail("config_error", f"任务输入不能序列化为 JSON：{error}")
    if schema is not None:
        problems = input_problems(schema, inputs)
        if problems:
            return fail("config_error", "; ".join(problems))

    (work / "artifacts").mkdir(parents=True, exist_ok=True)
    task = work / "task.json"
    task.write_text(
        json.dumps(
            {
                "task_id": "local",
                "attempt": 1,
                "run_id": run_id,
                "node_id": node_id or entry.rpartition(":")[2].rpartition(".")[2],
                "entry": entry,
                "inputs": inputs,
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    output, cancel_marker = work / "output.json", work / "cancel"
    events = _EventsPipe(work / "events.fifo")
    env = {k: v for k, v in os.environ.items() if not k.startswith("SFLY_")}
    paths = [os.fspath(p) for p in pythonpath]
    if os.environ.get("PYTHONPATH"):
        paths.append(os.environ["PYTHONPATH"])
    if paths:
        env["PYTHONPATH"] = os.pathsep.join(paths)
    env.update(
        SFLY_TASK=str(task),
        SFLY_OUTPUT=str(output),
        SFLY_ARTIFACTS=str(work / "artifacts"),
        SFLY_EVENTS=str(work / "events.fifo"),
        SFLY_CANCEL=str(cancel_marker),
        SFLY_PROCS=str(
            Path(procs_dir).absolute() if procs_dir is not None else work.absolute() / "procs"
        ),
    )
    if downloads:
        env["SFLY_DOWNLOADS"] = str(_write_downloads(work, downloads))
    local_agents = work.absolute() / "local-agents.json"
    mapped = {name: str(Path(root).absolute()) for name, root in (agents or {}).items()}
    referenced = referenced_agents(schema, inputs) if schema is not None else []
    local_agents.write_text(
        json.dumps({name: mapped.get(name) for name in referenced}, ensure_ascii=False),
        encoding="utf-8",
    )
    env["SFLY_LOCAL_AGENTS"] = str(local_agents)
    feishu_bots = referenced_feishu_bots(schema, inputs) if schema is not None else None
    pump = _Pump(
        execution, events, on_log, on_progress, on_metric, on_notify, on_action, feishu_bots
    )
    # 执行器自成一个进程组（不在终端的前台进程组里，Ctrl-C 不会直接打到它），取消时整组终止。
    try:
        proc = subprocess.Popen(
            [python, "-u", "-m", "sfly.runner"],
            cwd=work,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
    except BaseException:
        events.close_writer()
        raise
    assert proc.stdout is not None and proc.stderr is not None
    pump.read_pipe(proc.stdout, work / "stdout.log", "stdout", "info")
    pump.read_pipe(proc.stderr, work / "stderr.log", "stderr", "error")
    cancellation = cancellation or Cancellation()

    try:
        while proc.poll() is None and not cancellation.requested:
            pump.poll()
            if on_tick is not None:
                on_tick(execution)
            if not cancellation.requested:
                time.sleep(_TICK)
    except BaseException:
        # 回调抛出异常（或测试被中断）时不留下孤儿进程。
        _signal_group(proc.pid, signal.SIGKILL)
        proc.wait()
        events.close_writer()
        raise

    if cancellation.requested and proc.poll() is None:
        how = _cancel(proc, cancel_marker, cancellation, grace, pump, signal_delay)
        pump.drain()
        execution.status = "cancelled"
        execution.error = NodeError("cancelled", f"任务已取消，{how}")
        return execution

    pump.drain()
    try:
        result = _loads_strict(output.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        result = None
    if isinstance(result, dict) and result.get("status") == "success" and proc.returncode == 0:
        execution.status = "success"
        execution.outputs = result.get("outputs") or {}
    elif isinstance(result, dict) and result.get("status") == "failed":
        failure = result.get("error") or {}
        execution.status = "failed"
        # 执行器在调用节点之前就拒绝了输入（没有声明的名字）时写 kind: config_error，
        # 节点没接住产物超限（ArtifactLimitExceeded）时写 kind: env_error；没有 kind、
        # 或是别的值，都是节点出错（共用用例表 testdata/local-protocol-cases.json）。
        failed_kind = failure.get("kind")
        kind = failed_kind if failed_kind in ("config_error", "env_error") else "node_error"
        location = failure.get("location")
        execution.error = NodeError(
            kind,
            str(failure.get("message", "")),
            failure.get("type"),
            str(failure.get("traceback", "")),
            # 位置不是字符串（或是空串）当作没有，和 Agent 一样。
            location if isinstance(location, str) and location else None,
        )
    else:
        fail(
            "node_error",
            f"执行器异常退出（退出码 {proc.returncode}），没有写出结果\n\n"
            + pump.stderr_tail[-_STDERR_TAIL_BYTES:].decode("utf-8", errors="replace").rstrip(),
        )
    return execution


def _write_downloads(work: Path, downloads: Mapping[str, bytes | str | os.PathLike[str]]) -> Path:
    """写下载内容表 `downloads.json`（产物引用 → 本地文件的绝对路径），返回它的路径。

    直接给出的内容存成 `work/downloads/<序号>`；给出路径的文件不复制。
    """
    table: dict[str, str] = {}
    for index, (ref, content) in enumerate(downloads.items()):
        if isinstance(content, (bytes, str)):
            path = work.absolute() / "downloads" / str(index)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content.encode("utf-8") if isinstance(content, str) else content)
        else:
            path = Path(content).absolute()
        table[ref] = str(path)
    target = work.absolute() / "downloads.json"
    target.write_text(json.dumps(table, ensure_ascii=False), encoding="utf-8")
    return target


def _cancel(
    proc: subprocess.Popen[bytes],
    marker: Path,
    cancellation: Cancellation,
    grace: float,
    pump: _Pump,
    signal_delay: float = 0.0,
) -> str:
    """取消：写取消标记，向进程组发 SIGTERM，等整组退出，最多等 grace 秒，仍未退出的强制杀掉。

    `signal_delay`：写好取消标记之后过这么久才发 SIGTERM（默认 0，和平台一样紧接着发）。只给
    测试用，造出「节点已经看得到取消标记、还没收到信号」的那一段（`sfly.testing.run_node` 的
    同名参数）；这段时间里节点自己结束（看到标记后正常返回、自己抛出 `Cancelled`）也照样记为
    已取消，和 Agent 一样。
    """
    try:
        marker.write_text("", encoding="utf-8")
    except OSError as error:
        print(f"无法写入取消标记 {marker}：{error}", file=sys.stderr)
    pgid = proc.pid
    signal_at = time.monotonic() + signal_delay
    while time.monotonic() < signal_at and not cancellation.forced and proc.poll() is None:
        pump.poll()
        time.sleep(_TICK)
    terminated = not cancellation.forced
    if terminated:
        _signal_group(pgid, signal.SIGTERM)
        deadline = time.monotonic() + grace
        while time.monotonic() < deadline and not cancellation.forced:
            # 先回收组长，否则它的僵尸进程会让进程组一直“活着”。
            if proc.poll() is not None and not _group_alive(pgid):
                break
            pump.poll()
            time.sleep(_TICK)
        terminated = not cancellation.forced
    _signal_group(pgid, signal.SIGKILL)
    proc.wait()
    return "已终止进程树" if terminated else "已强制杀掉进程树"
