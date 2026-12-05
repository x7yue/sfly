"""探针（#539）：助手服务那套启动参数下 pi 的 RPC 模式实际怎么表现。用假的模型端点，不花模型的钱。

`./aeval.sh rpcprobe`：重置环境、在开发环境里准备工具自检的工作区，
起一个单独的探针容器（`sfly-aeval-<槽位>-rpcprobe`，工作台镜像，每次重建），放进**产品的远程工具扩展**
（从助手镜像里取 `dist/extension.mjs`，#552 起；以前用的是评测集臂 B 的原型扩展），
在里面起假的模型端点，
照 `container/rpcprobe_run.py`（实验在同目录的 `rpcprobe_*.py`）逐题做实验；
这里对着它记下的观察下结论（每题的判定在 `rpcprobe_judge.py`、`rpcprobe_judge_interrupt.py`），
写 `rpcprobe.md` 和 `rpcprobe.json`。
第 1 题的对照是臂 A（原版 pi，工具在本地执行）在开发环境里跑的同一个工具自检剧本。

以后升级 pi（或者改了产品的扩展）时重跑它：协议里「依赖 pi 的几条是 rpcprobe 测过的」靠它。
"""

from __future__ import annotations

import hashlib
import json
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from aeval import docker as d
from aeval import rpcprobe_judge
from aeval.classify import read_events
from aeval.env import ASSISTANT_ENV, Stack
from aeval.models import FAKE, Model, load_models
from aeval.rpcprobe_judge import (
    Q8_VARIANTS,
    UNFINISHED,
    Verdict,
    gone_after,
    judge_q1,
    judge_q2,
    judge_q3,
    judge_q4,
    judge_q5,
    judge_q6,
    judge_q7,
    judge_q8,
    judge_q9,
    judge_q10,
    parse_watch,
    watch_settled,
)
from aeval.rpcprobe_judge_interrupt import (
    judge_q11,
    judge_q12,
    judge_q13,
    judge_q14,
    judge_q15,
    judge_q16,
    judge_q17,
)
from aeval.session import run_session
from aeval.toolcheck import ToolCheck

PROBE_DIR = "/opt/aeval-probe"
ROOT = "/root/rpcprobe"
# 探针容器里 pi 启动的工作目录：和 container/rpcprobe_pi.py 的 `WORKSPACE`、判题里断言的路径是同一个
# （tests/test_rpcprobe.py 对照）。和 toolcheck 的工作区（平台会话的 /work）无关，不跟着它改。
PROBE_WORKSPACE = rpcprobe_judge.PROBE_WORKSPACE
FAKE_PORT = 8101
SCRIPTS = (
    "rpcprobe_run.py",
    "rpcprobe_pi.py",
    "rpcprobe_basic.py",
    "rpcprobe_interrupt.py",
    "fake_model.py",
    "toolcheck.json",
    "rpcprobe-kill.json",
    "rpcprobe-abort.json",
    "rpcprobe-steer.json",
    "rpcprobe-slow-text.json",
    "rpcprobe-midstream.json",
    "rpcprobe-compact.json",
    "rpcprobe-threshold.json",
    "rpcprobe-handled.ts",
)
QUESTIONS = (
    "q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8", "q9", "q10",
    "q11", "q12", "q13", "q14", "q15", "q16", "q17",
)  # fmt: skip
WATCH_LOG = "/tmp/rpcprobe-watch.log"


JUDGES: dict[str, Callable[[dict[str, Any]], Verdict]] = {
    "q1": judge_q1,
    "q2": judge_q2,
    "q3": judge_q3,
    "q4": judge_q4,
    "q5": judge_q5,
    "q6": judge_q6,
    "q7": judge_q7,
    "q8": judge_q8,
    "q9": judge_q9,
    "q10": judge_q10,
    "q11": judge_q11,
    "q12": judge_q12,
    "q13": judge_q13,
    "q14": judge_q14,
    "q15": judge_q15,
    "q16": judge_q16,
    "q17": judge_q17,
}


def judge(question: str, raw: dict[str, Any]) -> Verdict:
    if not raw.get("ok"):
        return Verdict(question, question, UNFINISHED, [str(raw.get("error", "没有输出"))])
    return JUDGES[question](raw)


def short_id(image_id: str) -> str:
    return image_id.removeprefix("sha256:")[:12]


