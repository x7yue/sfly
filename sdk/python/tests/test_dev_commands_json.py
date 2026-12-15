"""六个开发节点命令的 `--json`（#422）：`init`、`build`、`publish`、`dev`、`debug`、`skill update`。

约定和平台命令一致：`--json` 时标准输出只有一个 JSON 文档（一行），进度、日志和提示仍走标准错误；
出错时标准输出是 `{"error": {"code", "message", "next"}}`，退出码和文本时相同。每个命令的结果
对 `sfly.cli.dev_json.SCHEMAS` 里固定的 schema 校验，避免以后悄悄变了。

这里只测命令行的 JSON 面；节点执行、构建、发布、开发版本加载本身的行为由各自的测试负责。
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
from indexes import uv_env
from jsonschema import Draft202012Validator
from polling import wait_for

from sfly.cli import dev_json

STUB = Path(__file__).resolve().parents[3] / "testdata" / "stub-package"
SFLY = str(Path(sys.executable).parent / "sfly")


def cli(
    *args: str, cwd: Path, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [SFLY, *args],
        cwd=cwd,
        env={**os.environ, **(env or {})},
        capture_output=True,
        text=True,
        timeout=120,
    )


def document(run: subprocess.CompletedProcess[str]) -> dict[str, Any]:
    """标准输出整个就是一个 JSON 对象。"""
    value = json.loads(run.stdout)
    assert isinstance(value, dict), run.stdout
    return value


def assert_schema(value: dict[str, Any], name: str) -> None:
    schema = dev_json.SCHEMAS[name]
    Draft202012Validator.check_schema(schema)
    errors = list(Draft202012Validator(schema).iter_errors(value))
    assert not errors, [error.message for error in errors]


def assert_no_json_in_stderr(stderr: str) -> None:
    """结果文档和错误文档都只在标准输出，标准错误里没有 JSON。"""
    for line in stderr.splitlines():
        assert not line.lstrip().startswith('{"'), f"标准错误里混进了 JSON：{line}"


def test_every_schema_is_a_valid_json_schema() -> None:
    assert set(dev_json.SCHEMAS) == {
        "init",
        "build",
        "publish",
        "dev",
        "debug",
        "skill-update",
        "error",
    }
    for schema in dev_json.SCHEMAS.values():
        Draft202012Validator.check_schema(schema)


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "stub"
    shutil.copytree(STUB, root, ignore=shutil.ignore_patterns("__pycache__", "dist"))
    return root


def debug(project: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return cli("debug", *args, cwd=project)


# ---- init ----


def test_init_json_lists_the_generated_files(tmp_path: Path, control_plane: Any) -> None:
    work = tmp_path / "work"
    work.mkdir()

    run = cli(
        "init",
        "demo",
        "--name",
        "demo-nodes",
        "--server",
        control_plane.url,
        "--json",
        cwd=work,
        env=uv_env(tmp_path),
    )

    assert run.returncode == 0, run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "init")
    assert body["directory"] == str(work / "demo")
    files = body["files"]
    assert files == sorted(files)
    assert "pyproject.toml" in files
    assert ".gitignore" in files
    assert "src/demo_nodes/example.py" in files
    assert ".claude/skills/sfly-node-dev" in files
    # `.git` 是 uv 建的版本库，不是这个命令生成的文件。
    assert not any(name.startswith(".git/") for name in files)
    # 文件都是相对节点包目录的路径。
    assert all(not Path(name).is_absolute() for name in files)


def test_init_json_usage_error_exits_2_with_the_error_structure(tmp_path: Path) -> None:
    occupied = tmp_path / "demo"
    occupied.mkdir()
    (occupied / "keep.txt").write_text("x", encoding="utf-8")

    run = cli("init", "demo", "--json", cwd=tmp_path)

    assert run.returncode == 2
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert body == {
        "error": {
            "code": "invalid_arguments",
            "message": f"初始化失败：{occupied} 已存在且不是空目录",
            "next": "sfly init --help",
        }
    }
    assert_schema(body, "error")


# ---- build ----


def test_build_json_gives_the_archive(project: Path) -> None:
    run = cli("build", "--json", cwd=project)

    assert run.returncode == 0, run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "build")
    assert body == {"archive": str(project / "dist" / "sfly-stub-0.1.0.sflypkg")}
    assert Path(body["archive"]).is_file()


def test_build_json_failure_exits_1_with_the_error_structure(tmp_path: Path) -> None:
    empty = tmp_path / "empty"
    empty.mkdir()

    run = cli("build", "--json", cwd=empty)

    assert run.returncode == 1
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "error")
    assert body["error"]["code"] == "build_failed"
    assert body["error"]["next"] is None
    assert "pyproject.toml" in body["error"]["message"]


# ---- publish ----


class PublishServer:
    """只回答 `POST /projects/<项目>/packages` 的假控制面。"""

    def __init__(self, status: int = 201, body: dict[str, Any] | None = None) -> None:
        self.status = status
        self.body = body or {}
        self.requests: list[dict[str, Any]] = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                length = int(self.headers.get("content-length") or 0)
                outer.requests.append({"path": self.path, "body": self.rfile.read(length)})
                data = json.dumps(outer.body, ensure_ascii=False).encode("utf-8")
                self.send_response(outer.status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()


@pytest.fixture
def publish_server() -> Any:
    server = PublishServer(
        201,
        {
            "name": "demo",
            "version": "1.0.0",
            "sha256": "ab" * 32,
            "size": 13,
            "published_at": "2026-12-15T00:00:00.000Z",
            "metadata": {"nodes": []},
        },
    )
    yield server
    server.close()


def test_publish_json_gives_the_package_and_the_control_plane_result(
    publish_server: PublishServer, tmp_path: Path
) -> None:
    archive = tmp_path / "demo-1.0.0.sflypkg"
    archive.write_bytes(b"archive-bytes")

    run = cli(
        "publish",
        str(archive),
        "--server",
        publish_server.url,
        "--json",
        cwd=tmp_path,
        env={"SFLY_HOME": str(tmp_path / "home")},
    )

    assert run.returncode == 0, run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "publish")
    assert body == {
        "project": "default",
        "name": "demo",
        "version": "1.0.0",
        "sha256": "ab" * 32,
        "size": 13,
        "published_at": "2026-12-15T00:00:00.000Z",
    }
    assert publish_server.requests[0]["path"] == "/projects/default/packages"
    assert publish_server.requests[0]["body"] == b"archive-bytes"


def test_publish_json_rejection_exits_1_with_the_error_structure(tmp_path: Path) -> None:
    server = PublishServer(401, {"error": {"code": "unauthorized", "message": "需要登录或令牌"}})
    try:
        archive = tmp_path / "demo-1.0.0.sflypkg"
        archive.write_bytes(b"archive-bytes")

        run = cli(
            "publish",
            str(archive),
            "--server",
            server.url,
            "--json",
            cwd=tmp_path,
            env={"SFLY_HOME": str(tmp_path / "home")},
        )
    finally:
        server.close()

    assert run.returncode == 1
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "error")
    assert body["error"]["code"] == "publish_failed"
    assert "HTTP 401" in body["error"]["message"]
    assert "需要登录或令牌" in body["error"]["message"]
    assert body["error"]["next"] is None


# ---- dev ----


class FakeAgent:
    """本机 Agent 的本地 socket：读一行请求，回一行 JSON。"""

    def __init__(self, path: Path, reply: dict[str, Any]) -> None:
        self.requests: list[dict[str, Any]] = []
        self.reply = reply
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.server.bind(str(path))
        self.server.listen(1)
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        connection, _ = self.server.accept()
        with connection:
            data = b""
            while chunk := connection.recv(65536):
                data += chunk
            self.requests.append(json.loads(data.decode("utf-8")))
            connection.sendall(json.dumps(self.reply, ensure_ascii=False).encode("utf-8") + b"\n")

    def close(self) -> None:
        self.server.close()


@pytest.fixture
def agent_socket(tmp_path: Path) -> Iterator[Path]:
    # Unix socket 的路径长度有限（macOS 约 104 字节），放在 pytest 的 tmp_path 里不够短。
    made = subprocess.run(["mktemp", "-d"], capture_output=True, text=True, check=True)
    short = Path(made.stdout.strip())
    try:
        yield short / "agent.sock"
    finally:
        shutil.rmtree(short, ignore_errors=True)


def test_dev_json_says_which_agent_and_package(project: Path, agent_socket: Path) -> None:
    agent = FakeAgent(
        agent_socket,
        {
            "ok": True,
            "message": "已在 Agent agent-a 上加载开发版本 sfly-stub@dev（源码 /src）",
            "output": "",
            "agent": "agent-a",
            "package": "sfly-stub",
            "source": str(project.resolve()),
        },
    )
    try:
        run = cli("dev", "--socket", str(agent_socket), "--json", cwd=project)
    finally:
        agent.close()

    assert run.returncode == 0, run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "dev")
    assert body == {
        "agent": "agent-a",
        "package": "sfly-stub",
        "version": "dev",
        "source": str(project.resolve()),
    }
    # 请求里带的是节点包名和源码目录。
    request = agent.requests[0]
    assert request["command"] == "dev"
    assert request["package"] == "sfly-stub"
    assert request["source"] == str(project.resolve())


def test_dev_json_with_an_agent_that_does_not_report_the_fields_is_still_one_document(
    project: Path, agent_socket: Path
) -> None:
    # 旧版本的 Agent 只在 message 里写「哪台 Agent、哪个包」：JSON 里是 null，不自己去解析文字。
    agent = FakeAgent(
        agent_socket,
        {"ok": True, "message": "已在 Agent agent-a 上加载开发版本 sfly-stub@dev", "output": ""},
    )
    try:
        run = cli("dev", "--socket", str(agent_socket), "--json", cwd=project)
    finally:
        agent.close()

    assert run.returncode == 0, run.stderr
    body = document(run)
    assert_schema(body, "dev")
    assert body == {"agent": None, "package": None, "version": "dev", "source": None}


def test_dev_json_failure_keeps_the_install_output_on_stderr_and_exits_1(
    project: Path, agent_socket: Path
) -> None:
    agent = FakeAgent(
        agent_socket, {"ok": False, "message": "安装失败", "output": "错误：轮子装不上"}
    )
    try:
        run = cli("dev", "--socket", str(agent_socket), "--json", cwd=project)
    finally:
        agent.close()

    assert run.returncode == 1
    # 安装输出是进度，仍在标准错误；标准输出只有错误文档。
    assert "错误：轮子装不上" in run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "error")
    assert body["error"]["code"] == "dev_failed"
    assert "安装失败" in body["error"]["message"]


# ---- skill update ----


def test_skill_update_json_lists_the_written_files(project: Path) -> None:
    run = cli("skill", "update", "--json", cwd=project)

    assert run.returncode == 0, run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "skill-update")
    assert body["refused"] == []
    assert [(item["name"], item["files"]) for item in body["updated"]] == [
        ("sfly-node-dev", ["SKILL.md", "reference.md"]),
        ("sfly-platform", ["SKILL.md", "reference.md"]),
    ]
    assert body["updated"][0]["path"] == str(project / ".agents" / "skills" / "sfly-node-dev")


def test_skill_update_json_reports_refused_skills_and_exits_1(project: Path) -> None:
    assert cli("skill", "update", cwd=project).returncode == 0
    (project / ".agents" / "skills" / "sfly-node-dev" / "SKILL.md").write_text(
        "自己的改动", encoding="utf-8"
    )

    run = cli("skill", "update", "--json", cwd=project)

    assert run.returncode == 1
    # 拒绝的原因（怎么处理）仍是标准错误的提示文字。
    assert "和上次写入的不同，没有更新" in run.stderr
    assert "--force" in run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "skill-update")
    assert [item["name"] for item in body["updated"]] == ["sfly-platform"]
    (refused,) = body["refused"]
    assert refused == {
        "name": "sfly-node-dev",
        "path": str(project / ".agents" / "skills" / "sfly-node-dev"),
        "modified": ["SKILL.md"],
        "added": [],
        "removed": [],
    }


# ---- debug ----


def test_debug_json_success_has_the_outputs_and_the_run_directory(project: Path) -> None:
    run = debug(project, "echo", "--params", '{"text": {"你好": [1, 2]}}', "--json")

    assert run.returncode == 0, run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "debug")
    assert body["status"] == "success"
    assert body["outputs"] == {"text": {"你好": [1, 2]}}
    assert body["outputs_file"] is None
    assert body["error"] is None
    assert body["metrics"] == []
    assert body["actions"] == {"count": 0, "marks": 0, "failed": 0, "failed_actions": []}
    assert body["artifacts"] == []
    assert Path(body["run_dir"]).is_dir()
    assert Path(body["logs"]["stdout"]) == Path(body["run_dir"]) / "stdout.log"
    assert Path(body["logs"]["stderr"]) == Path(body["run_dir"]) / "stderr.log"


def test_debug_json_failure_has_the_error_type_message_and_traceback(project: Path) -> None:
    run = debug(project, "fail", "--params", '{"message": "磁盘满了"}', "--json")

    assert run.returncode == 1
    # 节点自己的日志（包括堆栈）仍实时打在标准错误。
    assert "Traceback (most recent call last):" in run.stderr
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "debug")
    assert body["status"] == "failed"
    assert body["outputs"] is None
    error = body["error"]
    assert error["kind"] == "node_error"
    assert error["type"] == "RuntimeError"
    assert error["message"] == "RuntimeError: 磁盘满了"
    assert "Traceback (most recent call last):" in error["traceback"]
    assert error["traceback_truncated"] is False
    assert error["location"].endswith(" 第 1 行") or " 第 " in error["location"]
    assert "fail" in error["location"]


def test_debug_json_cancelled_has_the_cancelled_status(project: Path, tmp_path: Path) -> None:
    ready, report = tmp_path / "ready", tmp_path / "report"
    params = json.dumps({"ready_file": str(ready), "report_file": str(report)})
    proc = subprocess.Popen(
        [SFLY, "debug", "wait_cancel", "--params", params, "--json"],
        cwd=project,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    wait_for(lambda: ready.exists() or proc.poll() is not None, 30, what="节点启动")
    assert proc.poll() is None, proc.communicate()

    proc.send_signal(signal.SIGINT)
    stdout, stderr = proc.communicate(timeout=30)

    assert proc.returncode == 130, stderr
    assert_no_json_in_stderr(stderr)
    body = json.loads(stdout)
    assert_schema(body, "debug")
    assert body["status"] == "cancelled"
    assert body["error"]["kind"] == "cancelled"
    assert "任务已取消" in body["error"]["message"]
    assert report.read_text() == "cancelled"


def test_debug_json_large_outputs_are_behind_a_path_and_a_size(project: Path) -> None:
    run = debug(project, "big", "--params", '{"size": 300000}', "--json")

    assert run.returncode == 0, run.stderr
    body = document(run)
    assert_schema(body, "debug")
    assert body["outputs"] is None
    file = body["outputs_file"]
    assert Path(file["path"]) == Path(body["run_dir"]) / "output.json"
    assert file["size"] > 64 * 1024
    # 写明怎么读剩下的：文件是 JSON，输出值在 outputs 键下。
    assert "outputs" in file["note"] and file["path"] in file["note"]
    saved = json.loads(Path(file["path"]).read_text(encoding="utf-8"))
    assert saved["outputs"] == {"text": "x" * 300000}


def test_debug_json_metrics_have_a_count_and_the_last_value_per_series(project: Path) -> None:
    steps = [
        ["level", 1],
        ["conn", 3, {"port": 80, "host": "a"}],
        ["conn", 5, {"host": "b", "port": "80"}],
        ["conn", 1, {"host": "a", "port": "80"}],
        ["level", 2],
    ]

    run = debug(project, "metrics", "--params", json.dumps({"steps": steps}), "--json")

    assert run.returncode == 0, run.stderr
    body = document(run)
    assert_schema(body, "debug")
    assert body["metrics"] == [
        {
            "name": "level",
            "labels": {},
            "kind": "gauge",
            "count": 2,
            "last": 2,
            "min": 1,
            "max": 2,
        },
        {
            "name": "conn",
            "labels": {"host": "a", "port": "80"},
            "kind": "gauge",
            "count": 2,
            "last": 1,
            "min": 1,
            "max": 3,
        },
        {
            "name": "conn",
            "labels": {"host": "b", "port": "80"},
            "kind": "gauge",
            "count": 1,
            "last": 5,
            "min": 5,
            "max": 5,
        },
    ]


def test_debug_json_actions_have_the_count_and_the_failed_ones(project: Path) -> None:
    run = debug(project, "actions", "--json")

    assert run.returncode == 0, run.stderr
    body = document(run)
    assert_schema(body, "debug")
    actions = body["actions"]
    assert actions["count"] == 3
    assert actions["failed"] == 1
    (failed,) = actions["failed_actions"]
    assert failed["id"] == 4
    assert failed["name"] == "下单"
    assert failed["reason"] == "拒单：余额不足"
    assert isinstance(failed["duration_ms"], int)


def test_debug_json_artifacts_have_the_name_size_and_path(project: Path) -> None:
    run = debug(project, "artifacts", "--params", '{"files": {"a.txt": "第一次"}}', "--json")

    assert run.returncode == 0, run.stderr
    body = document(run)
    assert_schema(body, "debug")
    (artifact,) = body["artifacts"]
    assert artifact["name"] == "a.txt"
    assert artifact["size"] == len("第一次".encode())
    assert Path(artifact["path"]) == Path(body["run_dir"]) / "artifacts" / "a.txt"
    assert Path(artifact["path"]).read_text(encoding="utf-8") == "第一次"


def test_debug_json_logs_have_the_count_and_the_files(project: Path) -> None:
    run = debug(project, "chatter", "--json")

    assert run.returncode == 0, run.stderr
    body = document(run)
    assert_schema(body, "debug")
    logs = body["logs"]
    assert logs["count"] >= 4
    for file in (logs["stdout"], logs["stderr"]):
        assert Path(file).is_file()
        assert Path(file).parent == Path(body["run_dir"])


def test_debug_json_invalid_params_exit_2_with_the_error_structure(project: Path) -> None:
    run = debug(project, "sleep", "--params", '{"seconds": "很久"}', "--json")

    assert run.returncode == 2
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "error")
    assert body["error"]["code"] == "invalid_arguments"
    assert "输入 seconds 应为 number" in body["error"]["message"]
    assert body["error"]["next"] == "sfly debug --help"
    assert not (project / ".sfly" / "runs").exists()


def test_debug_json_unreadable_project_exits_1_with_the_error_structure(project: Path) -> None:
    (project / "pyproject.toml").unlink()

    run = debug(project, "echo", "--params", '{"text": 1}', "--json")

    assert run.returncode == 1
    assert_no_json_in_stderr(run.stderr)
    body = document(run)
    assert_schema(body, "error")
    assert body["error"]["code"] == "scan_failed"
    assert body["error"]["next"] is None
