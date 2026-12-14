"""运行预设（GLOSSARY「运行预设」，ADR 0024）在命令行里的取用和显示。

- `sfly run start --preset 名称`：在场景预检返回的预设里按准确名称找，找不到、已失效时报错，不触发；
- `sfly scenario show` 的「运行预设」一节。

预设是不是失效、为什么失效都是控制面算好的：`status`、`problems`（每个问题的 `message`
是写好的一句话），命令行只转述，不重新判断、不重新拼。
预设里 secret 参数只能引用项目密钥（#503），命令行写出引用的密钥名；读不到密钥的值。
创建、修改、删除预设没有专门的命令，用 `sfly api`（`sfly api --list presets` 列出接口）。
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any

from sfly.cli.client import ApiError
from sfly.cli.errors import CliError
from sfly.cli.output import candidate_list, dump_json, format_table
from sfly.cli.safe_text import untrusted

Preset = dict[str, Any]

_LOCKED_HINT = (
    "去掉 --param 或 --params 里的这个参数，预设会填上它保存的值；要用别的值就不要加 --preset。"
)


def problems_text(problems: Sequence[dict[str, str]]) -> str:
    """失效的原因：控制面给每个问题写好了一句话（`message`），用「；」连起来，
    和控制台、`preset_invalid` 的消息里的写法一致。"""
    return "；".join(problem["message"] for problem in problems)


def find_preset(scenario: dict[str, Any], presets: Sequence[Preset], name: str) -> Preset:
    """`--preset` 指定的运行预设：在场景的运行预设（预检的 `presets`）里按准确名称找，区分大小写。
    找不到时抛 `preset_not_found`，列出这个场景的全部预设；已失效时抛 `preset_invalid`，
    写明原因。"""
    scenario_id = scenario["id"]
    show = f"sfly scenario show {scenario_id}"
    found = next((p for p in presets if p["name"] == name), None)
    if found is None:
        if not presets:
            raise CliError(
                "preset_not_found",
                f"场景「{scenario['name']}」没有名称是「{name}」的运行预设，"
                "这个场景还没有任何运行预设。\n"
                f"新建运行预设：在控制台场景列表的「运行预设…」里，"
                f"或者 sfly api POST /orchestrations/{scenario_id}/presets",
                next="sfly api --list presets",
            )
        listed = candidate_list([_listed(p) for p in presets])
        raise CliError(
            "preset_not_found",
            f"场景「{scenario['name']}」没有名称是「{name}」的运行预设。"
            f"这个场景的运行预设（名称要完全一致）：\n{listed}",
            next=show,
        )
    if found["status"] == "invalid":
        reasons = problems_text(found["problems"])
        raise CliError(
            "preset_invalid",
            f"运行预设「{name}」已失效，不能用来触发：{reasons}\n"
            "在控制台场景列表的「运行预设…」里修好它，"
            f"或者用 sfly api PATCH /orchestrations/{scenario_id}/presets/{found['id']} 修改。",
            next=show,
        )
    return found


def _listed(preset: Preset) -> str:
    if preset["status"] == "ok":
        return str(preset["name"])
    return f"{preset['name']}（已失效：{problems_text(preset['problems'])}）"


def with_next_step(error: ApiError, scenario_id: str) -> ApiError:
    """触发时控制面因为运行预设拒绝（预设参数传了别的值，或预检之后预设被删除、改成失效）：
    说明沿用控制面的（写明参数名和预设名），补上怎么办和下一步。其他错误原样返回。"""
    show = f"sfly scenario show {scenario_id}"
    if error.code == "preset_param_locked":
        return error.replace(message=f"{error.message}\n{_LOCKED_HINT}", next=show)
    if error.code in ("preset_not_found", "preset_invalid"):
        return error.replace(next=show)
    return error


def locked_secret_given(
    preset: Preset, pairs: Sequence[str], params_json: str | None, scenario_id: str
) -> None:
    """命令行上给了运行预设里标成 secret 的参数：不发请求、不转换类型就拒绝。

    只报参数名，不回显给的文字。是不是 secret 读控制面在预设视图里给的 `secret`
    （ADR 0034：引用项目密钥的，或现在声明为 secret 的）。"""
    secret = {p["name"] for p in preset["params"] if p.get("secret")}
    given = [pair.partition("=")[0] for pair in pairs]
    if params_json is not None:
        try:
            parsed = json.loads(params_json)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            given += list(parsed)
    name = next((n for n in given if n in secret), None)
    if name is not None:
        raise with_next_step(
            ApiError(
                400,
                "preset_param_locked",
                f"参数 {name} 由运行预设「{preset['name']}」固定，请求里不要给它传值",
            ),
            scenario_id,
        )


def preset_view(preset: Preset) -> dict[str, Any]:
    """`scenario show --json` 里的一个运行预设：控制面给的名称、说明、状态、失效原因、提示和预设参数
    （引用项目密钥的给出密钥名 `secret_ref`，没有值；其余给出值，secret 的已经打码）。
    提示（`warnings`，#702）是用它触发会被拒绝的原因（现在只有 secret 参数的值合计太大），
    不阻止保存和使用；旧版本的控制面没有这个字段，读不到时是空列表。"""
    return {
        "id": preset["id"],
        "name": preset["name"],
        "description": preset["description"],
        "status": preset["status"],
        "problems": preset["problems"],
        "warnings": preset.get("warnings") or [],
        "params": [_param_view(p) for p in preset["params"]],
    }


def render_presets(presets: Sequence[dict[str, Any]]) -> list[str]:
    """`scenario show` 的「运行预设」一节。`presets` 是 `preset_view` 的结果。"""
    lines = ["运行预设："]
    for preset in presets:
        usable = preset["status"] == "ok"
        state = "可用" if usable else f"已失效：{problems_text(preset['problems'])}"
        lines.append(f"  {preset['name']}  {state}")
        # 提示（#702）不阻止使用，但用它触发会被拒绝：写在状态下面，和控制面给的说明一样分行。
        for warning in preset.get("warnings") or []:
            body = str(warning["message"]).splitlines() or [""]
            lines.append(f"    提示：{body[0]}")
            lines.extend(f"      {line}" for line in body[1:])
        if preset["description"]:
            # 预设的说明是别人写的：在不可信内容的标记以内（#425）。
            lines.append(f"    说明：{untrusted(preset['description'], indent='    ')}")
        lines.append("    预设参数：")
        table = format_table(
            ["参数", "值"], [[p["name"], _value_text(p)] for p in preset["params"]]
        )
        lines.extend(f"      {line}" for line in table.splitlines())
    return lines


def _param_view(param: dict[str, Any]) -> dict[str, Any]:
    if "secret_ref" in param:
        return {"name": param["name"], "secret": True, "secret_ref": param["secret_ref"]}
    return {"name": param["name"], "secret": param["secret"], "value": param["value"]}


def _value_text(param: dict[str, Any]) -> str:
    """引用项目密钥的写「密钥 名字」；secret 参数控制面给的已经是打码的值，原样写；其他参数写 JSON，
    字符串和数字不会混淆。"""
    if "secret_ref" in param:
        return f"密钥 {param['secret_ref']}"
    return str(param["value"]) if param["secret"] else dump_json(param["value"])
