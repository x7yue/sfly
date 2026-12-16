#!/usr/bin/env python3
"""Python 里没人引用的定义（`pnpm lint:py-unused`，#1124）：跑 vulture，逐条写出位置和怎么改。

vulture 顺着名字找引用，报出没人用的函数、方法、类、变量、属性。有几类结果不是「没人用」。
#1124 核到的每一类各用哪种写法排掉，以及为什么不选另外两种：

- **按名字调用的节点**（`@node` 声明的函数，`testdata/` 下的节点包由 TS 测试、性能项、
  场景文档按节点名调用）：`[tool.vulture]` 的 `ignore_decorators`。不写放行清单——节点包有
  几十个函数，每加一个节点都要记得登记；不在每处写注释——同一批函数是同一个原因。
- **pytest 按名字用的**（夹具按参数名注入，`collect_ignore_glob` 是 pytest 读的变量）：
  夹具用 `ignore_decorators`；参数由下面的「函数参数」规则排掉。不写清单——新增夹具总要
  登记一次，忘了就红；不写注释——每个夹具一行，和装饰器说的是同一件事。
- **框架按名字调用的**（`http.server` 的 `do_PUT`、`socketserver` 的 `block_on_close`、
  mock 的 `side_effect`、按实例调用的 `__call__`）：`ignore_names`。不写清单——这是标准库
  和框架的约定，不是这个仓库里某个函数的决定；不写注释——每一处都要写同样的话。
- **按路径或模式整体加载的数据**（`biome-plugins/fixtures/`、`fixtures/rpcprobe/q*.json`、
  cargo 自动发现的 `agent/tests/*.rs`）：不是 Python 文件，vulture 只扫 `.py`，脚本按扩展名
  枚举，天然不在范围里，不需要配置。
- **故意不调用的**（只给 mypy 看的函数）：定义处写 `# noqa: V103  # 原因`（V103 是 vulture
  对「没人调用的函数」的编号）。不写清单——原因就在代码边上，函数删掉时一起走；不进配置——
  只此一处，进了配置等于给以后所有同名函数开口子。
- **按位置用的字段**（NamedTuple、TypedDict、dataclass 的字段）：脚本按 AST 排掉。不放
  `ignore_names`——它按名字匹配，同名的真死变量会一起放过，字段也多到写不完；不写清单——
  每个字段一行，删字段时容易忘。

- **函数参数**由脚本排掉：参数该不该留取决于调用契约——pytest 按参数名注入夹具，
  signal、argparse 的回调签名是写死的。删掉没人读的参数会把调用方拆掉，这类结论由人来下，
  不由「有没有人引用」来下。

剩下确实没人引用的：删掉。删不掉的（文档里写明的 SDK 公开接口、仓库外的用户代码在用）
写进 `scripts/python_unused_allow.txt`，一行一处，写清谁在用——那个文件由这里检查：
没写原因、名字改过对不上的都会报出来。

扫哪些文件由这里决定：`SKIP_DIRS` 里的目录（装好的依赖、构建产物、别的工作树、缓存）不进
文件列表。不用 vulture 的 `--exclude`：它把没有通配符的模式包成 `*模式*` 匹配绝对路径，
站在工作树（`.cindy-worktrees/<名字>`）里跑时会把整个工作树自己排除掉。

用法：`check_python_unused.py [--directory 目录]`（目录默认仓库顶层，测试用）。
有问题时逐条写出「文件:行: 什么问题「名字」。怎么改」，退出码 1；没有问题时不输出，退出码 0。
"""

from __future__ import annotations

import ast
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import NamedTuple

REPO = Path(__file__).resolve().parents[1]
ALLOW = Path("scripts") / "python_unused_allow.txt"

# 不是仓库里的 Python 源码：装好的依赖、构建产物、别的工作树（跑检查时可以站在其中一个
# 里面）、缓存。vulture 的 --exclude 按绝对路径匹配，站在工作树里时连自己都会被
# `.cindy-worktrees` 匹配掉，所以文件列表由这里给。
SKIP_DIRS = frozenset(
    {
        ".cindy-worktrees",
        ".git",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
        ".venv",
        "__pycache__",
        "build",
        "dist",
        "node_modules",
        "target",
    }
)

