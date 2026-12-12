"""合并冲突标记的检查（scripts/check_conflicts.py）：三个标记、Markdown 里的示例、仓库本身。"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check_conflicts.py"
spec = importlib.util.spec_from_file_location("check_conflicts", SCRIPT)
assert spec is not None and spec.loader is not None
check_conflicts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_conflicts)

CONFLICT = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> 1fffc8ea\n"


def test_start_separator_and_end_are_reported_with_their_lines() -> None:
    found = check_conflicts.problems_in("a.txt", CONFLICT)
    assert [f.split(":")[1] for f in found] == ["1", "3", "5"]
    assert "开始标记" in found[0] and "分界行" in found[1] and "结束标记" in found[2]


def test_a_separator_without_a_start_is_a_setext_heading() -> None:
    """Markdown 用一整行 `=======` 给上面的标题画线，不是冲突（#882）。"""
    assert check_conflicts.problems_in("a.md", "标题\n=======\n正文\n", markdown=True) == []


def test_a_lone_end_marker_is_reported() -> None:
    [found] = check_conflicts.problems_in("a.txt", ">>>>>>> 1fffc8ea\n")
    assert "a.txt:1" in found and "结束标记" in found


@pytest.mark.parametrize("fence", ["```", "~~~"])
def test_markers_in_a_markdown_fence_are_examples(fence: str) -> None:
    text = f"{fence}\n<<<<<<< HEAD\n=======\n>>>>>>> 1fffc8ea\n{fence}\n"
    assert check_conflicts.problems_in("a.md", text, markdown=True) == []
    # 别的文件类型没有围栏的概念，照样报。
    assert len(check_conflicts.problems_in("a.txt", text)) == 3


def test_an_unclosed_fence_still_counts_as_example() -> None:
    text = "```\n<<<<<<< HEAD\n"
    assert check_conflicts.problems_in("a.md", text, markdown=True) == []


def test_the_repository_itself_is_clean(capsys: pytest.CaptureFixture[str]) -> None:
    assert check_conflicts.main([]) == 0
    assert capsys.readouterr().err == ""


def test_main_reports_a_file_and_fails(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    bad = tmp_path / "bad.txt"
    bad.write_text(CONFLICT, encoding="utf-8")
    good = tmp_path / "good.txt"
    good.write_text("没有冲突\n", encoding="utf-8")

    assert check_conflicts.main([str(bad)]) == 1
    assert f"{bad}:1" in capsys.readouterr().err

    assert check_conflicts.main([str(good)]) == 0
