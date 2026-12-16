"""没人引用的 Python 定义（scripts/check_python_unused.py，#1124）：
在临时的小项目上真跑 vulture，核对哪些结果报出来、哪些按约定排掉。"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check_python_unused.py"
spec = importlib.util.spec_from_file_location("check_python_unused", SCRIPT)
assert spec is not None and spec.loader is not None
check_python_unused = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_python_unused)

ALLOW = "scripts/python_unused_allow.txt"
HOW = (
    "没人用就删掉；被仓库外的东西按名字用的，写进 scripts/python_unused_allow.txt 并写清谁在用；"
    "只给类型检查看的，在定义处写 `# noqa: 原因`"
)


def project(root: Path, source: str, allow: str | None = None) -> Path:
    """一个小项目：只有 src/demo.py，需要放行时再写放行清单。"""
    (root / "src").mkdir()
    (root / "src" / "demo.py").write_text(source)
    if allow is not None:
        (root / "scripts").mkdir()
        (root / ALLOW).write_text(allow)
    return root


def test_an_unused_definition_is_reported_with_where_and_how_to_fix(tmp_path: Path) -> None:
    root = project(tmp_path, "def unused_helper() -> int:\n    return 1\n")

    assert check_python_unused.run(root) == [
        f"src/demo.py:1: 没人调用的函数「unused_helper」。{HOW}"
    ]
    assert check_python_unused.main(["--directory", str(root)]) == 1


def test_a_used_definition_is_not_reported(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        "def helper() -> int:\n    return 1\n\n\nprint(helper())\n",
    )

    assert check_python_unused.run(root) == []
    assert check_python_unused.main(["--directory", str(root)]) == 0


def test_decorated_callbacks_are_left_alone(tmp_path: Path) -> None:
    # 装饰器把这个函数交给了别处（节点包、pytest），按名字调用的不再是 Python 代码里的赋值。
    root = project(
        tmp_path,
        "import pytest\n\n\n@pytest.fixture\ndef report_path() -> int:\n    return 1\n",
    )

    assert check_python_unused.run(root) == []


@pytest.mark.parametrize(
    "source",
    [
        # 单行签名：pytest 按参数名注入。
        "def test_something(monkeypatch) -> None:\n    pass\n",
        # 多行签名里的参数，行号和 def 不是同一行。
        "def test_something(\n    monkeypatch,\n    tmp_path,\n) -> None:\n    pass\n",
    ],
    ids=["one-line", "multi-line"],
)
def test_parameters_are_not_reported(tmp_path: Path, source: str) -> None:
    assert check_python_unused.run(project(tmp_path, source)) == []


SHAPES = """from dataclasses import dataclass
from typing import NamedTuple, TypedDict


class Counts(NamedTuple):
    hits: int


class Payload(TypedDict):
    names_complete: bool


@dataclass(frozen=True)
class Summary:
    total: int


def show(counts: Counts, payload: Payload, summary: Summary) -> None:
    print(counts, payload, summary)


show(Counts(1), {"names_complete": True}, Summary(1))
"""


def test_fields_of_the_data_shapes_are_not_reported(tmp_path: Path) -> None:
    # 字段按位置构造、整体序列化成 JSON 交给控制台读：Python 里没有读者，删掉是改协议。
    assert check_python_unused.run(project(tmp_path, SHAPES)) == []


def test_noqa_at_the_definition_skips_it(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        "def only_for_the_type_checker() -> None:  # noqa: 只给 mypy 看\n    pass\n",
    )

    assert check_python_unused.run(root) == []


def test_an_allowlisted_definition_with_a_reason_passes(tmp_path: Path) -> None:
    root = project(
        tmp_path,
        "def public_entry_point() -> None:\n    pass\n",
        "src/demo.py: public_entry_point  # 文档里写明的公开接口，用户在节点代码里调用\n",
    )

    assert check_python_unused.run(root) == []
    assert check_python_unused.main(["--directory", str(root)]) == 0


def test_an_allowlisted_definition_without_a_reason_fails_and_says_where(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        "def public_entry_point() -> None:\n    pass\n",
        "src/demo.py: public_entry_point\n",
    )

    problems = check_python_unused.run(root)
    # 没写原因的放行不算数：定义照旧报出来，清单那一行也要改。
    assert any(p.startswith(f"{ALLOW}:1: 放行「public_entry_point」没有写原因") for p in problems)
    assert any("「public_entry_point」" in p and p.startswith("src/demo.py:1:") for p in problems)
    assert check_python_unused.main(["--directory", str(root)]) == 1


def test_an_allowlist_entry_that_no_longer_matches_is_reported_as_stale(
    tmp_path: Path,
) -> None:
    root = project(
        tmp_path,
        "def helper() -> int:\n    return 1\n\n\nprint(helper())\n",
        "src/demo.py: helper  # 以前有人按名字调用\n",
    )

    [problem] = check_python_unused.run(root)
    assert problem.startswith(f"{ALLOW}:1: 放行了 src/demo.py 的「helper」"), problem
    assert "但这次没有报出来" in problem


def test_the_repository_allowlist_writes_a_reason_for_every_entry() -> None:
    text = (check_python_unused.REPO / ALLOW).read_text(encoding="utf-8")
    entries, problems = check_python_unused.allowlist_entries(text)
    assert problems == []
    assert [name for _, _, name in entries] == ["exception"]


def test_bad_usage_names_the_arguments() -> None:
    assert check_python_unused.main(["--wat"]) == 2