# vulture 的问题类别 → 是什么。
WHAT = {
    "attribute": "没人读的属性",
    "class": "没人用的类",
    "function": "没人调用的函数",
    "import": "没人用的 import",
    "method": "没人调用的方法",
    "property": "没人读的属性",
    "variable": "没人读的变量",
}

HOW = (
    f"没人用就删掉；被仓库外的东西按名字用的，写进 {ALLOW} 并写清谁在用；"
    "只给类型检查看的，在定义处写 `# noqa: 原因`"
)

# `path:line: unused function 'name' (60% confidence)`。
FINDING = re.compile(
    r"^(?P<path>.+?):(?P<line>\d+): unused (?P<kind>\w+) '(?P<name>[^']+)' "
    r"\((?P<confidence>\d+)% confidence\)$"
)

# 放行清单的一行：`路径: 名字  # 谁在用它`。
ENTRY = re.compile(r"^(?P<path>[^:#]+):\s*(?P<name>[A-Za-z_]\w*)\s*(?:#\s*(?P<reason>.*))?$")

# 按位置或整体使用的数据形状。
SHAPES = frozenset({"NamedTuple", "TypedDict"})


class Finding(NamedTuple):
    path: str
    line: int
    kind: str
    name: str


class Contracts:
    """vulture 看不见的约定：函数参数、NamedTuple／TypedDict 的字段。

    按文件惰性解析：只有报出了东西的文件才读 AST。"""

    def __init__(self) -> None:
        self._signatures: dict[Path, list[tuple[str, int, int]]] = {}
        self._fields: dict[Path, set[tuple[str, int]]] = {}
        self._loaded: set[Path] = set()

    def explains(self, path: Path, line: int, name: str) -> str | None:
        """这条结果是上面哪条约定解释的；都不是时返回 None。"""
        self._load(path)
        for parameter, first, last in self._signatures.get(path, []):
            if parameter == name and first <= line <= last:
                return "函数参数"
        if (name, line) in self._fields.get(path, set()):
            return "数据形状的字段"
        return None

    def _load(self, path: Path) -> None:
        if path in self._loaded:
            return
        self._loaded.add(path)
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except (OSError, SyntaxError, UnicodeDecodeError):
            return
        signatures: list[tuple[str, int, int]] = []
        fields: set[tuple[str, int]] = set()
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                signatures += _parameters(node)
            elif isinstance(node, ast.ClassDef) and _is_shape(node):
                for statement in node.body:
                    if isinstance(statement, ast.AnnAssign) and isinstance(
                        statement.target, ast.Name
                    ):
                        fields.add((statement.target.id, statement.lineno))
        self._signatures[path] = signatures
        self._fields[path] = fields


def _parameters(node: ast.FunctionDef | ast.AsyncFunctionDef) -> list[tuple[str, int, int]]:
    """函数签名里的参数名，和它们所在的行范围（多行签名时不在 def 那一行）。"""
    arguments = node.args
    names = [
        *(argument.arg for argument in arguments.posonlyargs),
        *(argument.arg for argument in arguments.args),
        *(argument.arg for argument in arguments.kwonlyargs),
        *([arguments.vararg.arg] if arguments.vararg else []),
        *([arguments.kwarg.arg] if arguments.kwarg else []),
    ]
    last = node.body[0].lineno - 1 if node.body else node.lineno
    return [(name, node.lineno, max(node.lineno, last)) for name in names]


def _is_shape(node: ast.ClassDef) -> bool:
    """按位置或整体使用的数据形状：NamedTuple、TypedDict、dataclass。"""
    for base in node.bases:
        name = base.attr if isinstance(base, ast.Attribute) else getattr(base, "id", "")
        if name in SHAPES:
            return True
    for decorator in node.decorator_list:
        target = decorator.func if isinstance(decorator, ast.Call) else decorator
        name = target.attr if isinstance(target, ast.Attribute) else getattr(target, "id", "")
        if name == "dataclass":
            return True
    return False


