"""探针的判定，第 11–17 题（#544 打断协议依赖的那几条）（rpcprobe.py 用）。"""

from __future__ import annotations

from typing import Any

from aeval.rpcprobe_judge import FAILS, HOLDS, UNFINISHED, Verdict

# ---- 544-B 先测的七题 ----

STEER_A = "插话一：先别改测试"
STEER_B = "插话二：顺便看一下日志"


def _sent_users(request: list[dict[str, Any]]) -> list[str]:
    return [m["text"] for m in request if m.get("role") == "user"]


def judge_q11(raw: dict[str, Any]) -> Verdict:
    v = Verdict("q11", "模型输出到一半时 abort，之后同一个进程再发一轮", HOLDS)
    v.numbers.update(
        deltas_before_abort=raw["deltas_before_abort"],
        abort_response_seconds=raw["abort_response_seconds"],
        settled_seconds=raw["settled_seconds"],
    )
    aborted = raw.get("aborted_message") or {}
    if raw["deltas_before_abort"] < 1:
        v.worsen(UNFINISHED)
        v.facts.append("abort 之前还没有收到模型的输出：测的不是「输出到一半」")
    if (
        raw["abort_ok"]
        and raw.get("settled_aborted") is True
        and aborted.get("stop_reason") == "aborted"
    ):
        v.facts.append(
            f"收到 {raw['deltas_before_abort']} 段输出之后 abort："
            f"{raw['abort_response_seconds']} 秒回应，"
            f"{raw['settled_seconds']} 秒 agent_settled（aborted），这条助手消息以 aborted 结束，"
            f"留下了 {len(aborted.get('text') or '')} 个字的半截文字"
        )
    else:
        v.worsen(FAILS)
        v.facts.append(
            f"abort 之后：回应 {raw['abort_ok']}，"
            f"agent_settled 的 aborted 是 {raw.get('settled_aborted')}，"
            f"助手消息的结局 {aborted.get('stop_reason')}"
        )
    nxt = raw.get("next_turn") or {}
    request = nxt.get("request") or []
    roles = [m.get("role") for m in request]
    half = [m for m in request if m.get("role") == "assistant" and m.get("text")]
    if nxt.get("prompt_ok") and nxt.get("settled") and nxt.get("stop_reason") == "stop":
        v.facts.append(
            "同一个进程再发一轮（「接着说」）照常做完；发给模型的请求里的角色依次是 "
            f"{roles}，{'带着' if half else '没有'}那条半截的助手消息"
        )
    else:
        v.worsen(FAILS)
        v.facts.append(
            f"再发一轮：接受 {nxt.get('prompt_ok')}（{nxt.get('prompt_error')}），"
            f"做完 {nxt.get('settled')}，"
            f"结局 {nxt.get('stop_reason')}（{nxt.get('error')}）"
        )
    if request and request[-1].get("role") != "user":
        v.worsen(FAILS)
        v.facts.append(f"再发一轮的请求最后一条不是用户消息：{roles}")
    return v


def judge_q12(raw: dict[str, Any]) -> Verdict:
    v = Verdict("q12", "abort 紧跟在 clear_queue 后面写出，没有插话漏出去", HOLDS)
    leaks = []
    for n, r in enumerate(raw["rounds"]):
        steering = (r.get("clear_queue") or {}).get("steering") or []
        texts = [STEER_A] if len(steering) <= 1 else [STEER_A, STEER_B]
        leaked = [
            t
            for t in (STEER_A, STEER_B)
            if t in r["sent_during_turn"]
            or t in _sent_users(r["next_turn_request"])
            or any(m.get("text") == t for m in r["user_messages"])
            or any(m.get("text") == t for m in r["messages_after"])
        ]
        if leaked or steering != texts or not r["clear_before_abort"] or not r["abort_ok"]:
            where = "模型输出到一半，" if r.get("script") == "rpcprobe-midstream" else ""
            leaks.append(
                f"第 {n + 1} 遍（{where}"
                f"{'同一次写' if r['together'] else '接连两次写'}）：clear_queue 取回 {steering}，"
                f"漏出去的 {leaked}，clear_queue 先回应 {r['clear_before_abort']}"
            )
    v.numbers["rounds"] = len(raw["rounds"])
    if leaks:
        v.worsen(FAILS)
        v.facts += leaks
    else:
        v.facts.append(
            f"{len(raw['rounds'])} 遍（一句和两句插话；命令执行中十遍，"
            "clear_queue 和 abort 在同一次写里、接连两次写各一半；"
            "模型输出到一半时两遍）："
            "clear_queue 都取回了全部插话、先于 abort 回应；之后这一轮没有再请求模型带上它们，"
            "会话里没有它们，同一个进程的下一轮的请求里也没有"
        )
    return v


