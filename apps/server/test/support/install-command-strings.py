"""取出一个 Python 源文件里会在运行时成为文字的字符串，供安装命令的写法检查使用；不能确定的位置留占位字符（U+E000）。
输出 JSON：[{"line": 起始行, "text": 文字}, ...]。

用法：python3 -I install-command-strings.py <文件>
"""

from __future__ import annotations

import ast
import json
import sys

HOLE = "\ue000"

units: list[dict[str, object]] = []


def is_str(node: ast.AST) -> bool:
    return isinstance(node, ast.Constant) and isinstance(node.value, str)


def str_value(node: ast.AST) -> str:
    assert isinstance(node, ast.Constant) and isinstance(node.value, str)
    return node.value


def text_of(node: ast.AST, holes: list[ast.AST]) -> str | None:
    if is_str(node):
        return str_value(node)
    if isinstance(node, ast.JoinedStr):
        out = []
        for part in node.values:
            if is_str(part):
                out.append(str_value(part))
            else:
                assert isinstance(part, ast.FormattedValue)
                out.append(HOLE)
                holes.append(part.value)
        return "".join(out)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        a, b = text_of(node.left, holes), text_of(node.right, holes)
        if a is None and b is None:
            return None
        if a is None:
            holes.append(node.left)
            a = HOLE
        if b is None:
            holes.append(node.right)
            b = HOLE
        return a + b
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod) and is_str(node.left):
        holes.append(node.right)
        return str_value(node.left)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        if node.func.attr == "format" and is_str(node.func.value):
            holes.extend(node.args)
            holes.extend(k.value for k in node.keywords)
            return str_value(node.func.value)
        if (
            node.func.attr == "join"
            and len(node.args) == 1
            and isinstance(node.args[0], (ast.List, ast.Tuple))
        ):
            sep = text_of(node.func.value, holes)
            if sep is None:
                holes.append(node.func.value)
                sep = HOLE
            items = []
            literal = False
            for el in node.args[0].elts:
                t = text_of(el, holes)
                if t is None:
                    holes.append(el)
                    t = HOLE
                else:
                    literal = True
                items.append(t)
            return sep.join(items) if literal else None
    return None


def visit(node: ast.AST) -> None:
    holes: list[ast.AST] = []
    t = text_of(node, holes)
    if t is not None:
        units.append({"line": getattr(node, "lineno", 1), "text": t})
        for h in holes:
            visit(h)
        return
    if isinstance(node, ast.Expr) and not holes:
        # docstring 和别的单独成句的字符串：运行时不会用到
        if text_of(node.value, []) is not None:
            return
    for child in ast.iter_child_nodes(node):
        visit(child)


with open(sys.argv[1], encoding="utf-8") as f:
    visit(ast.parse(f.read()))
print(json.dumps(units))
