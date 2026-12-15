"""本地执行的参数校验（#844 从 sfly.local 拆出）。"""

from __future__ import annotations

import json
import math
from collections.abc import Mapping
from typing import Any

# ---- 参数校验（与 packages/orchestration/src/inputs.ts 一致）----


def _show(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _describe(schema: Mapping[str, Any]) -> str:
    if isinstance(schema.get("enum"), list):
        return f"{' | '.join(_show(e) for e in schema['enum'])} 之一"
    if isinstance(schema.get("anyOf"), list):
        return " | ".join(_describe(s) for s in schema["anyOf"])
    if isinstance(schema.get("type"), str):
        return str(schema["type"])
    if isinstance(schema.get("type"), list):
        return " | ".join(schema["type"])
    return "任意值"


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _as_float(value: Any) -> float | None:
    """值的浮点写法；超出浮点范围的整数（JSON 读出来是整数，JS 那边是无穷大）没有。"""
    try:
        return float(value)
    except OverflowError:
        return None


def _same_value(a: Any, b: Any) -> bool:
    """enum 的备选值和输入是不是同一个：数字按值比（1 与 1.0 相同），其余按 JSON 文字比。"""
    if _is_number(a) and _is_number(b):
        return bool(a == b)
    return _show(a) == _show(b)


def _matches_type(kind: Any, value: Any) -> bool:
    if kind == "string":
        return isinstance(value, str)
    if kind == "integer":
        number = _as_float(value) if _is_number(value) else None
        return number is not None and number.is_integer()
    if kind == "number":
        number = _as_float(value) if _is_number(value) else None
        return number is not None and math.isfinite(number)
    if kind == "boolean":
        return isinstance(value, bool)
    if kind == "null":
        return value is None
    if kind == "array":
        return isinstance(value, list)
    if kind == "object":
        return isinstance(value, dict)
    return True


def _matches(schema: Mapping[str, Any], value: Any) -> bool:
    enum = schema.get("enum")
    if isinstance(enum, list) and not any(_same_value(e, value) for e in enum):
        return False
    any_of = schema.get("anyOf")
    if isinstance(any_of, list) and not any(_matches(s, value) for s in any_of):
        return False
    if "type" in schema:
        kinds = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        if not any(_matches_type(k, value) for k in kinds):
            return False
    items = schema.get("items")
    if isinstance(value, list) and isinstance(items, dict):
        if not all(_matches(items, item) for item in value):
            return False
    if isinstance(value, dict):
        properties = schema.get("properties") or {}
        if any(name not in value for name in schema.get("required") or []):
            return False
        extra = schema.get("additionalProperties")
        for key, item in value.items():
            sub = properties.get(key, extra if isinstance(extra, dict) else None)
            if sub is not None and not _matches(sub, item):
                return False
    return True


def input_problems(schema: Mapping[str, Any], inputs: Mapping[str, Any]) -> list[str]:
    """输入是否符合节点类型的输入 schema；返回问题列表（空表示通过）。

    与控制面派发前的检查相同：必填输入要给出，声明了的输入要符合类型，没有声明的输入不检查。
    """
    properties: Mapping[str, Any] = schema.get("properties") or {}
    problems = [
        f"缺少必填输入 {name}" for name in schema.get("required") or [] if name not in inputs
    ]
    for name, value in inputs.items():
        sub = properties.get(name)
        if sub is not None and not _matches(sub, value):
            problems.append(f"输入 {name} 应为 {_describe(sub)}，实际是 {_show(value)}")
    return problems


def _has_type(schema: Mapping[str, Any], kind: str) -> bool:
    """扩展类型的输入（例如 `sfly.AgentName` 或 `AgentName | None`）：带 `x-sfly-type: <kind>`。"""
    if schema.get("x-sfly-type") == kind:
        return True
    members = schema.get("anyOf")
    return isinstance(members, list) and any(
        isinstance(m, dict) and m.get("x-sfly-type") == kind for m in members
    )


def _referenced(schema: Mapping[str, Any], inputs: Mapping[str, Any], kind: str) -> list[str]:
    properties: Mapping[str, Any] = schema.get("properties") or {}
    names: list[str] = []
    for name, value in inputs.items():
        sub = properties.get(name)
        if isinstance(sub, dict) and _has_type(sub, kind) and isinstance(value, str) and value:
            if value not in names:
                names.append(value)
    return names


def referenced_agents(schema: Mapping[str, Any], inputs: Mapping[str, Any]) -> list[str]:
    """输入通过「Agent」类型的参数引用的 Agent 名称（去重，按参数顺序，空值不算）。"""
    return _referenced(schema, inputs, "agent")


def referenced_feishu_bots(schema: Mapping[str, Any], inputs: Mapping[str, Any]) -> list[str]:
    """输入通过「飞书机器人」类型的参数引用的机器人名称（去重，按参数顺序，空值不算）。"""
    return _referenced(schema, inputs, "feishu_bot")