def version_warnings(versions: dict[str, str]) -> list[str]:
    """量的是不是产品里的那一份：探针里跑的 pi 是工作台镜像里的，产品跑的是助手镜像里的，
    两边分别固定。"""
    if "assistant_image" not in versions:
        return []
    probe_pi, product_pi = versions.get("pi", "?"), versions.get("assistant_pi", "?")
    if product_pi == "?":
        return ["没有读到助手镜像里 pi 的版本：不知道探针量的 pi 和产品跑的是不是同一版"]
    if probe_pi != product_pi:
        return [
            f"探针里跑的是工作台镜像里的 pi {probe_pi}，产品跑的是助手镜像里的 pi {product_pi}，"
            "版本不一样：除第 9 题 slim 镜像那一半（用的就是助手镜像里的 pi）以外，"
            f"结论量的是 pi {probe_pi} 的行为，不是产品的；把两边升到同一版之后重跑"
        ]
    return []


def render(verdicts: list[Verdict], versions: dict[str, str]) -> str:
    lines = [
        "# rpcprobe",
        "",
        f"pi {versions.get('pi', '?')}，Node {versions.get('node', '?')}，假的模型端点。",
    ]
    if "assistant_image" in versions:
        lines += [
            "",
            f"产品的远程工具扩展取自助手镜像 {versions['assistant_image']}"
            f"（ID {short_id(versions.get('assistant_image_id', '?'))}，"
            f"构建于 {versions.get('assistant_image_created', '?')}），"
            f"`extension.mjs` 的 sha256 是 {versions.get('extension_sha256', '?')}；"
            f"助手镜像里的 pi 是 {versions.get('assistant_pi', '?')}。",
        ]
    for warning in version_warnings(versions):
        lines += ["", f"**提醒：** {warning}"]
    lines += [
        "",
        "| # | 问题 | 结论 |",
        "|---|---|---|",
    ]
    for v in verdicts:
        lines.append(f"| {v.question[1:]} | {v.title} | {v.verdict} |")
    for v in verdicts:
        lines += ["", f"## {v.question[1:]}. {v.title}：{v.verdict}", ""]
        lines += [f"- {fact}" for fact in v.facts]
    return "\n".join(lines) + "\n"


# ---- 环境 ----


def probe_container(stack: Stack) -> str:
    return stack.name("rpcprobe")


def models_json() -> str:
    spec = {**FAKE, "endpoint": f"http://127.0.0.1:{FAKE_PORT}/v1"}
    return json.dumps(Model("fake", spec).pi_models_json(), ensure_ascii=False)


# 交给产品的远程工具扩展的这一轮的配置（apps/assistant/src/turn-config.ts 的 TurnConfig；
# container/rpcprobe_pi.py 的 turn_config() 读的就是写进探针容器的这一份）：
# 工作台是开发环境里的 Agent。
TURN_CONFIG = {
    "address": "dev:50052",
    "workdir": ToolCheck.workspace,
    "env": dict(ASSISTANT_ENV),
    "defaultTimeoutSeconds": 1200,
    "secrets": [],
}


# 产品的远程工具扩展在助手镜像里的位置，和放进探针容器的位置（container/rpcprobe_pi.py 的
# EXTENSION）。
PRODUCT_EXTENSION = "/app/dist/extension.mjs"
PROBE_EXTENSION = "/opt/aeval-product/extension.mjs"
# 助手镜像里 pi 的包（产品起的 pi 是它，不是工作台镜像里的 `pi`）。
ASSISTANT_PI_PACKAGE = "/app/node_modules/@earendil-works/pi-coding-agent/package.json"


def assistant_image_choice(stack: Stack, explicit: str | None) -> str | None:
    """探针从哪个助手镜像取产品的扩展：明确给的；没给时是这个槽位的助手容器用的（`make_stack` 已经
    照它接着用）。两样都没有时是 None：**不退到默认标签**，默认标签可能是几天前构建的旧镜像，
    量到的是旧扩展，结论照出。"""
    if explicit:
        return explicit
    return stack.assistant_image if stack.assistant else None


