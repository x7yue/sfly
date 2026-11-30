"""没人用的文件、依赖和多余的导出的检查（scripts/check_knip.py，#431）：
在临时的小项目上真跑 knip。"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check_knip.py"
spec = importlib.util.spec_from_file_location("check_knip", SCRIPT)
assert spec is not None and spec.loader is not None
check_knip = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_knip)

pytestmark = pytest.mark.skipif(
    not (check_knip.REPO / "node_modules" / ".bin" / "knip").exists(),
    reason="需要先 pnpm install（knip 在根目录的 devDependencies 里）",
)


def project(root: Path, config: str | None = None) -> Path:
    """一个小项目：入口 src/index.ts 用到 src/used.ts；
    src/loaded.ts 没有被 import（像按目录动态加载的文件）。"""
    (root / "src").mkdir()
    (root / "package.json").write_text(
        json.dumps({"name": "demo", "private": True, "type": "module", "main": "src/index.ts"})
    )
    (root / "src" / "index.ts").write_text(
        'import { used } from "./used.js";\nconsole.log(used);\n'
    )
    (root / "src" / "used.ts").write_text("export const used = 1;\n")
    (root / "src" / "loaded.ts").write_text("export const loaded = 2;\n")
    if config is not None:
        (root / "knip.jsonc").write_text(config)
    return root


def test_an_unused_file_is_reported_with_where_and_how_to_fix(tmp_path: Path) -> None:
    problems = check_knip.run(project(tmp_path))

    assert problems == [
        "src/loaded.ts:1:1: 没有被任何入口用到的文件。确实没人用就删掉；被别的程序拿去用"
        "（Dockerfile、脚本、按目录动态 import）的，"
        "写进 knip.jsonc 那个包的 entry，上一行注释写明谁在用"
    ]
    assert check_knip.main(["--directory", str(tmp_path)]) == 1


def test_a_file_registered_as_an_entry_with_a_reason_is_not_reported(tmp_path: Path) -> None:
    config = """{
	// 按目录动态加载：main.ts 读 src/ 下的文件。
	"entry": ["src/index.ts", "src/loaded.ts"]
}
"""
    assert check_knip.run(project(tmp_path, config)) == []
    assert check_knip.main(["--directory", str(tmp_path)]) == 0


def test_an_unused_dependency_names_the_package(tmp_path: Path) -> None:
    root = project(tmp_path, '{\n\t// 动态加载\n\t"entry": ["src/index.ts", "src/loaded.ts"]\n}\n')
    package = json.loads((root / "package.json").read_text())
    (root / "package.json").write_text(json.dumps({**package, "dependencies": {"left-pad": "1"}}))

    [problem] = check_knip.run(root)
    assert problem.startswith("package.json:1:")
    assert "依赖没有被用到「left-pad」。从 package.json 删掉" in problem


def test_an_exemption_needs_a_reason_on_the_line_above() -> None:
    text = '{\n\t"ignoreBinaries": ["uv"],\n\t// 系统命令\n\t"ignoreDependencies": ["x"]\n}\n'

    [problem] = check_knip.exemption_problems(text)
    assert problem.startswith(
        "knip.jsonc:2:1: 放行的 ignoreBinaries 没有写原因。在它上一行写 // 注释"
    )


def test_the_repository_config_gives_every_exemption_a_reason() -> None:
    text = (check_knip.REPO / "knip.jsonc").read_text(encoding="utf-8")
    assert check_knip.exemption_problems(text) == []


def test_duplicate_exports_list_every_name() -> None:
    report = {
        "issues": [
            {
                "file": "src/geometry.ts",
                "duplicates": [
                    [{"name": "A", "line": 3, "col": 14}, {"name": "B", "line": 5, "col": 14}]
                ],
            }
        ]
    }
    assert check_knip.report_problems(report) == [
        "src/geometry.ts:3:14: 同一个值有几个导出名「A、B」。只留一个名字，用的地方都改成它"
    ]
