"""一个节点最多 64 个「Agent」类型的输入：`sfly build` 超过就报错，正好 64 个照常构建。"""

from __future__ import annotations

from pathlib import Path

import pytest
from test_build import PYPROJECT, write_project

from sfly.cli import main

LIMIT = 64
PROBLEM = " 的「Agent」类型的输入超过上限 64 个"


def project_with(root: Path, agents: int, optional: int = 0) -> Path:
    params = [f"a{i}: AgentName" for i in range(agents)]
    params += [f"o{i}: AgentName | None = None" for i in range(optional)]
    module = (
        "from __future__ import annotations\n\nfrom sfly import AgentName, node\n\n\n"
        f"@node\ndef wide({', '.join(params)}) -> dict:\n    return {{}}\n"
    )
    return write_project(root, {"pyproject.toml": PYPROJECT, "src/demo_checks/__init__.py": module})


def test_exactly_the_limit_builds(tmp_path: Path) -> None:
    project = project_with(tmp_path, LIMIT)

    assert main(["build", str(project)]) == 0


def test_one_more_is_an_error_naming_the_node(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = project_with(tmp_path, LIMIT + 1)

    assert main(["build", str(project)]) == 1
    assert "节点 demo_checks.wide" + PROBLEM in capsys.readouterr().err


def test_optional_agent_inputs_count_too(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = project_with(tmp_path, LIMIT - 1, optional=2)

    assert main(["build", str(project)]) == 1
    assert PROBLEM in capsys.readouterr().err
