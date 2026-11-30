"""输入名、输出名叫 `__proto__`（#917）：build、dev 都报错；叫 `constructor`、`toString` 照常。

`__proto__` 是 JavaScript 里对象原型的名字：控制面和控制台按名字取值、赋值都会出错，
控制面发布时也拒绝。
"""

from __future__ import annotations

from pathlib import Path

import pytest
from test_build import PYPROJECT, build, nodes_by_name, read_metadata, write_project

from sfly.cli import main

HEADER = "from __future__ import annotations\n\n"
RESERVED = (
    "名 __proto__ 不能用：它是 JavaScript 里对象原型的名字，"
    "控制面按名字取值、赋值都会出错。换一个名字"
)


def project_with(root: Path, module: str) -> Path:
    return write_project(
        root, {"pyproject.toml": PYPROJECT, "src/demo_checks/__init__.py": HEADER + module}
    )


@pytest.mark.parametrize(
    ("module", "problem"),
    [
        (
            "from sfly import node\n\n@node\ndef ping(__proto__: str) -> dict:\n    return {}\n",
            "节点 demo_checks.ping 的参数 __proto__：输入" + RESERVED,
        ),
        (
            "from sfly import node\n\n"
            '@node(outputs={"__proto__": str})\ndef ping(host: str) -> dict:\n    return {}\n',
            "节点 demo_checks.ping 的输出 __proto__：输出" + RESERVED,
        ),
        (
            "from sfly import node\n\n"
            '@node(outputs=["ok", "__proto__"])\ndef ping(host: str) -> dict:\n    return {}\n',
            "节点 demo_checks.ping 的输出 __proto__：输出" + RESERVED,
        ),
        (
            "from typing import TypedDict\n\nfrom sfly import node\n\n\n"
            "class Out(TypedDict):\n    __proto__: str\n\n\n"
            "@node\ndef ping(host: str) -> Out:\n    return {'__proto__': host}\n",
            "节点 demo_checks.ping 的输出 __proto__：输出" + RESERVED,
        ),
    ],
)
def test_proto_as_an_input_or_output_name_is_an_error_in_build_and_dev(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], module: str, problem: str
) -> None:
    project = project_with(tmp_path, module)

    assert main(["build", str(project)]) == 1
    assert problem in capsys.readouterr().err
    assert not (project / "dist").exists()
    assert main(["dev", str(project), "--socket", str(tmp_path / "no-agent.sock")]) == 1
    assert problem in capsys.readouterr().err


def test_constructor_and_tostring_are_ordinary_input_and_output_names(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    module = (
        "from sfly import node\n\n"
        '@node(outputs={"constructor": str, "toString": str})\n'
        "def ping(constructor: str, toString: int = 1) -> dict:\n    return {}\n"
    )
    meta = read_metadata(build(project_with(tmp_path, module), capsys))

    ping = nodes_by_name(meta)["ping"]
    assert list(ping["inputs"]["properties"]) == ["constructor", "toString"]
    assert list(ping["outputs"]["properties"]) == ["constructor", "toString"]
