"""aeval/docker.py：命令失败时带出真正的原因；CI 里构建镜像遇到网络错误时再试（#832、#961）。

重试的测试在 PATH 前面放一个假的 docker：按顺序写出给定的报错（真的 docker build 的输出），
记下被调了几次，用完之后成功。等待间隔设成 0，测试不用等。
"""

from __future__ import annotations

import os
import stat
import subprocess
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
from aeval import docker as d
from aeval.env import RETRY_SCRIPT

FIXTURES = Path(__file__).parent / "fixtures"
# 真的 docker build 的输出：评测工作台镜像构建时 npm 连不上源（连接被重置）。
NPM_ECONNRESET = (FIXTURES / "docker-build-npm-econnreset.txt").read_text()
NPM_404 = """#6 [3/3] RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@9.9.9"
#6 1.20 npm error code ETARGET
#6 1.20 npm error notarget No matching version found for @earendil-works/pi-coding-agent@9.9.9.
#6 1.21 npm error code E404
#6 1.21 npm error 404 Not Found - GET https://registry.npmjs.org/@earendil-works%2fpi-coding-agent
#6 ERROR: process "/bin/sh -c npm install -g" did not complete successfully: exit code: 1
------
Dockerfile:20
ERROR: failed to build: failed to solve: process "/bin/sh -c npm install -g" did not complete …
"""


def test_a_failed_build_reports_the_whole_failed_step() -> None:
    # 只留最后 15 行时，摘要里只剩「A complete log … can be found in」，npm 的错误代码被截掉了。
    assert "ECONNRESET" not in "\n".join(NPM_ECONNRESET.strip().splitlines()[-15:])
    reason = "\n".join(d.failure_reason(NPM_ECONNRESET))
    assert "#6 70.34 npm error code ECONNRESET" in reason
    assert "reason: socket hang up" in reason
    assert reason.splitlines()[0].startswith("#6 [3/3] RUN npm install")
    # 出错的位置和 docker 最后那句也在。
    assert "Dockerfile:20" in reason
    assert reason.splitlines()[-1].startswith("ERROR: failed to build")
    # 别的步骤（apt、加载 Dockerfile）不带。
    assert "#5 " not in reason and "#1 " not in reason


def test_after_retries_only_the_last_build_is_reported() -> None:
    first = NPM_ECONNRESET.replace(
        "70.34 npm error code ECONNRESET", "70.34 npm error code EAI_AGAIN"
    )
    reason = "\n".join(d.failure_reason(first + NPM_404))
    assert "E404" in reason
    assert "EAI_AGAIN" not in reason and "ECONNRESET" not in reason


def test_other_commands_keep_the_end_of_the_output() -> None:
    output = "\n".join(f"line {i}" for i in range(40))
    assert d.failure_reason(output) == [f"line {i}" for i in range(25, 40)]


def fake_docker(tmp_path: Path, failures: list[str]) -> Path:
    """PATH 里的假 docker：第 i 次调用写出 failures[i] 并退出 1，用完之后成功。返回记次数的文件。"""
    calls = tmp_path / "calls"
    for i, text in enumerate(failures):
        (tmp_path / f"fail{i + 1}").write_text(text)
    script = tmp_path / "bin" / "docker"
    script.parent.mkdir()
    script.write_text(
        "#!/usr/bin/env bash\n"
        f'n=$(( $(cat "{calls}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "{calls}"\n'
        f'if [ -f "{tmp_path}/fail$n" ]; then cat "{tmp_path}/fail$n" >&2; exit 1; fi\n'
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return calls


@pytest.fixture
def in_ci(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("PATH", f"{tmp_path / 'bin'}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("RETRY_DELAY", "0")


@pytest.mark.usefixtures("in_ci")
def test_in_ci_a_network_error_while_building_is_retried(tmp_path: Path) -> None:
    calls = fake_docker(tmp_path, [NPM_ECONNRESET, NPM_ECONNRESET])
    result = d.docker("build", "-t", "x", ".", retry=RETRY_SCRIPT)
    assert result.returncode == 0
    assert calls.read_text().strip() == "3"


@pytest.mark.usefixtures("in_ci")
def test_in_ci_a_missing_package_fails_at_once_with_the_reason(tmp_path: Path) -> None:
    calls = fake_docker(tmp_path, [NPM_404])
    with pytest.raises(d.DockerError, match="npm error 404 Not Found"):
        d.docker("build", "-t", "x", ".", retry=RETRY_SCRIPT)
    assert calls.read_text().strip() == "1"


@pytest.mark.usefixtures("in_ci")
def test_in_ci_giving_up_reports_the_last_reason(tmp_path: Path) -> None:
    calls = fake_docker(tmp_path, [NPM_ECONNRESET] * 9)
    with pytest.raises(d.DockerError, match="npm error code ECONNRESET"):
        d.docker("build", "-t", "x", ".", retry=RETRY_SCRIPT)
    assert calls.read_text().strip() == "4"


def test_outside_ci_the_build_runs_once(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    seen: list[list[str]] = []

    def run(argv: list[str], **_: Any) -> subprocess.CompletedProcess[str]:
        seen.append(argv)
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(subprocess, "run", run)
    d.docker("build", "-t", "x", ".", retry=RETRY_SCRIPT)
    d.docker("inspect", "x")
    assert seen == [["docker", "build", "-t", "x", "."], ["docker", "inspect", "x"]]


def test_in_ci_only_commands_marked_retry_go_through_retry_sh(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    seen: list[list[str]] = []

    def run(argv: list[str], **_: Any) -> subprocess.CompletedProcess[str]:
        seen.append(argv)
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(subprocess, "run", run)
    d.docker("build", "-t", "x", ".", retry=RETRY_SCRIPT)
    d.docker("inspect", "x")
    assert seen == [
        ["bash", str(RETRY_SCRIPT), "docker", "build", "-t", "x", "."],
        ["docker", "inspect", "x"],
    ]
    assert RETRY_SCRIPT.is_file()


def test_in_ci_a_missing_retry_script_is_an_error_not_a_single_run(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setattr(subprocess, "run", lambda *_, **__: pytest.fail("不该运行 docker"))
    missing = tmp_path / "scripts" / "retry.sh"
    with pytest.raises(d.DockerError, match=f"要经 {missing} 重试，这个文件不存在"):
        d.docker("build", "-t", "x", ".", retry=missing)


def test_every_aeval_module_loads_where_the_package_is_mounted_alone() -> None:
    # 验收和冒烟把评测目录单独挂进容器（/aeval，见 acceptance/accept.sh），上面没有仓库：
    # 模块在 import 时不能去够仓库里的文件（往上数几层会 IndexError）。
    # 按挂进去的位置当 __file__ 执行每个模块的顶层，`__main__.py` 除外（它的顶层就是运行命令）。
    package = Path(d.__file__).parent
    for module in sorted(set(package.glob("*.py")) - {package / "__main__.py"}):
        # dataclass 要在 sys.modules 里找到自己的模块。
        mounted = ModuleType(f"aeval_mounted_{module.stem}")
        mounted.__file__ = f"/aeval/aeval/{module.name}"
        sys.modules[mounted.__name__] = mounted
        try:
            exec(compile(module.read_text(), mounted.__file__, "exec"), mounted.__dict__)
        finally:
            del sys.modules[mounted.__name__]
