"""`sfly run artifacts`：列出一次运行各任务上传的产物，可以打印文本、下载到本地目录。

列表里是产物的名称、大小和 sha256；下载后会按列表里的 sha256 校验每个文件。
下载的文件放在 `<目录>/<任务 id>/<产物名称>`：
重试过的节点每次尝试可能有同名的产物，按任务分开不会互相覆盖。

`--print <名称>` 打印一个文本产物（文本、JSON、CSV）的内容：认类型、截断都是控制面做的
（`GET /tasks/:id/artifact-preview/*`，#460），这里不重新嗅探；图片和 HTML 不能打印，提示下载。
"""

from __future__ import annotations

import argparse
import hashlib
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from sfly.cli.client import READ_CHUNK, ApiError, Client, segment
from sfly.cli.errors import CliError
from sfly.cli.files import part_file
from sfly.cli.output import candidate_list, format_table
from sfly.cli.run_logs import RunIndex, RunNode
from sfly.cli.run_view import RUN_HELP, NodeRef, fetch_run, resolve_run, with_display_name
from sfly.cli.safe_text import untrusted
from sfly.cli.session import Session, command, common_options

# 还没开始、不会有产物的任务不用请求。
_NO_ARTIFACTS_YET = {"queued", "skipped"}


def register(sub: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    parser = sub.add_parser(
        "artifacts",
        parents=[common_options()],
        help="列出运行各任务的产物，可以下载",
        description="列出一次运行里各任务上传的产物（名称、大小、sha256）。--print <名称> 打印一个"
        "文本产物的内容（文本、JSON、CSV；图片和 HTML 不能打印，用 --download）。--download <目录> "
        "把它们下载到 <目录>/<任务 id>/<产物名称>，并按 sha256 校验。"
        "退出码：成功 0，命令出错（运行不存在、下载失败、校验不一致……）2。",
    )
    parser.add_argument("run", metavar="运行", help=RUN_HELP)
    parser.add_argument(
        "--task",
        action="append",
        metavar="任务",
        help="只看这个任务：任务 id，或「链:节点」（这个节点的所有尝试）、「链:节点#尝试」；"
        "可以重复给出。主链写 main，子流程写它的名称",
    )
    parser.add_argument(
        "--print",
        dest="print_name",
        metavar="名称",
        help="打印一个文本产物的内容（文本、JSON、CSV，前后带不可信内容的标记）；图片和 HTML "
        "不能打印，用 --download。重名时用 --task 指定是哪个任务的",
    )
    parser.add_argument("--download", metavar="目录", help="把列出的产物下载到这个目录")
    parser.set_defaults(func=command(_artifacts))


class _Task:
    def __init__(self, node: RunNode, attempt: Mapping[str, Any]) -> None:
        self.node = node
        self.attempt = attempt
        self.ref = NodeRef(node.chain, node.node_id, attempt["attempt"])
        self.label = self.ref.format(retried=len(node.attempts) > 1)
        self.named_label = with_display_name(self.label, node.display_name)

    @property
    def id(self) -> str:
        return str(self.attempt["task_id"])


def _tasks(index: RunIndex) -> list[_Task]:
    return [
        _Task(node, attempt)
        for node in index.nodes
        if node.kind == "package"
        for attempt in node.attempts
        if attempt["status"] not in _NO_ARTIFACTS_YET
    ]


def _select(tasks: Sequence[_Task], refs: Sequence[str] | None) -> list[_Task]:
    if not refs:
        return list(tasks)
    chosen: list[_Task] = []
    for ref in refs:
        found = [t for t in tasks if ref == t.id or t.ref.match(ref)]
        if not found:
            raise CliError(
                "task_not_found",
                f"运行里没有任务 {ref}，任务写成任务 id、「链:节点」或「链:节点#尝试」，"
                f"有产物可能的任务：\n{candidate_list([f'{t.label}  {t.id}' for t in tasks])}",
            )
        chosen.extend(t for t in found if t not in chosen)
    return chosen


def _artifacts(session: Session, args: argparse.Namespace) -> None:
    client, out = session.client, session.out
    run = fetch_run(client, resolve_run(client, args.run))
    tasks = _select(_tasks(RunIndex.of(run)), args.task)

    rows: list[dict[str, Any]] = []
    expired = False
    for task in tasks:
        listing = client.get(f"/tasks/{segment(task.id)}/artifacts")
        expired = expired or listing["expired"]
        for artifact in listing["artifacts"]:
            rows.append(
                {
                    "task_id": task.id,
                    "chain": task.node.chain,
                    "node": task.node.node_id,
                    **({"display_name": task.node.display_name} if task.node.display_name else {}),
                    "attempt": task.attempt["attempt"],
                    "name": artifact["name"],
                    "size": artifact["size"],
                    "sha256": artifact["sha256"],
                    "created_at": artifact["created_at"],
                    "agent_modified_at": artifact["agent_modified_at"],
                    "url": artifact["url"],
                }
            )

    labels = {t.id: t.named_label for t in tasks}
    if args.print_name is not None:
        if args.download:
            raise CliError(
                "conflicting_options",
                "--print 和 --download 不能同时用：打印是看内容，下载是保存文件",
            )
        _print_artifact(client, out, labels, rows, args.print_name)
        return
    if args.download and rows:
        directory = Path(args.download).expanduser().resolve()
        for row in rows:
            row["path"] = str(_download(client, directory, row))

    headers = ["任务", "名称", "大小", "sha256"] + (["保存到"] if args.download else [])
    table = [
        [labels[r["task_id"]], r["name"], f"{r['size']} 字节", r["sha256"]]
        + ([r["path"]] if args.download else [])
        for r in rows
    ]
    if table:
        text = format_table(headers, table)
    elif expired:
        text = "运行已超过保留期，产物已被清理"
    else:
        text = "所选任务没有产物" if args.task else "这次运行没有产物"
    note = None
    if rows and expired:
        note = "部分任务所在的运行已超过保留期，产物已被清理"
    out.emit(rows, text, note=note)


def _preview_path(task_id: str, name: str) -> str:
    parts = name.split("/")
    return f"/tasks/{segment(task_id)}/artifact-preview/{'/'.join(segment(p) for p in parts)}"


def _print_artifact(
    client: Client, out: Any, labels: Mapping[str, str], rows: Sequence[dict[str, Any]], name: str
) -> None:
    """打印一个文本产物：文本模式是「任务  名称（大小）」加内容，内容在不可信内容的标记里；
    `--json` 是 `{task_id, name, size, truncated, content}`。认类型、截断都听控制面的。"""
    found = [r for r in rows if r["name"] == name]
    if not found:
        raise CliError(
            "artifact_not_found",
            f"运行里没有产物 {name}，有产物的名称：\n"
            + candidate_list([f"{labels[r['task_id']]}  {r['name']}" for r in rows]),
        )
    if len({r["task_id"] for r in found}) > 1:
        raise CliError(
            "ambiguous_artifact",
            f"{name} 在多个任务里都有，不知道打印哪一个：\n"
            + candidate_list([f"{labels[r['task_id']]}  {r['task_id']}" for r in found])
            + "\n用 --task 指定任务：任务 id、「链:节点」或「链:节点#尝试」",
        )
    row = found[0]
    try:
        response = client.open("GET", _preview_path(str(row["task_id"]), name))
    except ApiError as error:
        # 不可预览（二进制、图片或 HTML 太大）：控制面已经写清了原因，这里补上提示下载。
        if error.status == 415:
            raise _not_printable(name, error.message) from None
        raise
    with response:
        content_type = response.headers.get("content-type", "")
        if content_type.startswith("text/html"):
            # HTML 在页面里是沙箱化的文档，打印出来只是一串标签；要看就下载或在新标签页打开。
            raise _not_printable(name, "这是 HTML 页面，不能打印") from None
        if (
            not content_type.startswith("text/")
            and content_type != "application/json; charset=utf-8"
        ):
            # 控制面觉得能预览（图片），但打印不给：内容不是文本。
            raise _not_printable(name, f"这不是文本（{content_type}）")
        size = int(response.headers.get("x-sfly-artifact-size", row["size"]))
        truncated = response.headers.get("x-sfly-artifact-truncated") == "true"
        content = response.read().decode("utf-8")
    text = f"{labels[row['task_id']]}  {untrusted(name)}（{size} 字节）\n{untrusted(content)}"
    note = None if not truncated else "只显示了前面一部分，完整内容用 --download 下载"
    out.emit(
        {
            "task_id": row["task_id"],
            "name": name,
            "size": size,
            "truncated": truncated,
            "content": content,
        },
        text,
        note=note,
    )


def _not_printable(name: str, reason: str) -> CliError:
    return CliError(
        "not_printable",
        f"{name} 不能打印：{reason}",
        next="用 --download 下载后查看",
    )


def _download(client: Client, directory: Path, row: Mapping[str, Any]) -> Path:
    """下载一个产物到 `<目录>/<任务 id>/<名称>`，按列表里的大小和 sha256 校验后才放到最终位置。"""
    name = str(row["name"])
    parts = name.split("/")
    if name.startswith("/") or any(part in ("", ".", "..") for part in parts):
        raise CliError("unsafe_artifact_name", f"产物名称 {name!r} 不是目录内的相对路径，没有下载")
    target: Path = directory / str(row["task_id"]) / Path(*parts)
    path = f"/tasks/{segment(row['task_id'])}/artifacts/{'/'.join(segment(p) for p in parts)}"
    digest = hashlib.sha256()
    size = 0
    try:
        with client.open("GET", path) as response, part_file(target) as file:
            while chunk := response.read(READ_CHUNK):
                file.write(chunk)
                digest.update(chunk)
                size += len(chunk)
            if digest.hexdigest() != row["sha256"] or size != row["size"]:
                raise CliError(
                    "artifact_mismatch",
                    f"下载的 {name} 和列表里的不一致（sha256 {digest.hexdigest()}，{size} 字节；"
                    f"列表里是 {row['sha256']}，{row['size']} 字节），已丢弃",
                )
    except OSError as error:
        raise CliError("download_failed", f"下载 {name} 到 {target} 失败：{error}") from None
    return target