def python_files(directory: Path) -> list[Path]:
    """仓库里的 Python 源码：跳过 `SKIP_DIRS` 里的目录。"""
    files: list[Path] = []
    for root, dirs, names in os.walk(directory):
        dirs[:] = sorted(name for name in dirs if name not in SKIP_DIRS)
        files += [Path(root) / name for name in sorted(names) if name.endswith(".py")]
    return files


def scan(directory: Path) -> tuple[list[Finding], list[str]]:
    """跑 vulture，返回找到的定义，和认不出类别的行（原样交出去，不丢）。"""
    files = python_files(directory)
    done = subprocess.run(
        [
            sys.executable,
            "-m",
            "vulture",
            "--config",
            str(REPO / "pyproject.toml"),
            *(str(file) for file in files),
        ],
        cwd=directory,
        capture_output=True,
        text=True,
    )
    # 没有问题时 0，有问题时 3；别的退出码（读不了文件、参数不对）原样交出去。
    if done.returncode not in (0, 3):
        sys.stderr.write(done.stdout + done.stderr)
        raise SystemExit(done.returncode)
    findings: list[Finding] = []
    other: list[str] = []
    for line in done.stdout.splitlines():
        match = FINDING.match(line)
        if match is None:
            # 到不了的代码（`unreachable code after ...`）这类，也按原话报出来。
            other.append(f"{line}。删掉到不了的代码")
            continue
        findings.append(
            Finding(
                path=match["path"],
                line=int(match["line"]),
                kind=match["kind"],
                name=match["name"],
            )
        )
    return findings, other


def allowlist_entries(
    text: str, path: str = str(ALLOW)
) -> tuple[list[tuple[str, int, str]], list[str]]:
    """解析放行清单，返回 (路径, 行号, 名字) 和格式问题；每一条都要写原因。"""
    entries: list[tuple[str, int, str]] = []
    problems: list[str] = []
    for number, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = ENTRY.match(line)
        if match is None:
            problems.append(
                f"{path}:{number}: 读不懂这一行。写成 `路径: 名字  # 谁在用它`，"
                "例如 `sdk/python/src/sfly/context.py: exception  # docs 里写明的公开接口`"
            )
            continue
        reason = (match["reason"] or "").strip()
        if not reason:
            problems.append(
                f"{path}:{number}: 放行「{match['name'].strip()}」没有写原因。"
                "在同一行的 # 后面写清谁在用它（文档、别的语言、仓库外的用户代码）"
            )
            continue
        entries.append((match["path"].strip(), number, match["name"].strip()))
    return entries, problems


def run(directory: Path) -> list[str]:
    directory = directory.resolve()
    findings, problems = scan(directory)
    contracts = Contracts()
    findings = [
        finding
        for finding in findings
        if contracts.explains(directory / finding.path, finding.line, finding.name) is None
    ]
    allow_file = directory / ALLOW
    text = allow_file.read_text(encoding="utf-8") if allow_file.exists() else ""
    entries, allow_problems = allowlist_entries(text)
    problems += allow_problems
    allowed = {(path, name) for path, _, name in entries}
    reported = {(finding.path, finding.name) for finding in findings}
    for path, number, name in entries:
        if (path, name) not in reported:
            problems.append(
                f"{ALLOW}:{number}: 放行了 {path} 的「{name}」，但这次没有报出来："
                "名字改了、定义删了，或者已经由装饰器、参数规则排掉。删掉这一行"
            )
    problems += [
        f"{finding.path}:{finding.line}: {WHAT.get(finding.kind, '没人用的定义')}"
        f"「{finding.name}」。{HOW}"
        for finding in findings
        if (finding.path, finding.name) not in allowed
    ]
    return problems


def main(argv: list[str]) -> int:
    directory = REPO
    if argv[:1] == ["--directory"] and len(argv) == 2:
        directory = Path(argv[1]).resolve()
    elif argv:
        sys.stderr.write("用法：check_python_unused.py [--directory 目录]\n")
        return 2
    problems = run(directory)
    for problem in problems:
        print(problem)
    if problems:
        print(
            f"\npython：{len(problems)} 处没人引用的定义"
            "（规则和放行写法见 scripts/check_python_unused.py）"
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