def copy_product_extension(stack: Stack, container: str, workdir: Path) -> dict[str, str]:
    """从助手镜像里取产品的远程工具扩展，放进探针容器（不起助手容器：建一个不运行的容器、复制出来、删掉）。
    返回这次量的是哪一份：镜像的名字、ID、构建时间、扩展文件的 sha256、助手镜像里 pi 的版本。"""
    if not d.exists("image", stack.assistant_image):
        raise d.DockerError(
            f"没有助手镜像 {stack.assistant_image}：探针用产品的远程工具扩展，先从源码构建助手镜像"
            "（README.md「平台的助手」），或用 --assistant-image 指定"
        )
    holder = stack.name("rpcprobe-extension")
    d.docker("rm", "-f", holder, check=False)
    d.docker("create", "--name", holder, stack.assistant_image)
    try:
        d.docker("cp", f"{holder}:{PRODUCT_EXTENSION}", str(workdir / "extension.mjs"))
        d.docker(
            "cp", f"{holder}:{ASSISTANT_PI_PACKAGE}", str(workdir / "assistant-pi-package.json")
        )
    finally:
        d.docker("rm", "-f", holder, check=False)
    d.sh(container, f"mkdir -p {Path(PROBE_EXTENSION).parent}")
    d.copy_in(str(workdir / "extension.mjs"), container, PROBE_EXTENSION)
    info = d.docker(
        "image", "inspect", "--format", "{{.Id}}\t{{.Created}}", stack.assistant_image
    ).stdout.strip()
    image_id, _, created = info.partition("\t")
    return {
        "assistant_image": stack.assistant_image,
        "assistant_image_id": image_id,
        "assistant_image_created": created,
        "extension_sha256": hashlib.sha256((workdir / "extension.mjs").read_bytes()).hexdigest(),
        "assistant_pi": str(
            json.loads((workdir / "assistant-pi-package.json").read_text()).get("version", "?")
        ),
    }


def arm_a_toolcheck(stack: Stack, results: Path) -> list[dict[str, Any]]:
    """第 1 题的对照：臂 A（原版 pi，工具在本地执行）在开发环境里跑工具自检的剧本，
    返回它的工具结果事件。"""
    record = run_session(
        stack, ToolCheck(), load_models()["fake"], results, session_id="rpcprobe-arm-a", arm="a"
    )
    events = read_events(results / record["session"] / "events.jsonl")
    return [e for e in events if e.get("type") == "tool_execution_end"]


def probe_dirs_command() -> str:
    """探针容器里要先建好的目录：脚本、产物和 pi 启动的工作目录。"""
    return f"mkdir -p {PROBE_DIR} {ROOT} {PROBE_WORKSPACE}"


def prepare(stack: Stack, evals_dir: Path, results: Path) -> tuple[str, dict[str, str]]:
    """重置环境、准备工作区，重建探针容器，放好脚本、模型文件和产品的远程工具扩展，起假的模型端点。
    返回探针容器的名字和这次用的产品扩展的出处（`copy_product_extension`）。"""
    stack.reset()
    ToolCheck().seed(stack)
    container = probe_container(stack)
    stack._run(
        "rpcprobe",
        stack.workbench_image,
        ["sleep", "infinity"],
        hostname="rpcprobe",
        extra=["--memory", "2g"],
    )
    d.sh(container, probe_dirs_command())
    product = copy_product_extension(stack, container, results)
    for name in SCRIPTS:
        d.copy_in(str(evals_dir / "container" / name), container, f"{PROBE_DIR}/{name}")
    d.docker(
        "exec", "-i", container, "sh", "-c", f"cat > {ROOT}/models.json", input_text=models_json()
    )
    d.docker(
        "exec", "-i", container, "sh", "-c", f"cat > {ROOT}/turn.json",
        # 能力端口只接受控制面签的票据（#504）：reset 之后签。
        input_text=json.dumps({**TURN_CONFIG, "ticket": stack.peer_ticket()}),
    )  # fmt: skip
    d.detach(
        container,
        [
            "sh",
            "-c",
            f"exec python3 {PROBE_DIR}/fake_model.py --port {FAKE_PORT} --tasks /nonexistent "
            f"--dump {ROOT}/dump >> {ROOT}/fake.log 2>&1",
        ],
    )
    d.sh(
        container,
        f"for i in $(seq 50); do curl -fsS -o /dev/null http://127.0.0.1:{FAKE_PORT}/v1/models "
        "&& exit 0; sleep 0.2; done; exit 1",
    )
    return container, product


# 工作台上的采样：每 0.2 秒一行「时间 正在跑的剧本命令|…」。
WATCH_SCRIPT = (
    "while :; do "
    f"echo \"$(date +%s.%N) $(ps -eo args= | grep -E 'sleep 60[12]|sleep 6; echo' "
    f"| grep -v grep | tr '\\n' '|')\" >> {WATCH_LOG}; "
    "sleep 0.2; done"
)


