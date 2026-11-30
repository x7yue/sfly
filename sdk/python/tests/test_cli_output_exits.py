"""命令行写到终端的东西都经 `output.py` 的写出函数（#425）：别的模块直接 `print`、
直接写 stdout/stderr 的话，不可信内容的记号不会换成标记，数据里的 `⟦⟧` 也不会转义。
这里扫描 `sfly/cli` 的源码。"""

from __future__ import annotations

import re
from pathlib import Path

CLI = Path(__file__).resolve().parents[1] / "src" / "sfly" / "cli"

#: 可以直接输出的模块 → 为什么。
ALLOWED = {
    "output.py": "写出函数本身",
    "debug.py": "sfly debug 在本机跑节点，打印的是本机节点进程的日志和结果，不读控制面，不加标记",
    "scan.py": "节点代码扫描的子进程：stdout 是给父进程读的 JSON，stderr 是本机导入节点代码的报错",
}

DIRECT = re.compile(
    r"(?<![\w.])print\(|\bsys\.(?:stdout|stderr)\.(?:write|buffer)\b|\bstd(?:out|err)\.write\(|"
    r"\bbuffer\.write\(|\bos\.write\("
)


def test_only_the_output_module_writes_to_the_terminal() -> None:
    found = [
        f"{path.relative_to(CLI)}:{number}: {line.strip()}"
        for path in sorted(CLI.rglob("*.py"))
        if path.relative_to(CLI).as_posix() not in ALLOWED
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1)
        if DIRECT.search(line) and not line.lstrip().startswith("#")
    ]
    assert found == [], "改用 sfly.cli.output 的 write / write_json / write_bytes"


def test_the_allowed_modules_exist() -> None:
    for name in ALLOWED:
        assert (CLI / name).is_file(), name
