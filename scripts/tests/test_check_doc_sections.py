"""文档里的章节引用（#1151）：一组引用里每个号都要写 §。
用的是 test_check_doc_references.py 的临时仓库。"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location(
    "test_check_doc_references", Path(__file__).with_name("test_check_doc_references.py")
)
assert _spec is not None and _spec.loader is not None
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)
check, git, put = base.check, base.git, base.put
ARCHITECTURE, DESIGN_SYSTEM, SEMANTICS = (
    base.ARCHITECTURE,
    base.DESIGN_SYSTEM,
    base.SEMANTICS,
)


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    root: Path = base.make_repo(tmp_path)
    return root


# —— 章节引用 ——


def test_a_reference_list_where_only_the_first_number_has_the_section_sign_fails(
    repo: Path,
) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §4.1、4.2\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "§4.1、4.2 里 4.2 前面也要写 §" in result.stderr
    assert "docs/SEMANTICS.md §4.1、§4.2" in result.stderr


def test_a_reference_list_with_the_section_sign_on_every_number_passes(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §4.1、§4.2、§5\n"})

    assert check(repo).returncode == 0


def test_section_reference_with_the_document_path_passes(repo: Path) -> None:
    put(
        repo,
        {
            "apps/server/src/engine/ids.ts": (
                "// 停止子流程（docs/SEMANTICS.md §4.1），协议见 docs/ARCHITECTURE.md §5.4。\n"
                "// 一组引用沿用前面的文档：docs/SEMANTICS.md §1.1、§4.2、§5，\n"
                "// 章节里的某一条：docs/SEMANTICS.md §4 第 6 条。\n"
                "// 设计规范：docs/DESIGN-SYSTEM.md §2.1\n"
            )
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_section_that_has_no_heading_fails_and_names_the_neighbours(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// 链实例 ID（docs/SEMANTICS.md §4.6）。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "apps/server/src/engine/ids.ts:1" in result.stderr
    assert "docs/SEMANTICS.md §4.6" in result.stderr
    assert "§4 下的小节是 4.1、4.2" in result.stderr
    # 「§N 第 M 条」检查不再核对：提示不能把人引向查不出的写法。
    assert "第 6 条" not in result.stderr


def test_a_missing_deeper_section_names_the_longest_heading_that_exists(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §4.1.2\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "docs/SEMANTICS.md §4.1.2 指向的章节不存在" in result.stderr
    assert "§4.1 没有再分的小节" in result.stderr
    assert "第 1.2 条" not in result.stderr
    assert "第 2 条" not in result.stderr


def test_a_missing_chapter_lists_the_chapters_that_exist(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §9\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "§1 到 §5" in result.stderr


def test_a_missing_section_inside_a_reference_list_is_reported(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// 第一行\n// docs/SEMANTICS.md §1.1、§6.4。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert (
        "apps/server/src/engine/ids.ts:2: docs/SEMANTICS.md §6.4 指向的章节不存在" in result.stderr
    )
    assert "§1.1 指向" not in result.stderr
    assert "没有写明是哪份文档" not in result.stderr


def test_a_reference_list_keeps_the_document_of_its_first_reference(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §1.1、§5.4。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "docs/SEMANTICS.md §5.4 指向的章节不存在" in result.stderr


def test_reference_lists_may_use_other_separators_and_deeper_numbers_are_not_cut_short(
    repo: Path,
) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §1.1，§4.1,§4.2、§5\n"})
    assert check(repo).returncode == 0

    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §4.1.2\n"})
    result = check(repo)

    assert result.returncode == 1
    assert "docs/SEMANTICS.md §4.1.2 指向的章节不存在" in result.stderr


def test_section_reference_without_a_document_fails(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// 取消整个运行（§4.1）。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "apps/server/src/engine/ids.ts:1" in result.stderr
    assert "没有写明是哪份文档" in result.stderr
    assert "docs/SEMANTICS.md" in result.stderr


def test_the_hint_for_a_section_without_a_document_names_only_the_documents_that_have_it(
    repo: Path,
) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// 性能测试的目标（§7.6）。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "docs/ARCHITECTURE.md" in result.stderr
    assert "docs/SEMANTICS.md" not in result.stderr
    assert "docs/DESIGN-SYSTEM.md" not in result.stderr


def test_the_hint_for_a_section_that_no_document_has_says_so(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// 见 §9.9\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "都没有" in result.stderr


@pytest.mark.parametrize(
    "text",
    [
        "// SEMANTICS §4.1",
        "// SEMANTICS.md §4.1",
        "// docs/SEMANTICS §4.1",
        "// docs/SEMANTICS.md 第 4.1 节",
        "// `docs/SEMANTICS.md` §4.1",
        "// docs/SEMANTICS.md 的 §4.1",
        "// SEMANTICS 第 4.1 节",
        "// SEMANTICS.md 的第 4.1 节",
    ],
)
def test_other_ways_of_writing_a_section_reference_fail_and_show_the_agreed_one(
    repo: Path, text: str
) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": text + "\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "写法不统一" in result.stderr
    assert "docs/SEMANTICS.md §4.1" in result.stderr


def test_an_item_number_and_a_reference_list_can_be_combined(repo: Path) -> None:
    put(
        repo,
        {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §4 第 6 条、§1.1、§4.2 第 3 条\n"},
    )
    assert check(repo).returncode == 0

    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md §4 第 6 条、§9\n"})
    result = check(repo)

    assert result.returncode == 1
    assert "docs/SEMANTICS.md §9 指向的章节不存在" in result.stderr
    assert "没有写明是哪份文档" not in result.stderr


def test_section_signs_that_follow_an_rfc_or_an_adr_number_are_not_ours(repo: Path) -> None:
    put(
        repo,
        {
            "apps/server/src/engine/ids.ts": (
                "// 状态码见 RFC 9110 §15.5.20，ADR 0024 §2、§3，RFC 9110 §15.5.20、§15.5.21\n"
            )
        },
    )
    assert check(repo).returncode == 0

    put(repo, {"apps/server/src/engine/ids.ts": "// RFC 9110 §15.5.20；本地的 §3.1\n"})
    result = check(repo)

    assert result.returncode == 1
    assert "§3.1 没有写明是哪份文档" in result.stderr
    assert "15.5" not in result.stderr


def test_a_space_after_the_section_sign_does_not_hide_a_missing_section(repo: Path) -> None:
    put(repo, {"apps/server/src/engine/ids.ts": "// docs/SEMANTICS.md § 4.9\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "docs/SEMANTICS.md §4.9 指向的章节不存在" in result.stderr


def test_inside_the_numbered_documents_a_bare_section_refers_to_the_document_itself(
    repo: Path,
) -> None:
    put(repo, {"docs/SEMANTICS.md": SEMANTICS + "\n见 §4.1，以及 docs/ARCHITECTURE.md §5.4。\n"})
    assert check(repo).returncode == 0

    put(repo, {"docs/SEMANTICS.md": SEMANTICS + "\n见 §4.9。\n"})
    result = check(repo)

    assert result.returncode == 1
    assert "docs/SEMANTICS.md:" in result.stderr
    assert "§4.9" in result.stderr


def test_the_numbered_documents_write_section_references_with_the_section_sign(
    repo: Path,
) -> None:
    put(repo, {"docs/SEMANTICS.md": SEMANTICS + "\n停止子流程节点（第 4.1 节）。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "第 4.1 节" in result.stderr
    assert "§4.1" in result.stderr


def test_perf_reports_and_documentation_fixtures_are_not_checked(repo: Path) -> None:
    put(
        repo,
        {
            "docs/perf/0.1.0/report.md": "目标 §7.6，`apps/server/gone.ts`，[x](gone.md)\n",
            "apps/web/e2e/docs-fixture/page.md": (
                "见 `apps/server/gone.ts`，docs/SEMANTICS.md §9.9\n"
            ),
        },
    )

    assert check(repo).returncode == 0


def test_section_references_in_generated_code_are_not_checked(
    repo: Path,
) -> None:
    put(repo, {"packages/client/src/generated/types.ts": "// 保存只警告（§1.2）。\n"})

    assert check(repo).returncode == 0