def q13_fate(r: dict[str, Any]) -> str:
    """这句插话最后去了哪里：
    「这一轮里送到」（停下之前成了这一轮的一条用户消息，没有再请求模型）、
    「清掉」（clear_queue 取回了）、
    「留在队列里」（停下之后还在 pi 的队列里，下一轮之前的 clear_queue 取回）、「漏」（别的，
    例如停下之后才成了用户消息、
    这一轮又请求了模型、下一轮带着它却不在会话里）。"""
    caught = STEER_B in ((r.get("clear_queue") or {}).get("steering") or [])
    shown = [m for m in r["turn_user_messages"] if m.get("text") == STEER_B]
    before_settle = [m for m in shown if m["t"] <= r["settled_t"]]
    pre_got = STEER_B in ((r.get("pre_clear_got") or {}).get("steering") or [])
    next_has = STEER_B in _sent_users(r["next_turn_request"])
    asked_in_turn = STEER_B in r["sent_during_turn"]
    if caught and not shown and not next_has:
        return "清掉"
    if before_settle and len(shown) == 1 and not asked_in_turn and not pre_got:
        return "这一轮里送到"
    if not shown and pre_got and not next_has and not asked_in_turn:
        return "留在队列里"
    return "漏"


def judge_q13(raw: dict[str, Any]) -> Verdict:
    v = Verdict("q13", "steer 的回应回来之前 clear_queue 已经写出：这句话去了哪里", HOLDS)
    counts: dict[str, dict[str, int]] = {}
    for n, r in enumerate(raw["rounds"]):
        fate = q13_fate(r)
        label = "同一次写" if r["gap"] is None else f"隔 {round(r['gap'] * 1000)} 毫秒"
        if r.get("script") == "rpcprobe-midstream":
            label = f"模型输出到一半、{label}"
        else:
            label = f"命令执行中、{label}"
        counts.setdefault(label, {}).setdefault(fate, 0)
        counts[label][fate] += 1
        if fate == "漏":
            v.worsen(FAILS)
            v.facts.append(
                f"第 {n + 1} 遍（{label}）漏了：回应的先后 {r['order']}，"
                f"clear_queue 取回 {r['clear_queue']}，"
                f"这一轮的用户消息 {r['turn_user_messages']}（agent_settled 在 {r['settled_t']}），"
                f"下一轮之前取回 {r['pre_clear_got']}，"
                f"下一轮的请求里的用户消息 {_sent_users(r['next_turn_request'])}"
            )
    v.numbers["fates"] = counts
    v.facts.insert(
        0,
        "每种写法各五遍，这句话的去处："
        + "；".join(f"{label} {fates}" for label, fates in counts.items())
        + "。「这一轮里送到」：abort 收尾时 pi 把队列里的插话放进了对话（一条用户消息，"
        "在 agent_settled 之前），"
        "没有再请求模型，下一轮的请求里它是历史的一部分；按「出现用户消息就算送到」记，"
        "和会话里一致",
    )
    return v


def _two_in_one(run: dict[str, Any], first: str, second: str) -> tuple[bool, list[list[str]]]:
    """两句插话是不是在同一次请求里、紧挨着、各是一条用户消息。"""
    together = any(
        [(m.get("role"), m.get("text")) for m in r[-2:]] == [("user", first), ("user", second)]
        for r in run["requests"]
    )
    return together, [_sent_users(r)[1:] for r in run["requests"]]


