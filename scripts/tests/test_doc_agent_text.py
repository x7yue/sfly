"""AGENTS.md「Agent skills」的列表和代码里写的 biome 规则名（scripts/check_doc_references.py）。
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
add_skill, check, put = base.add_skill, base.check, base.put


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    root: Path = base.make_repo(tmp_path)
    return root


# —— AGENTS.md 的 skill 列表 ——


def test_a_skill_listed_in_agents_md_that_exists_passes(repo: Path) -> None:
    add_skill(repo, "alpha")
    put(repo, {"AGENTS.md": "# 规则\n\n## Agent skills\n\n- `alpha`: 什么时候用它。\n"})

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_skill_listed_in_agents_md_that_has_no_directory_fails(repo: Path) -> None:
    put(repo, {"AGENTS.md": "# 规则\n\n## Agent skills\n\n- `gone`: 什么时候用它。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "AGENTS.md:5: AGENTS.md 列的 skill gone 在 .agents/skills/ 里不存在" in result.stderr


def test_a_skill_directory_that_agents_md_does_not_list_fails(repo: Path) -> None:
    add_skill(repo, "beta")
    put(repo, {"AGENTS.md": "# 规则\n\n## Agent skills\n\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "AGENTS.md:3: .agents/skills/beta 不在 AGENTS.md 的 skill 列表里" in result.stderr
    assert "- `beta`: <什么时候用它>" in result.stderr


def test_a_bullet_before_the_agent_skills_heading_is_not_a_skill(repo: Path) -> None:
    put(repo, {"AGENTS.md": "# 规则\n\n- `gone`: 这一条不在 skill 那一节。\n"})

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_bullet_under_a_third_level_heading_is_not_a_skill(repo: Path) -> None:
    add_skill(repo, "alpha")
    put(
        repo,
        {
            "AGENTS.md": "# 规则\n\n## Agent skills\n\n- `alpha`: 什么时候用它。\n\n"
            "### Issue tracker\n\n- `roadmap`: 这一条不是 skill。\n"
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_bullet_after_the_next_level_two_heading_is_not_a_skill(repo: Path) -> None:
    add_skill(repo, "alpha")
    put(
        repo,
        {
            "AGENTS.md": "# 规则\n\n## Agent skills\n\n- `alpha`: 什么时候用它。\n\n"
            "## 别的\n\n- `gone`: 这一条不是 skill。\n"
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "bullet",
    [
        "  - `alpha`: 缩进两个空格。",  # 缩进
        "* `alpha` — 用破折号。",  # 星号列表项、破折号分隔
        "- `alpha`：全角冒号。",
        "- `my_skill`: 名字里有下划线。",  # 名字的字符不加限制
    ],
)
def test_the_list_item_format_is_read_loosely(repo: Path, bullet: str) -> None:
    name = "my_skill" if "my_skill" in bullet else "alpha"
    add_skill(repo, name)
    put(repo, {"AGENTS.md": f"# 规则\n\n## Agent skills\n\n{bullet}\n"})

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_hash_line_inside_a_code_block_does_not_end_the_section(repo: Path) -> None:
    add_skill(repo, "alpha")
    put(
        repo,
        {
            "AGENTS.md": "# 规则\n\n## Agent skills\n\n```bash\n# 建软链\nln -s x y\n```\n\n"
            "- `alpha`: 什么时候用它。\n"
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_skill_listed_twice_fails(repo: Path) -> None:
    add_skill(repo, "alpha")
    put(
        repo,
        {
            "AGENTS.md": "# 规则\n\n## Agent skills\n\n"
            "- `alpha`: 什么时候用它。\n- `alpha`: 又写了一遍。\n"
        },
    )

    result = check(repo)

    assert result.returncode == 1
    assert "AGENTS.md:6: AGENTS.md 把 skill alpha 列了两遍（第一次在第 5 行）" in result.stderr


# —— 代码和文档里写的 biome 规则名 ——


def test_a_biome_rule_that_has_a_grit_file_passes(repo: Path) -> None:
    put(
        repo,
        {
            "biome-plugins/no-direct-output.grit": "language js\n",
            "apps/server/src/util/out.ts": "// biome-ignore lint/plugin/no-direct-output: 出口\n",
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_biome_rule_that_was_renamed_fails_with_file_and_line(repo: Path) -> None:
    put(
        repo,
        {
            "biome-plugins/e2e-fixed-wait.grit": "language js\n",
            "apps/web/e2e/runs.spec.ts": "// biome-ignore lint/plugin/e2e-fixed-waited: 等动画\n",
        },
    )

    result = check(repo)

    assert result.returncode == 1
    assert (
        "apps/web/e2e/runs.spec.ts:1: 这里写的 biome 规则 e2e-fixed-waited 不存在" in result.stderr
    )
    assert "biome-plugins/e2e-fixed-waited.grit" in result.stderr


@pytest.mark.parametrize("name", ["my_rule", "NoDirectOutput"])
def test_a_rule_name_with_underscores_or_capitals_is_read_whole(repo: Path, name: str) -> None:
    put(
        repo,
        {
            f"biome-plugins/{name}.grit": "language js\n",
            "apps/server/src/util/out.ts": f"// biome-ignore lint/plugin/{name}: 原因\n",
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_biome_rule_named_in_a_document_is_checked_too(repo: Path) -> None:
    put(
        repo,
        {
            "docs/guide/quickstart.md": "# 快速开始\n\n"
            "上一行写 `// biome-ignore lint/plugin/gone-rule: <原因>`。\n"
        },
    )

    result = check(repo)

    assert result.returncode == 1
    assert "docs/guide/quickstart.md:3: 这里写的 biome 规则 gone-rule 不存在" in result.stderr


def test_a_biome_rule_in_a_history_document_is_not_checked(repo: Path) -> None:
    # 已接受的 ADR 是当时的决定记录，旧名照旧保留。
    put(repo, {"docs/adr/0001-x.md": "# 0001\n\n`// biome-ignore lint/plugin/old-name: 原因`\n"})

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_skill_problem_cannot_be_allowed(repo: Path) -> None:
    # 放行名单只管文档引用：skill 和 biome 规则名的问题必须改掉。
    put(
        repo,
        {
            "AGENTS.md": "# 规则\n\n## Agent skills\n\n- `gone`: 什么时候用它。\n",
            "scripts/doc-references.allow": "AGENTS.md | gone | 想放行也不行\n",
        },
    )

    result = check(repo)

    assert result.returncode == 1
    assert "AGENTS.md 列的 skill gone 在 .agents/skills/ 里不存在" in result.stderr
    assert "放行行 gone（AGENTS.md）不生效" in result.stderr
    assert "已经没有了" not in result.stderr


def test_a_removed_biome_rule_cannot_be_allowed(repo: Path) -> None:
    put(
        repo,
        {
            "apps/server/src/util/out.ts": "// biome-ignore lint/plugin/gone-rule: 原因\n",
            "scripts/doc-references.allow": (
                "apps/server/src/util/out.ts | gone-rule | 想放行也不行\n"
            ),
        },
    )

    result = check(repo)

    assert result.returncode == 1
    assert "这里写的 biome 规则 gone-rule 不存在" in result.stderr
    assert "放行行 gone-rule（apps/server/src/util/out.ts）不生效" in result.stderr


def test_a_rule_name_followed_by_the_grit_suffix_is_read_without_it(repo: Path) -> None:
    put(
        repo,
        {
            "biome-plugins/no-direct-output.grit": "language js\n",
            "docs/guide/quickstart.md": "# 快速开始\n\n"
            "规则文件是 `biome-plugins/no-direct-output.grit`，注释里写 "
            "`// biome-ignore lint/plugin/no-direct-output: 出口`。\n",
        },
    )

    assert check(repo).returncode == 0


def test_a_rule_name_ending_in_grit_still_reports_the_real_name(repo: Path) -> None:
    put(
        repo,
        {
            "biome-plugins/e2e-fixed-wait.grit": "language js\n",
            "apps/web/e2e/runs.spec.ts": "// biome-ignore lint/plugin/e2e-fixed-waited.grit: 等\n",
        },
    )

    result = check(repo)

    assert result.returncode == 1
    assert "这里写的 biome 规则 e2e-fixed-waited 不存在" in result.stderr
    assert "引用里只写规则名，不写 .grit 后缀" in result.stderr


def test_a_rule_name_followed_by_a_full_stop_is_not_reported(repo: Path) -> None:
    put(
        repo,
        {
            "biome-plugins/no-direct-output.grit": "language js\n",
            "docs/guide/quickstart.md": "# 快速开始\n\n出口只有 `lint/plugin/no-direct-output`.\n",
        },
    )

    assert check(repo).returncode == 0
