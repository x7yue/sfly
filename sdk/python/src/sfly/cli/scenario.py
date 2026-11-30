"""`sfly scenario`：查看平台上的场景（`list`、`show`），编辑场景在 `scenario_edit.py`。

场景的 id、名称和版本的取值与错误约定见 `scenario_lookup.py`、`session.py`、`output.py`。
"""

from __future__ import annotations

import argparse
from typing import Any

from sfly.cli import scenario_check, scenario_edit, scenario_ops, scenario_versions
from sfly.cli.client import SESSION_ID_ENV, segment
from sfly.cli.errors import CliError
from sfly.cli.node_timeouts import declared_timeouts, timeout_text, timeout_view
from sfly.cli.output import (
    add_limit_option,
    apply_limit,
    display_width,
    format_table,
    more_note,
    session_label,
)
from sfly.cli.presets import preset_view, render_presets
from sfly.cli.run_view import name_with_id, node_type_label, subflow_label
from sfly.cli.safe_text import plain, plain_json, untrusted
from sfly.cli.scenario_annotations import annotation_views, render_annotations
from sfly.cli.scenario_lookup import find_scenario
from sfly.cli.session import Session, command, common_options


def register(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = sub.add_parser(
        "scenario",
        help="查看和编辑平台上的场景：列表、节点、pull / check / push 保存新版本、对比版本",
        description="查看和编辑控制面上的场景。场景用 id 或准确名称指定，"
        "名称对应多个场景时报错并列出候选。默认输出精简文本，--json 输出 JSON。"
        "退出码：成功 0，命令出错（参数不对、连不上控制面、场景不存在……）2，"
        "场景文档只有警告（check、push --strict）4，"
        "用会话令牌改勾选以外的场景、请求变成了待批准的操作（控制面回 HTTP 202，没有执行）7："
        "输出操作 ID 和会话 ID，等人批准后用 sfly operation wait 查结果。",
    )
    group = parser.add_subparsers(dest="scenario_command", required=True)

    p_list = group.add_parser(
        "list",
        parents=[common_options()],
        help="列出场景（名称、id、最新版本号、默认 sfly Agent）",
        description="列出没有归档的场景，按新建时间从新到旧。超过 --limit 时提示还有多少条。"
        "--session 只列出某个会话建的场景（会话令牌新建或复制出来的，例如它的联调副本）。",
    )
    p_list.add_argument(
        "--search",
        metavar="文字",
        help="按名称、说明或引用的 sfly Agent 搜索（不区分大小写的子串）",
    )
    p_list.add_argument("--agent", help="只列出引用了这个 Agent 的场景（默认 Agent 或节点另选的）")
    p_list.add_argument(
        "--session",
        metavar="会话 ID",
        help="只列出这个会话建的场景；在工作台上（助手的会话里）写 "
        f'--session "${SESSION_ID_ENV}" 就是这个会话自己建的',
    )
    add_limit_option(p_list)
    p_list.set_defaults(func=command(_list))

    p_show = group.add_parser(
        "show",
        parents=[common_options()],
        help="查看一个场景：正在改它的会话、入口参数、各链路上的节点、子流程、默认 Agent",
        description="查看场景最新版本的内容：最新版本是谁保存的（经会话保存的写明哪个会话）、"
        "正在改它的会话（没有结束、能写这个场景的会话）、入口参数、主链和各子流程上的节点"
        "（显示名称、节点类型、锁定的节点包版本、sfly Agent）、默认 Agent、注释框，"
        "以及场景的运行预设（名称、说明、是否可用、预设参数和值，secret 打码）。"
        "--json 里包节点带 inputs、异步任务节点带 params（原样，引用写成 ${{ … }}）。",
    )
    p_show.add_argument("scenario", metavar="场景", help="场景 id 或准确名称")
    p_show.set_defaults(func=command(_show))

    scenario_edit.register(group)
    scenario_versions.register(group)
    scenario_check.register(group)
    scenario_ops.register(group)


def _created_by_session(summaries: list[dict[str, Any]], session_id: str) -> list[dict[str, Any]]:
    """`--session`：只留这个会话建的场景。

    比命令行旧的控制面不认 `session_id` 参数，返回的是项目里全部场景：按每一行的
    `session_id` 在本地再筛一遍（和 `run show latest` 的做法一样）；行里没有这个字段的
    控制面（#495 之前）分不出是谁建的，报错要求升级，不悄悄列出全部。"""
    if any("session_id" not in s for s in summaries):
        raise CliError(
            "unsupported",
            "这个控制面不支持 --session（场景不带建它的会话，控制面比命令行旧），没有列出场景："
            "升级控制面，或者去掉 --session",
        )
    return [s for s in summaries if s["session_id"] == session_id]


def _list(session: Session, args: argparse.Namespace) -> None:
    listing = session.client.get(
        session.client.in_project("/orchestrations"),
        {"q": args.search, "agent": args.agent, "session_id": args.session},
    )
    summaries = listing["orchestrations"]
    if args.session:
        summaries = _created_by_session(summaries, args.session)
    shown, hidden = apply_limit(summaries, args.limit)
    rows = [
        {
            "id": s["id"],
            "name": s["name"],
            "description": s["description"],
            "head_version": s["head_version"],
            "default_agent": s["default_agent"],
            "updated_at": s["updated_at"],
        }
        for s in shown
    ]
    if rows:
        text = format_table(
            ["名称", "id", "最新版本", "默认 Agent"],
            [
                [
                    r["name"],
                    r["id"],
                    str(r["head_version"]) if r["head_version"] else "-",
                    r["default_agent"] or "-",
                ]
                for r in rows
            ],
        )
    else:
        filtered = args.search or args.agent or args.session
        text = "没有符合条件的场景" if filtered else "还没有场景"
    note = more_note(hidden, len(summaries), "个场景")
    session.out.emit(rows, text, note=note)


def _show(session: Session, args: argparse.Namespace) -> None:
    scenario = find_scenario(session.client, args.scenario, command="sfly scenario show")
    scenario_path = f"/orchestrations/{segment(scenario['id'])}"
    if scenario["id"] != args.scenario:
        # 按名称找到的是场景列表里的一项，不带正在改它的会话（`editing_sessions`）：
        # 按 id 再取一次场景。
        scenario = session.client.get(scenario_path)
    head = session.client.get(f"{scenario_path}/head")
    presets = session.client.get(f"{scenario_path}/presets")["presets"]
    view = describe(scenario, head, presets, declared_timeouts(session.client, head["document"]))
    annotations = render_annotations(view["annotations"], head["document"])
    session.out.emit(view, "\n".join([render(view), *annotations]))


def describe(
    scenario: dict[str, Any],
    head: dict[str, Any],
    presets: list[dict[str, Any]],
    declared: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """`scenario show --json` 的内容：场景的基本信息、运行预设、入口参数、主链和各子流程上的节点。
    `head` 是 `GET /orchestrations/:id/head`（最新版本，还没有版本时是初始文档），
    `presets` 是 `GET /orchestrations/:id/presets` 的 `presets`。
    正在改它的会话（`scenario` 的 `editing_sessions`，#495）在 `editing_sessions`；
    最新版本经会话保存时（`head` 的 `session`），`version` 带 `session`。
    没有时不出现这两个字段，比命令行旧的控制面也一样。
    `declared` 是各包节点（节点 ID）的节点类型声明的超时（`node_timeouts.declared_timeouts`），
    包节点的 `timeout` 据此写出生效的超时和它从哪来；没给时按找不到节点类型处理。"""
    document = head["document"]
    nodes: dict[str, dict[str, Any]] = {n["id"]: n for n in document["nodes"]}
    default_agent = document.get("default_agent")
    locked = document.get("packages", {})

    next_on_chain: dict[str, str] = {}
    subflow_triggered_by: dict[str, str] = {}
    triggers: dict[str, str] = {}
    for edge in document.get("edges", []):
        if edge["from"] not in nodes or edge["to"] not in nodes:
            continue
        if edge["kind"] == "chain":
            next_on_chain.setdefault(edge["from"], edge["to"])
        else:
            triggers.setdefault(edge["from"], edge["to"])
            subflow_triggered_by.setdefault(edge["to"], edge["from"])

    def subflow_name(entry_id: str | None) -> str | None:
        entry = nodes.get(entry_id) if entry_id else None
        if entry is None or entry["kind"] != "subflow_entry":
            return None
        name = entry["name"].strip() if entry.get("name") is not None else entry["id"]
        return subflow_label(name)

    def node_view(node: dict[str, Any]) -> dict[str, Any]:
        view: dict[str, Any] = {
            "id": node["id"],
            "kind": node["kind"],
            "always": node.get("always", False),
        }
        if node.get("display_name"):
            view["display_name"] = node["display_name"]
        if node["kind"] == "package":
            view["package"] = node["package"]
            view["node"] = node["node"]
            view["package_version"] = locked.get(node["package"])
            view["agent"] = node.get("agent") or default_agent
            view["timeout"] = timeout_view(
                node,
                name_with_id(node["id"], node.get("display_name")),
                (declared or {}).get(node["id"], "unknown"),
            )
            # 输入原样给出（引用写成 ${{ … }}，照着写新节点的引用）。secret 参数的值不在这里：
            # 它只在入口参数的默认值里，下面的 params 不输出它。
            view["inputs"] = node.get("inputs", {})
        elif node["kind"] == "async":
            view["subflow"] = subflow_name(triggers.get(node["id"]))
            view["params"] = node.get("params", {})
        elif node["kind"] == "stop_subflow":
            view["subflow"] = subflow_name(node.get("subflow"))
        if node.get("note"):
            view["note"] = node["note"]
        return view

    on_a_chain: set[str] = set()

    def chain(entry: dict[str, Any] | None) -> list[dict[str, Any]]:
        listed = []
        current = entry["id"] if entry else None
        while current is not None and current not in on_a_chain:
            on_a_chain.add(current)
            if nodes[current] is not entry:
                listed.append(node_view(nodes[current]))
            current = next_on_chain.get(current)
        return listed

    def params(entry: dict[str, Any] | None) -> list[dict[str, Any]]:
        result = []
        for p in entry["params"] if entry else []:
            item = {
                "name": p["name"],
                "type": p["type"],
                "required": p["required"],
                "secret": p["secret"],
            }
            # secret 参数的默认值是引用的项目密钥：输出密钥名；说明照常输出。
            if "default" in p and not p["secret"]:
                item["default"] = p["default"]
            if p.get("secret_ref"):
                item["secret_ref"] = p["secret_ref"]
            if p.get("description"):
                item["description"] = p["description"]
            result.append(item)
        return result

    main = next((n for n in document["nodes"] if n["kind"] == "entry"), None)
    main_nodes = chain(main)
    subflows = [
        {
            "name": subflow_name(n["id"]),
            "entry": n["id"],
            "triggered_by": subflow_triggered_by.get(n["id"]),
            **_entry_fields(n),
            "params": params(n),
            "nodes": chain(n),
        }
        for n in document["nodes"]
        if n["kind"] == "subflow_entry"
    ]
    unlinked = [
        node_view(n)
        for n in document["nodes"]
        if n["id"] not in on_a_chain and n["kind"] not in ("entry", "subflow_entry")
    ]
    main_entry = _entry_fields(main)
    saved = head["number"] > 0
    editing = scenario.get("editing_sessions")
    return {
        "id": scenario["id"],
        "name": scenario["name"],
        "description": scenario["description"],
        "archived": scenario["archived_at"] is not None,
        "head_version": scenario["head_version"],
        **({"editing_sessions": editing} if editing else {}),
        "version": {
            "number": head["number"],
            "author": head["author"],
            "created_at": head["created_at"],
            **({"session": head["session"]} if head.get("session") else {}),
        }
        if saved
        else None,
        "default_agent": default_agent,
        "presets": [preset_view(p) for p in presets],
        **({"entry": main["id"], **main_entry} if main and main_entry else {}),
        "params": params(main),
        "nodes": main_nodes,
        "subflows": subflows,
        "unlinked": unlinked,
        "annotations": annotation_views(document),
    }


def render(view: dict[str, Any]) -> str:
    """`describe` 的文本形式。"""
    # 名称、ID、昵称、Agent 名、参数的值不加标记，但和 CLI 生成的标记不能同形（`plain`，#425）。
    title = f"场景 {plain(view['name'])}（{view['id']}）"
    lines = [title + ("，已归档" if view["archived"] else "")]
    if view["description"]:
        # 场景的说明、节点的备注、参数的说明是别人写的：在不可信内容的标记以内（#425）。
        lines.append(
            f"说明：{untrusted(view['description'], indent=' ' * display_width('说明：'))}"
        )
    version = view["version"]
    if version:
        author = plain(version["author"])
        if "session" in version:
            author += f" 经 会话{session_label(version['session'])}"
        lines.append(f"最新版本：{version['number']}，{author} 保存于 {version['created_at']}")
    else:
        lines.append("最新版本：还没有保存过版本（下面是初始文档）")
    if "editing_sessions" in view:
        editing = "、".join(session_label(s) for s in view["editing_sessions"])
        lines.append(f"正在改它的会话：{editing}")
    lines.append(
        f"默认 Agent：{plain(view['default_agent']) if view['default_agent'] else '未设置'}"
    )
    if view["presets"]:
        lines.extend(["", *render_presets(view["presets"])])
    lines.append("")
    main_title = "主链"
    if "entry_display_name" in view:
        main_title += f"（入口 {name_with_id(view['entry'], view['entry_display_name'])}）"
    lines.extend(
        _render_chain(
            main_title, view["params"], view["nodes"], _entry_notes(view.get("entry"), view)
        )
    )
    for subflow in view["subflows"]:
        trigger = (
            f"，由 {plain(subflow['triggered_by'])} 触发"
            if subflow["triggered_by"]
            else "，没有被触发"
        )
        lines.append("")
        lines.extend(
            _render_chain(
                f"子流程 {plain(subflow['name'])}（入口 {plain(subflow['entry'])}{trigger}）",
                subflow["params"],
                subflow["nodes"],
                _entry_notes(subflow["entry"], subflow),
            )
        )
    if view["unlinked"]:
        lines.extend(["", "没有连进任何链的节点："])
        lines.extend(_indent(_nodes_table(view["unlinked"])))
        lines.extend(_notes_section(_notes_of(view["unlinked"])))
    return "\n".join(lines)


def _render_chain(
    title: str,
    params: list[dict[str, Any]],
    nodes: list[dict[str, Any]],
    entry_notes: list[tuple[str, str]],
) -> list[str]:
    lines = [title]
    if params:
        lines.append("  入口参数：")
        lines.extend(_indent(_params_table(params), 2))
    else:
        lines.append("  入口参数：无")
    if nodes:
        lines.append("  节点：")
        lines.extend(_indent(_nodes_table(nodes), 2))
    else:
        lines.append("  节点：无")
    lines.extend(_notes_section([*entry_notes, *_notes_of(nodes)]))
    return lines


def _entry_fields(entry: dict[str, Any] | None) -> dict[str, str]:
    """入口节点的显示名称和备注：入口不在节点表里，放在链上的 `entry_display_name`、`entry_note`
    （子流程入口节点没有显示名称，子流程名称就是它的显示名称）。"""
    if entry is None:
        return {}
    fields = {}
    if entry.get("display_name"):
        fields["entry_display_name"] = entry["display_name"]
    if entry.get("note"):
        fields["entry_note"] = entry["note"]
    return fields


def _entry_notes(entry_id: str | None, chain: dict[str, Any]) -> list[tuple[str, str]]:
    return [(entry_id, chain["entry_note"])] if entry_id and "entry_note" in chain else []


def _notes_of(nodes: list[dict[str, Any]]) -> list[tuple[str, str]]:
    return [(n["id"], n["note"]) for n in nodes if "note" in n]


def _notes_section(notes: list[tuple[str, str]]) -> list[str]:
    """这条链的备注：`<节点 ID>：<备注>`，多行备注的后面几行缩进到第一行备注文字的位置。"""
    if not notes:
        return []
    lines = ["  备注："]
    for node_id, note in notes:
        label = f"{plain(node_id)}："
        align = " " * display_width(label)
        lines.append(f"    {label}{untrusted(note, indent=f'    {align}')}")
    return lines


def _indent(text: str, levels: int = 1) -> list[str]:
    return ["  " * levels + line for line in text.splitlines()]


def _params_table(params: list[dict[str, Any]]) -> str:
    def notes(p: dict[str, Any]) -> str:
        # 说明在表格的一格里：换行折成空格，表格不被打断。
        found = [untrusted(p["description"].replace("\n", " "))] if p.get("description") else []
        if p["required"]:
            found.append("必填")
        if "default" in p:
            found.append(f"默认 {plain_json(p['default'])}")
        if p["secret"]:
            found.append("secret")
        if p.get("secret_ref"):
            found.append(f"密钥 {plain(p['secret_ref'])}")
        return "，".join(found)

    return format_table(
        ["参数", "类型", "说明"], [[plain(p["name"]), plain(p["type"]), notes(p)] for p in params]
    )


def _node_type(node: dict[str, Any]) -> str:
    label = plain(node_type_label(node))
    subflow = node.get("subflow")
    if not subflow:
        return label
    subflow = plain(subflow)
    return f"{label} → 子流程 {subflow}" if node["kind"] == "async" else f"{label} {subflow}"


def _nodes_table(nodes: list[dict[str, Any]]) -> str:
    rows = []
    for n in nodes:
        is_package = n["kind"] == "package"
        rows.append(
            [
                plain(n["id"]),
                plain(n["display_name"]) if "display_name" in n else "-",
                _node_type(n),
                plain(n["package_version"] or "-") if is_package else "-",
                plain(n["agent"] or "-") if is_package else "-",
                timeout_text(n["timeout"]) if is_package else "-",
            ]
        )
    return format_table(["节点", "显示名称", "节点类型", "包版本", "Agent", "超时"], rows)