def judge_q14(raw: dict[str, Any]) -> Verdict:
    v = Verdict("q14", "插话设成一次全送：连着发的几句一次送完", HOLDS)
    all_mode = raw["all"]
    together, users = _two_in_one(all_mode, STEER_A, STEER_B)
    v.numbers["steering_mode"] = all_mode.get("steering_mode")
    if all_mode.get("steering_mode") == "all" and together:
        v.facts.append(
            "set_steering_mode all 之后，命令执行中连着发的两句在命令的结果之后的同一次请求里送到"
        )
    else:
        v.worsen(FAILS)
        v.facts.append(
            f"一次全送：模式 {all_mode.get('steering_mode')}，"
            f"各次请求里第一条之后的用户消息 {users}"
        )
    default = raw["default"]
    d_together, d_users = _two_in_one(default, STEER_A, STEER_B)
    v.facts.append(
        f"对照 pi 的默认模式（{default.get('steering_mode')}）："
        f"两句{'也在同一次请求里' if d_together else '分在两次请求里'}"
        f"（各次请求里第一条之后的用户消息 {d_users}）"
    )
    return v


def judge_q15(raw: dict[str, Any]) -> Verdict:
    v = Verdict("q15", "两句连发是不是各一条用户消息", HOLDS)
    for key, texts in (("different", [STEER_A, STEER_B]), ("same", [STEER_A, STEER_A])):
        run = raw[key]
        shown = [m.get("text") for m in run["user_messages"]]
        together, _ = _two_in_one(run, *texts)
        label = "两句不同" if key == "different" else "两句相同"
        if shown == texts and together:
            v.facts.append(
                f"{label}：事件里各一条用户消息（message_end，role=user），请求里也是两条"
            )
        else:
            v.worsen(FAILS)
            v.facts.append(f"{label}：事件里的用户消息 {shown}，请求里紧挨着两条 {together}")
    return v


def judge_q16(raw: dict[str, Any]) -> Verdict:
    v = Verdict("q16", "steer 的回应里 disposition 的实际表现（handled）", HOLDS)
    handled = (raw["handled"].get("data") or {}).get("disposition")
    queued = (raw["queued"].get("data") or {}).get("disposition")
    idle = raw["idle"]
    v.numbers.update(handled=handled, queued=queued)
    seen = (
        any("AEVAL-HANDLE" in s for u in raw["queue_updates"] for s in (u.get("steering") or []))
        or any("AEVAL-HANDLE" in (m.get("text") or "") for m in raw["user_messages"])
        or any("AEVAL-HANDLE" in t for t in raw["sent"])
    )
    if handled == "handled" and not seen:
        v.facts.append(
            "被扩展的输入处理器吃掉的一句：回应成功、disposition 是 handled；"
            "没有进队列（queue_update 里没有）、"
            "没有用户消息、没有送到模型"
        )
    else:
        v.worsen(FAILS)
        v.facts.append(
            f"被吃掉的一句：disposition {handled}，在队列、用户消息或请求里出现过 {seen}"
        )
    if queued == "queued" and STEER_B in raw["sent"]:
        v.facts.append("普通的一句：disposition 是 queued，之后送到了模型")
    else:
        v.worsen(FAILS)
        v.facts.append(f"普通的一句：disposition {queued}，送到模型 {STEER_B in raw['sent']}")
    v.facts.append(
        f"对照：没有一轮在做时 steer 的回应 {idle.get('success')}、"
        f"{idle.get('data') or idle.get('error')}"
    )
    return v


def judge_q17(raw: dict[str, Any]) -> Verdict:
    v = Verdict("q17", "一轮里除了这一轮的 prompt，role=user 的消息都是插话（含压缩上下文）", HOLDS)
    labels = {
        "plain": "没有压缩",
        "overflow": "中途上下文超长、压缩之后重试",
        "threshold": "收尾时到了阈值压缩",
    }
    for key, label in labels.items():
        run = raw[key]
        users = [
            e["text"] for e in run["timeline"] if e["type"] == "message_end" and e["role"] == "user"
        ]
        compactions = [e for e in run["timeline"] if e["type"] == "compaction_end"]
        others = users[1:]
        if key != "plain" and not any(
            c.get("error") is None and not c.get("aborted") for c in compactions
        ):
            v.worsen(UNFINISHED)
            v.facts.append(f"{label}：没有压缩成（compaction_end {compactions}）")
            continue
        if users and users[0] == run["prompt"] and others == [run["steer"]]:
            v.facts.append(
                f"{label}：这一轮的用户消息依次是这一轮的 prompt 和那句插话，没有别的"
                + (f"（压缩 {[c.get('reason') for c in compactions]}）" if compactions else "")
            )
        else:
            v.worsen(FAILS)
            v.facts.append(f"{label}：用户消息依次是 {users}")
    return v
