"""没人用的文件、依赖和多余的导出的检查（scripts/check_knip.py，#431）：
在临时的小项目上真跑 knip。"""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check_knip.py"
spec = importlib.util.spec_from_file_location("check_knip", SCRIPT)
assert spec is not None and spec.loader is not None
check_knip = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_knip)


@pytest.fixture(autouse=True)
def knip_installed() -> None:
    """knip 装在根目录的 devDependencies 里。py 作业只装 Python 依赖，没有它时跳过；
    CI 的 ts 作业两种依赖都装了，设 SFLY_REQUIRE_KNIP=1 跑这些用例：没有 knip 时失败，不跳过。"""
    if (check_knip.REPO / "node_modules" / ".bin" / "knip").exists():
        return
    if os.environ.get("SFLY_REQUIRE_KNIP") == "1":
        pytest.fail("SFLY_REQUIRE_KNIP=1 但没有 knip：先 pnpm install")
    pytest.skip("需要先 pnpm install（knip 在根目录的 devDependencies 里）")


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
	"entry": [
		// 入口。
		"src/index.ts",
		// 按目录动态加载：main.ts 读 src/ 下的文件。
		"src/loaded.ts"
	]
}
"""
    assert check_knip.run(project(tmp_path, config)) == []
    assert check_knip.main(["--directory", str(tmp_path)]) == 0


def test_an_unused_dependency_names_the_package(tmp_path: Path) -> None:
    root = project(tmp_path, SINGLE_ENTRY)
    package = json.loads((root / "package.json").read_text())
    (root / "package.json").write_text(json.dumps({**package, "dependencies": {"left-pad": "1"}}))

    [problem] = check_knip.run(root)
    assert problem.startswith("package.json:1:")
    assert "依赖没有被用到「left-pad」。从 package.json 删掉" in problem


# src/loaded.ts 登记成入口（带原因）；src/index.ts 是 package.json 的 main，本来就是入口。
SINGLE_ENTRY = '{\n\t// 按目录动态加载\n\t"entry": ["src/loaded.ts"]\n}\n'
REASON_MISSING = "没有写原因。在它紧挨着的上一行写 // 注释（不能是空的）"


@pytest.mark.parametrize(
    ("config", "line"),
    [
        # 没有任何注释的单行配置。
        ('{\n\t"entry": ["src/index.ts", "src/loaded.ts"]\n}\n', 2),
        # 只写了空的 //。
        ('{\n\t//\n\t"entry": ["src/index.ts", "src/loaded.ts"]\n}\n', 3),
        # 追加到只解释原来那一项的多行数组里。
        (
            '{\n\t"entry": [\n\t\t// 入口\n\t\t"src/index.ts",\n\t\t"src/loaded.ts"\n\t]\n}\n',
            5,
        ),
    ],
    ids=["no-comment", "empty-comment", "appended-to-array"],
)
def test_an_exemption_without_its_own_reason_fails_and_says_where(
    tmp_path: Path, config: str, line: int
) -> None:
    root = project(tmp_path, config)

    problems = check_knip.run(root)
    assert any(
        p.startswith(f"knip.jsonc:{line}:") and '"src/loaded.ts"' in p and REASON_MISSING in p
        for p in problems
    ), problems
    assert check_knip.main(["--directory", str(root)]) == 1


@pytest.mark.parametrize(
    "config",
    [
        # 只有一项、和括号同一行：属性名上一行的注释说的就是它。
        '{\n\t// 按目录动态加载\n\t"entry": ["src/loaded.ts"]\n}\n',
        # 多行数组：每项各一行注释（块注释也算）。
        '{\n\t"entry": [\n\t\t// 入口\n\t\t"src/index.ts",\n'
        '\t\t/* main.ts 按目录加载 */\n\t\t"src/loaded.ts"\n\t]\n}\n',
    ],
    ids=["single-item", "one-comment-each"],
)
def test_an_exemption_with_its_own_reason_passes(tmp_path: Path, config: str) -> None:
    assert check_knip.run(project(tmp_path, config)) == []


def test_rules_turned_off_need_a_reason_each_and_error_does_not() -> None:
    text = '{\n\t"rules": {\n\t\t// 第二部分打开\n\t\t"exports": "off",\n\t\t"types": "off",\n'
    text += '\t\t"files": "error"\n\t}\n}\n'

    [problem] = check_knip.exemption_problems(text)
    assert problem.startswith('knip.jsonc:5:3: 放行的 rules 项 "types" 没有写原因')


def test_an_imported_optional_peer_dependency_is_told_to_fix_the_declaration(
    tmp_path: Path,
) -> None:
    # knip 6.49 报的 optionalPeerDependencies 是「被引用了的可选 peer 依赖」：
    # 包是用到了的，不能叫人删掉。
    root = project(tmp_path, SINGLE_ENTRY)
    package = json.loads((root / "package.json").read_text())
    package["peerDependencies"] = {"left-pad": "1"}
    package["peerDependenciesMeta"] = {"left-pad": {"optional": True}}
    (root / "package.json").write_text(json.dumps(package))
    (root / "src" / "index.ts").write_text(
        'import pad from "left-pad";\nimport { used } from "./used.js";\nconsole.log(pad, used);\n'
    )

    [problem] = check_knip.run(root)
    assert problem.startswith("package.json:1:")
    assert "代码用到了只声明成可选 peer 依赖的包「left-pad」" in problem
    assert "按实际用法改声明" in problem and "移到 dependencies" in problem
    assert "删掉" not in problem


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
