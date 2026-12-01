"""scripts/retry.sh：能恢复的错误再试，确定的失败马上报出来（#961、#832）。

retry.sh 自己的说明（`::error::`、`::warning::`）写在标准输出，被包的命令的报错在标准错误。

用真的 curl 下载本机的一个假服务：它按顺序回给定的状态码，记下收到了几次请求。
curl 的写法和 CI 里一样（`curl -fsSL --retry …`，见 .github/actions/setup-protoc），
所以判断的是 curl 实际写进标准错误的那句话。等待间隔设成 0，测试不用等。
"""

from __future__ import annotations

import http.server
import os
import shutil
import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest
from serving import serve_in_background, stop_server

ROOT = Path(__file__).resolve().parents[2]
RETRY = ROOT / "scripts" / "retry.sh"
BODY = b"protoc"


class Answers:
    """依次回的状态码；用完之后都回 200。"""

    def __init__(self) -> None:
        self.statuses: list[int] = []
        self.requests = 0


@pytest.fixture
def answers() -> Iterator[tuple[Answers, str]]:
    state = Answers()

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            state.requests += 1
            status = state.statuses.pop(0) if state.statuses else 200
            body = BODY if status == 200 else b"no"
            self.send_response(status)
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_: object) -> None:
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    serve_in_background(server)
    try:
        yield state, f"http://127.0.0.1:{server.server_address[1]}/protoc.zip"
    finally:
        stop_server(server)


def download(url: str, out: Path) -> subprocess.CompletedProcess[str]:
    """和 setup-protoc 同样的写法，经 retry.sh 下载；最多试 4 次，不等。"""
    curl = shutil.which("curl")
    assert curl is not None, "没有 curl"
    return subprocess.run(
        ["bash", str(RETRY), curl, "-fsSL", "--retry", "6", "--retry-delay", "0"]
        + ["-o", str(out), url],
        capture_output=True,
        text=True,
        env={**os.environ, "RETRY_ATTEMPTS": "4", "RETRY_DELAY": "0"},
        timeout=60,
    )


def test_github_618_is_retried_and_the_download_then_succeeds(
    answers: tuple[Answers, str], tmp_path: Path
) -> None:
    # GitHub 的 618：Release 附件跳转到的签名地址过期了（jwt:expired）。
    # curl 自己不重试它，retry.sh 重跑整条命令。
    state, url = answers
    state.statuses = [618, 618]
    out = tmp_path / "protoc.zip"
    result = download(url, out)
    assert result.returncode == 0, result.stderr
    assert "returned error: 618" in result.stderr
    assert state.requests == 3
    assert out.read_bytes() == BODY


@pytest.mark.parametrize("status", [404, 403])
def test_a_definite_failure_is_not_retried(
    answers: tuple[Answers, str], tmp_path: Path, status: int
) -> None:
    state, url = answers
    state.statuses = [status]
    result = download(url, tmp_path / "protoc.zip")
    assert result.returncode == 22, result.stderr
    assert f"returned error: {status}" in result.stderr
    assert "确定的失败" in result.stdout
    assert state.requests == 1


def test_a_server_error_is_still_retried(answers: tuple[Answers, str], tmp_path: Path) -> None:
    # 原来就能恢复的错误不受影响（这里是 curl 自己的 --retry 先接住了）。
    state, url = answers
    state.statuses = [502]
    out = tmp_path / "protoc.zip"
    result = download(url, out)
    assert result.returncode == 0, result.stderr
    assert out.read_bytes() == BODY


def test_618_keeps_failing_gives_up_after_the_attempts(
    answers: tuple[Answers, str], tmp_path: Path
) -> None:
    state, url = answers
    state.statuses = [618] * 10
    result = download(url, tmp_path / "protoc.zip")
    assert result.returncode == 22, result.stderr
    assert "试了 4 次都失败" in result.stdout
    assert state.requests == 4


def run_failing(tmp_path: Path, stderr: str) -> tuple[subprocess.CompletedProcess[str], int]:
    """经 retry.sh 跑一条第一次失败（标准错误写 stderr）、之后成功的命令；返回结果和跑了几次。"""
    calls = tmp_path / "calls"
    (tmp_path / "stderr").write_text(stderr)
    script = (
        f'n=$(( $(cat "{calls}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "{calls}"; '
        f'[ "$n" -gt 1 ] || {{ cat "{tmp_path / "stderr"}" >&2; exit 1; }}'
    )
    result = subprocess.run(
        ["bash", str(RETRY), "bash", "-c", script],
        capture_output=True,
        text=True,
        env={**os.environ, "RETRY_ATTEMPTS": "4", "RETRY_DELAY": "0"},
        timeout=60,
    )
    return result, int(calls.read_text())


@pytest.mark.parametrize(
    "code",
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ERR_SOCKET_TIMEOUT"],
)
def test_npm_network_errors_are_retried(tmp_path: Path, code: str) -> None:
    # npm 的网络错误只写代码（docker build 的输出里每行前面还有步骤号和时间）。
    result, calls = run_failing(
        tmp_path, f"#6 70.34 npm error code {code}\n#6 70.34 npm error errno {code}\n"
    )
    assert result.returncode == 0, result.stdout
    assert calls == 2


def test_npm_package_not_found_is_not_retried(tmp_path: Path) -> None:
    result, calls = run_failing(
        tmp_path,
        "npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nope\n",
    )
    assert result.returncode == 1
    assert calls == 1
