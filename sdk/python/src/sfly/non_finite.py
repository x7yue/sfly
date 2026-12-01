"""输出、进度、指标里的 NaN 和无穷：在哪、怎么写进报错（#844 从 sfly.context 拆出）。"""

from __future__ import annotations

import json
import math


def non_finite_places(value: object) -> list[tuple[str, float]]:
    """`value`（嵌套的 dict、list、tuple）里的 NaN 和无穷：（位置, 值），按出现的先后。
    位置写成节点代码里取到它的写法：`ratio`、`stats["items"][2]`。JSON 里没有这些值，
    返回值、`ctx.notify` 的原始消息里有它们时用来告诉节点作者是哪一个（#481）。"""
    found: list[tuple[str, float]] = []
    seen: set[int] = set()
    # 栈里每一项是（位置，值）；孩子倒着压栈，弹出的顺序就是它们在容器里的先后。
    stack: list[tuple[str, object]] = [("", value)]
    while stack:
        where, item = stack.pop()
        if isinstance(item, float):
            if not math.isfinite(item):
                found.append((where, item))
        elif isinstance(item, (dict, list, tuple)):
            if id(item) in seen:
                continue
            seen.add(id(item))
            if isinstance(item, dict):
                children = [
                    (_place(where, key, top=not where), child) for key, child in item.items()
                ]
            else:
                children = [(f"{where}[{i}]", child) for i, child in enumerate(item)]
            stack.extend(reversed(children))
    return found


def _place(parent: str, key: object, *, top: bool) -> str:
    if top and isinstance(key, str) and key.isidentifier():
        return key
    try:
        written = json.dumps(key, ensure_ascii=False)
    except (TypeError, ValueError):
        # bytes、object() 这类 JSON 写不了的键：位置只是附带的信息，写成 repr，不能自己抛异常。
        written = repr(key)
    return f"{parent}[{written}]"


def non_finite_name(number: float) -> str:
    """NaN、无穷在 Python 里的写法，用在错误信息里。"""
    if math.isnan(number):
        return "NaN"
    return "Infinity" if number > 0 else "-Infinity"


def describe_non_finite(places: list[tuple[str, float]]) -> str:
    """`non_finite_places` 的结果写成一句话：`a（NaN）、b[0]（-Infinity）`，
    超过 5 处时只列前 5 处，后面接「等」。"""
    listed = "、".join(f"{place}（{non_finite_name(number)}）" for place, number in places[:5])
    return listed + ("等" if len(places) > 5 else "")


def _is_finite(value: object) -> bool:
    """None 和不是数的值（不在这里管）算有限；大到转不成浮点数的整数（`10**400`）算非有限：
    它写进 JSON 以后 Agent 按双精度数读，读出来是无穷。"""
    try:
        return math.isfinite(value)  # type: ignore[arg-type]
    except OverflowError:
        return False
    except TypeError:
        return True


def _shown(value: object) -> str:
    """警告里引用的值：不长的原样（完整的 secret 值由控制面打码）；很长的（`10**400`、
    写错了类型的长字符串）
    只写类型和长度，不写截断后的内容（截断会把 secret 值切成两半，前半截认不出来）；
    位数超过解释器限制转不成文字的也不抛异常。"""
    try:
        text = repr(value)
    except ValueError:
        return f"<{type(value).__name__}，位数太多>"
    return text if len(text) <= 60 else f"<{type(value).__name__}，{len(text)} 个字符>"