def start_watch(stack: Stack) -> None:
    """在工作台上起采样（第 5、6、8 题看剧本命令什么时候消失）。"""
    stop_watch(stack)
    d.sh(stack.dev, f"rm -f {WATCH_LOG}")
    d.detach(stack.dev, ["sh", "-c", WATCH_SCRIPT])


def stop_watch(stack: Stack) -> None:
    d.sh(stack.dev, "pkill -f '[r]pcprobe-watch.log' || true", check=False)


# 命令被中止、被结束之后，等多久还没从工作台上消失就不等了
# （判定里超过 10 秒是「不成立」，所以多采两秒）。
WATCH_LIMIT_SECONDS = 12.0
WATCH_POLL_SECONDS = 0.2


def watch_targets(question: str, raw: dict[str, Any]) -> list[tuple[dict[str, Any], str, float]]:
    """这一题要看工作台上哪些命令什么时候消失：
    （把观察写进去的字典, 命令里的记号, 从哪一刻起算）。"""
    if question == "q5":
        return [
            (raw[variant], "sleep 601", raw[variant]["killed_at"])
            for variant in ("as_killed", "half_line")
        ]
    if question == "q6":
        return [(raw, "sleep 602", raw["abort_sent_at"])]
    if question == "q8":
        return [
            (raw[variant], "sleep 6; echo", raw[variant]["closed_at"])
            for variant, _ in Q8_VARIANTS
            if variant in raw
        ]
    return []


def read_watch(
    stack: Stack,
    targets: list[tuple[dict[str, Any], str, float]],
    *,
    clock: Callable[[], float] = time.time,
    sleep: Callable[[float], None] = time.sleep,
) -> str:
    """读工作台上的采样记录，等到每条要看的命令都有结论再返回（`watch_settled`）：
    采样每 0.2 秒一次，这题刚做完就读，中止之后至多写进了一两个采样，
    命令消失了没有会看读在哪一刻。采样没有跟上时（采样进程没了），
    等到起算时刻之后 `WATCH_LIMIT_SECONDS` 再多 5 秒就不等了，读到什么判什么
    （判定里「结束之后一个采样都没有」是「没跑完」）。"""
    wanted = [(marker, since) for _, marker, since in targets]
    deadline = max((since for _, since in wanted), default=0.0) + WATCH_LIMIT_SECONDS + 5
    while True:
        log = d.sh(stack.dev, f"cat {WATCH_LOG}").stdout
        if watch_settled(parse_watch(log), wanted, WATCH_LIMIT_SECONDS) or clock() >= deadline:
            return log
        sleep(WATCH_POLL_SECONDS)


def attach_watch(
    targets: list[tuple[dict[str, Any], str, float]], samples: list[tuple[float, str]]
) -> None:
    """把「工作台上的命令多久之后消失」写进这题的观察里。"""
    for holder, marker, since in targets:
        holder["workbench"] = gone_after(samples, marker, since)


# 助手镜像里的 pi：容器里没有 `pi` 命令，助手服务用 node 直接跑它（apps/assistant/src/main.ts）。
ASSISTANT_PI = "node /app/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"


