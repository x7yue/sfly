"""文档表格的分隔行检查（scripts/check_doc_tables.py）：被空行截断的表格、代码块里的竖线。"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check_doc_tables.py"
spec = importlib.util.spec_from_file_location("check_doc_tables", SCRIPT)
assert spec is not None and spec.loader is not None
check_doc_tables = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_doc_tables)

TABLE = "| 列 | 说明 |\n|---|---|\n| a | b |\n"


def test_a_table_with_a_separator_is_fine() -> None:
    assert check_doc_tables.problems_in("a.md", TABLE) == []


@pytest.mark.parametrize(
    "separator",
    ["|---|---|", "| --- | --- |", "|:---|:---:|", "| :--- | ---: |"],
)
def test_the_separator_may_use_colons_and_spaces(separator: str) -> None:
    text = "| 列 | 说明 |\n" + separator + "\n| a | b |\n"
    assert check_doc_tables.problems_in("a.md", text) == []


def test_a_block_without_a_separator_is_reported_at_its_first_line() -> None:
    text = "正文\n\n| 列 | 说明 |\n| a | b |\n"
    [problem] = check_doc_tables.problems_in("a.md", text)
    assert problem.startswith("a.md:3:") and "没有分隔行" in problem


def test_a_table_cut_by_a_blank_line_reports_the_orphan_rows() -> None:
    """#1049：表头后面多了空行，后面几行成了没有表头的孤立行。"""
    text = "| 列 | 说明 |\n|---|---|\n| a | b |\n\n| c | d |\n| e | f |\n"
    [problem] = check_doc_tables.problems_in("a.md", text)
    assert problem.startswith("a.md:5:") and "后面 2 行" in problem


@pytest.mark.parametrize("fence", ["```", "~~~"])
def test_pipes_inside_a_code_block_are_not_a_table(fence: str) -> None:
    text = f"{fence}text\n| a | b |\n| c | d |\n{fence}\n"
    assert check_doc_tables.problems_in("a.md", text) == []


def test_line_numbers_survive_a_code_block() -> None:
    text = "```\n| a | b |\n```\n\n| c | d |\n"
    [problem] = check_doc_tables.problems_in("a.md", text)
    assert problem.startswith("a.md:5:")


def test_four_spaces_of_indent_is_an_indented_code_block() -> None:
    assert check_doc_tables.problems_in("a.md", "    | a | b |\n    | c | d |\n") == []


def test_the_repository_itself_is_clean(capsys: pytest.CaptureFixture[str]) -> None:
    assert check_doc_tables.main() == 0
    assert capsys.readouterr().err == ""
