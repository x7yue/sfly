"""名字的那张表在节点运行时这一头（`sfly.name_rule`，#700）。

产物的名称保存时提前拒绝，说法和控制面一样：控制面的判断在
`apps/server/src/artifacts/artifact-store.ts`，说法来自 `packages/schema/src/text-safety.ts` 的
`describeNameProblem`；字符表和位置规则两头逐个码位对照在 `test_cli_safe_text.py`。
字符都用码位造出来。
"""

from __future__ import annotations

import re
import subprocess
import sys

import pytest

from sfly.context import _artifact_parts
from sfly.name_rule import name_problem

RLO = chr(0x202E)
ZWSP = chr(0x200B)
ZWJ = chr(0x200D)
NOTE = "（第几个字符按码位数，从去掉首尾空白之后的第一个算起）"


def test_name_problem_says_the_same_as_the_control_plane() -> None:
    assert name_problem("产物的名称", f"ab{RLO}c") == (
        "产物的名称的第 3 个字符是 U+202E："
        f"名字里不能有控制字符、双向文字的控制字符和零宽空格这类看不见的字符{NOTE}"
    )
    assert name_problem("产物的名称", f"{ZWJ}a") == (
        "产物的名称的第 1 个字符是 U+200D："
        "零宽连接符、零宽不连字符和变体选择符只能紧跟在一个看得见的字符后面"
        "（不能在名字开头，不能连着出现，不能接在空白后面；变体选择符后面只能接零宽连接符）"
        f"{NOTE}"
    )
    assert name_problem("产物的名称", " ") == "产物的名称里没有看得见的字符"
    assert name_problem("产物的名称", "") is None


def test_the_first_problem_by_position_wins() -> None:
    message = name_problem("名", f"{ZWJ}a{RLO}")
    assert message is not None and message.startswith("名的第 1 个字符是 U+200D")
    message = name_problem("名", f"a{RLO}{ZWJ}")
    assert message is not None and message.startswith("名的第 2 个字符是 U+202E")


@pytest.mark.parametrize(
    ("name", "reason"),
    [
        (f"report{RLO}.html", "第 7 个字符是 U+202E"),
        (f"out/{ZWSP}/a.txt", "第 5 个字符是 U+200B"),
        (" report.html", "首尾不能有空白"),
        ("report.html ", "首尾不能有空白"),
        ("out/ /a.txt", "第 2 段路径里没有看得见的字符"),
    ],
)
def test_saving_an_artifact_rejects_names_the_control_plane_would_reject(
    name: str, reason: str
) -> None:
    with pytest.raises(ValueError, match=re.escape(reason)) as raised:
        _artifact_parts(name)
    assert repr(name) in str(raised.value)


@pytest.mark.parametrize(
    ("name", "reason"),
    [
        # 只有一个零宽连接符的一段：段首的位置不对（整个名字里它前面是看得见的 /，也不放过）。
        (f"out/{ZWJ}/a.txt", "第 5 个字符是 U+200D：零宽连接符"),
        # 段首位置不对、后面还有看得见的字：说的是位置不对，不是「没有看得见的字符」。
        (f"out/{ZWJ}b.txt", "第 5 个字符是 U+200D：零宽连接符"),
        ("a\tb.txt", "第 2 个字符是 U+0009"),
        ("out/ /a.txt", "第 2 段路径里没有看得见的字符"),
    ],
)
def test_each_path_segment_follows_the_name_rule_on_its_own(name: str, reason: str) -> None:
    with pytest.raises(ValueError, match=re.escape(reason)):
        _artifact_parts(name)


def test_ref_to_an_old_name_still_works() -> None:
    """`ref` 只拼地址、不写：升级前存下的旧名字（含零宽空格）照样能引用；路径安全的检查照旧。"""
    assert _artifact_parts(f"old{ZWSP}.txt", writing=False) == [f"old{ZWSP}.txt"]
    with pytest.raises(ValueError, match="相对路径"):
        _artifact_parts("../x", writing=False)


@pytest.mark.parametrize(
    "name",
    [
        "报告 2026.11.29/汇总 v1.2.html",
        "a b.txt",
        chr(0x1F469) + ZWJ + chr(0x1F4BB) + ".png",
        "截图/第 1 张.png",
    ],
)
def test_normal_names_are_accepted(name: str) -> None:
    assert _artifact_parts(name) == name.split("/")


def test_importing_the_node_runtime_does_not_import_the_cli_or_the_name_rule() -> None:
    """名字的表只在保存产物时才导入；导入 sfly 不把命令行一起拉进来。"""
    code = (
        "import sys, sfly, sfly.context; "
        "print('sfly.cli' in sys.modules, 'sfly.name_rule' in sys.modules)"
    )
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, check=True)
    assert out.stdout.split() == ["False", "False"]