def slim_check(stack: Stack) -> dict[str, Any] | None:
    """第 9 题的后一半：pi 和产品的远程工具扩展在助手镜像（Node 的 slim 镜像，只有助手服务、
    pi 和扩展）上
    能不能跑。镜像里没有 python3，用 shell 喂 RPC 命令；模型是探针容器里的假的模型端点；
    扩展的配置照产品。"""
    if not d.exists("image", stack.assistant_image):
        print(f"q9：没有助手镜像 {stack.assistant_image}，slim 镜像那一半没有测")
        return None
    name = stack.name("rpcprobe-slim")
    stack._run(
        "rpcprobe-slim",
        stack.assistant_image,
        ["sleep", "infinity"],
        extra=["--memory", "1g", "--user", "root", "--entrypoint", ""],
    )
    try:
        models = json.loads(models_json())
        models["providers"]["aeval"]["baseUrl"] = f"http://{probe_container(stack)}:{FAKE_PORT}/v1"
        config = TURN_CONFIG
        d.sh(name, f"mkdir -p /root/agent {ToolCheck.workspace}")
        for path, content in (("/root/agent/models.json", models), ("/root/turn.json", config)):
            d.docker(
                "exec", "-i", name, "sh", "-c", f"cat > {path}", input_text=json.dumps(content)
            )
        commands = (
            '{"id":"1","type":"get_state"}\n'
            '{"id":"2","type":"prompt","message":"AEVAL-SCRIPT:rpcprobe-steer 照剧本做。"}\n'
        )
        script = (
            f"cd {ToolCheck.workspace} && (printf '%s' '{commands}'; sleep 15) | "
            "env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root PI_CODING_AGENT_DIR=/root/agent "
            "PI_TELEMETRY=0 SFLY_ASSISTANT_TURN_CONFIG=/root/turn.json "
            f"{ASSISTANT_PI} --mode rpc --offline --no-extensions -e {PRODUCT_EXTENSION} "
            "--no-session --provider aeval --model fake 2>/root/stderr.log"
        )
        out = d.sh(name, script, check=False, timeout=120).stdout
        records = []
        for line in out.splitlines():
            try:
                records.append(json.loads(line))
            except ValueError:
                continue
        state: dict[str, Any] = next((r for r in records if r.get("id") == "1"), {})
        settled = any(r.get("type") == "agent_settled" for r in records)
        # 工具结果没有报错：命令经扩展落到了开发环境的能力端口上。
        tool_ok = any(
            r.get("type") == "tool_execution_end" and not r.get("isError") for r in records
        )
        size = d.docker(
            "image", "inspect", "--format", "{{.Size}}", stack.assistant_image
        ).stdout.strip()
        ok = bool(state.get("success")) and settled and tool_ok
        return {
            "ok": ok,
            "image": stack.assistant_image,
            "pi": d.sh(name, f"{ASSISTANT_PI} --version", check=False).stdout.strip(),
            "node": d.sh(name, "node --version", check=False).stdout.strip(),
            "image_mib": round(int(size) / 1024 / 1024) if size.isdigit() else None,
            **(
                {}
                if ok
                else {"error": d.sh(name, "tail -c 400 /root/stderr.log", check=False).stdout}
            ),
        }
    finally:
        d.docker("rm", "-f", name, check=False)


def run(
    stack: Stack, results: Path, evals_dir: Path, questions: tuple[str, ...] = QUESTIONS
) -> int:
    results.mkdir(parents=True, exist_ok=True)
    # 第 1 题的对照先跑（它自己重置环境）：臂 A 在开发环境里跑同一个工具自检的剧本。
    arm_a = arm_a_toolcheck(stack, results) if "q1" in questions else []
    container, product = prepare(stack, evals_dir, results)
    versions = {
        "pi": d.sh(container, "pi --version", check=False).stdout.strip(),
        "node": d.sh(container, "node --version", check=False).stdout.strip(),
        **product,
    }
    verdicts = []
    start_watch(stack)
    for question in questions:
        out = f"{ROOT}/{question}.json"
        d.sh(
            container,
            f"cd {PROBE_DIR} && python3 rpcprobe_run.py {question} --out {out}",
            timeout=1800,
        )
        raw = json.loads(d.sh(container, f"cat {out}").stdout)
        if question == "q1":
            raw["arm_a"] = arm_a
        if raw.get("ok"):
            targets = watch_targets(question, raw)
            watch_log = read_watch(stack, targets)
            # 原始采样也进结果目录：「x 秒内消失」能复核。
            (results / "rpcprobe-watch.log").write_text(watch_log)
            attach_watch(targets, parse_watch(watch_log))
            if question == "q9":
                raw["slim"] = slim_check(stack)
        (results / f"rpcprobe-{question}.json").write_text(json.dumps(raw, ensure_ascii=False))
        verdict = judge(question, raw)
        verdicts.append(verdict)
        print(f"{question}：{verdict.verdict}")
    stop_watch(stack)
    d.copy_out(container, f"{ROOT}/.", str(results / "rpcprobe-container"), check=False)
    report = render(verdicts, versions)
    (results / "rpcprobe.md").write_text(report)
    (results / "rpcprobe.json").write_text(
        json.dumps(
            {"versions": versions, "verdicts": [v.as_dict() for v in verdicts]},
            ensure_ascii=False,
            indent=2,
        )
    )
    print(report)
    return 0 if all(v.verdict != UNFINISHED for v in verdicts) else 1
