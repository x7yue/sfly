"""SDK 测试共用的 fixture；桩的实现见 indexes.py（测试里 `from indexes import ...`）。"""

from __future__ import annotations

import builtins
import errno
import signal
import subprocess
import tempfile
import urllib.error
import urllib.request
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest
from fake_control_plane import FakeServer
from indexes import SDK, STD, FakeControlPlane, StaticServer, uv_env, wheelhouse

import sfly.cli.client as client_module


@pytest.fixture(autouse=True)
def _check_untrusted_markers(monkeypatch: pytest.MonkeyPatch) -> None:
    """命令行写出的文本里还有被切开的不可信内容记号时直接报错（#425，`safe_text.seal`）。"""
    monkeypatch.setenv("SFLY_CLI_MARKER_CHECK", "1")


@pytest.fixture(scope="session")
def sfly_wheel(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """从本仓库 sdk/python 构建的 sfly wheel（版本即 `sfly.__version__`）。"""
    out = tmp_path_factory.mktemp("sfly-wheel")
    env = uv_env(out)
    subprocess.run(
        ["uv", "build", "--wheel", "--out-dir", str(out), str(SDK)],
        check=True,
        capture_output=True,
        env=env,
    )
    return next(out.glob("sfly-*.whl"))


@pytest.fixture(scope="session")
def std_wheel(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """从本仓库 std 构建的 sfly-std wheel（控制面的包索引里的 sfly-std）。"""
    out = tmp_path_factory.mktemp("std-wheel")
    subprocess.run(
        ["uv", "build", "--wheel", "--out-dir", str(out), str(STD)],
        check=True,
        capture_output=True,
        env=uv_env(out),
    )
    return next(out.glob("sfly_std-*.whl"))


@pytest.fixture(scope="session")
def pypi_mirror() -> Iterator[StaticServer]:
    """「PyPI 镜像」桩：`<url>/pypi/simple/`。

    有 pytest、ruff、jsonschema、sfly-std 的依赖（psutil）及它们的依赖；
    没有 sfly-std 和 sfly：它们不在 PyPI 上，只在控制面的包索引里。"""
    with tempfile.TemporaryDirectory(prefix="sfly-wheelhouse-") as tmp:
        server = StaticServer()
        server.add_index(
            "/pypi/simple",
            wheelhouse(["pytest", "ruff", "jsonschema", "psutil"], Path(tmp)),
        )
        yield server
        server.close()


@pytest.fixture
def control_plane(
    sfly_wheel: Path, std_wheel: Path, pypi_mirror: StaticServer
) -> Iterator[FakeControlPlane]:
    """配置了 PyPI 镜像（桩）和 Python 下载镜像（不会被访问：测试不下载 Python）的控制面。"""
    from sfly import __version__

    server = StaticServer()
    yield FakeControlPlane(
        server,
        version=__version__,
        pypi_mirror=f"{pypi_mirror.url}/pypi/simple/",
        python_install_mirror=f"{server.url}/github-release/astral-sh/python-build-standalone/",
        wheels=[sfly_wheel, std_wheel],
    )
    server.close()


@pytest.fixture
def short_dir() -> Iterator[Path]:
    """放本地 socket 的短目录（TMPDIR 下）：socket 路径有长度上限（Linux 108 字节，
    macOS 104 字节），`tmp_path` 下的路径会超出。和 `tmp_path` 一样解析掉符号链接（macOS 的
    /var 链接到 /private/var），切换到这里之后 `os.getcwd()` 与它一致。"""
    with tempfile.TemporaryDirectory(prefix="sfly-") as tmp:
        yield Path(tmp).resolve()


@pytest.fixture
def code_dir(tmp_path: Path) -> Path:
    """执行器测试写节点模块的空目录（`tmp_path / "code"`）。"""
    path = tmp_path / "code"
    path.mkdir()
    return path


@pytest.fixture
def server() -> Iterator[FakeServer]:
    fake = FakeServer()
    yield fake
    fake.close()


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, server: FakeServer) -> Path:
    """SFLY_HOME 指到临时目录，控制面地址指到假控制面；清掉会干扰的环境变量。"""
    root = tmp_path / "sfly-home"
    monkeypatch.setenv("SFLY_HOME", str(root))
    monkeypatch.setenv("SFLY_SERVER", server.url)
    for name in ("SFLY_API_TOKEN", "SFLY_CONTROL_PLANE_URL"):
        monkeypatch.delenv(name, raising=False)
    return root


@pytest.fixture
def unreachable(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """端口 1 上的地址（测试里当作「那里什么都没有」）立刻连不上，记下发往哪里。提示只看地址，
    不用真去连：内网地址要等满连接超时（一个 30 秒），域名要查 DNS。其它地址（假控制面）照常连。"""
    opened: list[str] = []
    real_open = client_module._OPENER.open

    def open_(request: urllib.request.Request, timeout: float) -> Any:
        if urlsplit(request.full_url).port != 1:
            return real_open(request, timeout=timeout)
        opened.append(request.full_url)
        raise urllib.error.URLError(
            ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")
        )

    monkeypatch.setattr(client_module._OPENER, "open", open_)
    return opened


@pytest.fixture
def sigterm_after(monkeypatch: pytest.MonkeyPatch) -> Callable[[Any, str], None]:
    """`sigterm_after(对象, 名称)`：之后调用 `对象.名称(...)` 时，在它返回之后、调用方拿到结果之前
    「收到 SIGTERM」：调用执行器装的处理函数（`sfly.context.on_sigterm`），和真实的信号落在这里
    一样。用来检查拿到资源（文件描述符、临时文件、子进程）和登记好清理之间被取消时不留下东西。"""
    from sfly.context import on_sigterm

    def patch(owner: Any, name: str) -> None:
        # 模块里没有定义的名字（例如 `open`）取内置的。
        real = getattr(owner, name, None) or getattr(builtins, name)

        def wrapper(*args: Any, **kwargs: Any) -> Any:
            result = real(*args, **kwargs)
            on_sigterm(signal.SIGTERM, None)
            return result

        monkeypatch.setattr(owner, name, wrapper, raising=False)

    return patch


class TerminalFile:
    """登录提示的输出文件：用例读它。"""

    def __init__(self, path: Path) -> None:
        self.path = path

    def read(self) -> str:
        return self.path.read_text(encoding="utf-8")


@pytest.fixture(autouse=True)
def terminal(
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> TerminalFile:
    """登录提示的输出指到临时文件；文件不放在用例自己的 `tmp_path` 里，
    免得影响对那个目录内容的断言。"""
    path = tmp_path_factory.mktemp("terminal") / "tty"
    path.write_text("", encoding="utf-8")
    monkeypatch.setattr("sfly.cli.login.TERMINAL", str(path))
    return TerminalFile(path)
