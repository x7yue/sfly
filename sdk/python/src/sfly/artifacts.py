"""`ctx.artifacts`：保存产物、按产物引用下载产物（#844 从 sfly.context 拆出）。"""

from __future__ import annotations

import _thread
import json
import os
from collections.abc import Callable
from typing import TYPE_CHECKING

# 只在用到时导入 pathlib（执行器的启动路径，见 sfly.context 开头）。
if TYPE_CHECKING:
    from pathlib import Path


class Artifacts:
    """`ctx.artifacts`：把文件保存为产物。

    产物写在本地协议的产物目录 `SFLY_ARTIFACTS` 里，任务结束后由 Agent 上传到控制面，
    运行视图里可以下载。名称是产物目录内的相对路径（可以有子目录，用 `/` 分隔）。

    保存后得到**产物引用**：Agent 提供了下载地址前缀 `SFLY_ARTIFACTS_URL` 时，
    是这个产物的下载地址（前缀 + 按路径段百分号编码的名称），可以写进节点输出交给后续节点，
    后续节点用 `download(ref, 目标路径)` 下载；没有前缀时（本地调试）是本地文件路径。

    `cancelled` 是「任务是否进入了收尾时间」的判断（`Context.cancelled`：被取消、超时、被停止子流程
    节点停止时都为真），下载时用来及时停止：进入收尾时间之后新的下载一开始就抛出 `sfly.Cancelled`。
    `downloads_path` 是本地调试时的下载内容表（`SFLY_DOWNLOADS`，见 `sfly.local`）：
    一个 JSON 文件，产物引用 → 本地文件路径，表里有的引用不访问网络。

    `limit_bytes` 是这个任务的产物合计最多能有多少字节（控制面的 `SFLY_ARTIFACT_LIMIT_MB`，
    Agent 通过 `SFLY_ARTIFACT_LIMIT_BYTES` 交给执行器；每个任务的合计，不是单个文件的上限）。
    本地调试（`sfly debug`、`sfly.testing`）和旧版本的控制面没有这个数：是 None，不检查。
    """

    def __init__(
        self,
        directory: str | os.PathLike[str] | None,
        url: str | None,
        *,
        cancelled: Callable[[], bool] | None = None,
        downloads_path: str | os.PathLike[str] | None = None,
        limit_bytes: int | None = None,
        task_token: str | None = None,
    ) -> None:
        from pathlib import Path

        self._limit = limit_bytes
        # 任务凭据（`SFLY_TASK_TOKEN`，#492）：下载产物时只对控制面给的前缀（`url` 去掉结尾的
        # `tasks/<任务 ID>/artifacts/`）之下、后面接着 `tasks/` 的地址带，规则见 `download.py`。
        self._task_token = task_token or None
        self._dir = Path(directory) if directory is not None else None
        self._url = url or None
        self._cancelled = cancelled
        self._downloads_path = downloads_path
        self._downloads: dict[str, str] | None = None
        # `save` 把「数已保存的合计 + 写入」包在一把锁里：不然多个线程同时保存会都通过检查、
        # 合起来超限（#477）。
        self._save_lock = _thread.allocate_lock()

    def download(
        self,
        ref: str,
        dest: str | os.PathLike[str],
        *,
        retries: int = 3,
        timeout: float = 30.0,
    ) -> Path:
        """把产物引用 `ref` 指向的产物下载到本地路径 `dest`，返回写入的路径（`Path(dest)`）。

        - 流式读写，内存占用与产物大小无关；`dest` 的父目录不存在时创建，已有的文件被覆盖。
          内容先写到旁边的 `<文件名>.part`，全部写完才改名成 `dest`：失败或取消时不留下半个文件。
        - 连不上控制面、连接中断、控制面返回 5xx 时自动重试，最多 `retries` 次
          （间隔 0.5 秒起每次加倍）；`timeout` 是连接和每次读取的超时秒数。
        - 失败时抛出 `sfly.ArtifactDownloadError`，消息写明原因：产物引用无效、产物不存在
          （404）、产物已过保留期被清理（410）、连不上控制面或连接中断（重试耗尽）。
        - 任务进入收尾时间（取消、超时、被停止子流程节点停止：取消标记出现）之后立即停止并抛出
          `sfly.Cancelled`：新的下载一开始就抛出，已经在下载的（在后台线程里下载时）在两次读取之间停止。
          超时的节点在自己的 `finally` 里也下载不了，要拿的东西放在 always 节点里下载。

        产物在保存它的任务结束后才上传到控制面：只能下载前面的节点保存的产物。
        下载地址在控制面上，任何一台 Agent 上的节点都能下载。本地调试时产物引用是本地文件路径，
        直接复制；`sfly.testing.run_node(downloads=...)` 和 `sfly debug --download` 可以给某个
        引用指定本地内容。
        """
        from sfly.download import download

        return download(
            ref,
            dest,
            retries=retries,
            timeout=timeout,
            local=self._local_downloads(),
            cancelled=self._cancelled or (lambda: False),
            task_token=self._task_token,
            control_plane_url=self._url,
        )

    def _local_downloads(self) -> dict[str, str]:
        if self._downloads is None:
            table: object = {}
            if self._downloads_path is not None:
                with open(self._downloads_path, encoding="utf-8") as f:
                    table = json.loads(f.read())
            self._downloads = (
                {str(k): str(v) for k, v in table.items()} if isinstance(table, dict) else {}
            )
        return self._downloads

    @property
    def limit_bytes(self) -> int | None:
        """这个任务的产物合计最多能有多少字节（只读）；没有上限（本地调试、旧版本控制面）时是 None。

        产物在任务结束后才上传，合计超过上限时超出的文件传不上去、任务失败：节点要保存大文件之前
        可以先和它比（估计的大小超过时，把文件留在这台机器上，在输出里给出路径），也可以接住
        `save` 抛出的 `ArtifactLimitExceeded`。
        """
        return self._limit

    def save(self, name: str, data: bytes | str | os.PathLike[str]) -> str:
        """保存一个产物并返回产物引用。

        `data` 为 bytes / str（按 UTF-8）时写入内容，为路径时复制该文件。

        有上限（`limit_bytes`）时先检查：已保存的合计（产物目录里的文件，包括直接写进目录的；同名的旧
        文件不算）加上这个文件超过上限时，抛出 `ArtifactLimitExceeded`：这个文件不写，
        同名的旧文件也不动。检查和写入是一起做的（一把锁）：多个线程同时 `save` 不会都通过检查、
        合起来超限；代价是同一个任务里的 `save` 一个接一个写。直接写进 `path(...)` 的文件
        不经过这里，由 Agent 上传前的检查兜住。
        """
        target = self.path(name)
        with self._save_lock:
            if self._limit is not None:
                size = _data_size(data)
                saved = self._saved_bytes(excluding=target)
                if saved + size > self._limit:
                    # sfly.context 导入这个模块：异常留在那里（报错写的是它的全名），用到时再导入。
                    from sfly.context import ArtifactLimitExceeded

                    raise ArtifactLimitExceeded(name, size, saved, self._limit)
            if isinstance(data, bytes):
                target.write_bytes(data)
            elif isinstance(data, str):
                target.write_text(data, encoding="utf-8")
            else:
                import shutil

                shutil.copyfile(data, target)
        return self.ref(name)

    def _saved_bytes(self, excluding: Path) -> int:
        """产物目录里已有的文件的字节数合计（和 Agent 上传时数的一样：只数普通文件，不跟随链接）；
        `excluding` 是要被覆盖的那个文件，不算。"""
        from pathlib import Path

        total = 0
        if self._dir is None or not self._dir.is_dir():
            return total
        for root, _dirs, names in os.walk(self._dir):
            for file_name in names:
                path = Path(root, file_name)
                if path == excluding or path.is_symlink():
                    continue
                try:
                    total += path.stat().st_size
                except OSError:
                    continue
        return total

    def path(self, name: str) -> Path:
        """产物在本地的文件路径（父目录已创建），节点可以直接写入；写完用 `ref(name)` 得到引用。"""
        parts = _artifact_parts(name)
        if self._dir is None:
            raise RuntimeError("没有产物目录：执行器没有设置 SFLY_ARTIFACTS")
        target = self._dir.joinpath(*parts)
        target.parent.mkdir(parents=True, exist_ok=True)
        return target

    def ref(self, name: str) -> str:
        """产物引用：下载地址（没有 SFLY_ARTIFACTS_URL 时为本地文件路径）。"""
        parts = _artifact_parts(name, writing=False)
        if self._url is not None:
            from urllib.parse import quote

            return self._url + "/".join(quote(p, safe="") for p in parts)
        if self._dir is None:
            raise RuntimeError("没有产物目录：执行器没有设置 SFLY_ARTIFACTS")
        return str(self._dir.joinpath(*parts))


def _data_size(data: bytes | str | os.PathLike[str]) -> int:
    """`Artifacts.save` 要写的内容有多少字节：bytes 的长度，str 按 UTF-8，路径是文件的大小。"""
    if isinstance(data, bytes):
        return len(data)
    if isinstance(data, str):
        return len(data.encode("utf-8"))
    return os.path.getsize(data)


def _artifact_name_problem(name: str, parts: list[str]) -> str | None:
    """和控制面一样过名字的那张表（#700）：不合格的上传会被控制面拒绝、任务失败，保存时提前说清楚为什么。

    名称不去掉首尾空白，首尾有空白直接拒绝（文件名首尾的空白看不出来）；每一段路径单独按名字的规则
    判断（段首不能是零宽连接符这类，每一段都要有看得见的字符），位置按整个名称数。先逐段过表、
    再看首尾空白：首尾的制表符这类按表报位置和码位；首尾空白只认 `EDGE_WHITESPACE`（不用 `strip()`，
    和控制面同一份）。
    """
    from sfly.name_rule import (  # 只在写产物时用到
        POSITION_FROM_START,
        describe_problem,
        first_problem,
        without_edge_whitespace,
    )

    offset = 0
    for i, part in enumerate(parts):
        found = first_problem(part)
        if found is not None:
            kind, index = found
            if kind == "no_visible":
                return f"产物的名称的第 {i + 1} 段路径里没有看得见的字符"
            return describe_problem(
                "产物的名称", kind, offset + index + 1, part[index], POSITION_FROM_START
            )
        offset += len(part) + 1
    if without_edge_whitespace(name) != name:
        return "产物的名称首尾不能有空白"
    return None


def _artifact_parts(name: str, *, writing: bool = True) -> list[str]:
    """校验产物名称（与控制面一致），返回路径段。

    `writing` 为 False（`ref`：只拼下载地址或本地路径，不写也不上传）时只做路径安全的检查，
    不查名字的表：库里升级前存下的旧名字（#700 之前只拒控制字符）照样能引用。
    """
    parts = name.split("/")
    bad = (
        not name
        or len(name) > 1024
        or "\\" in name
        # 写入时控制字符由名字的表拒绝（说出第几个字符），引用时照旧在这里拒绝。
        or (not writing and any(ord(c) < 0x20 or ord(c) == 0x7F for c in name))
        or any(p in ("", ".", "..") for p in parts)
    )
    if bad:
        raise ValueError(
            "产物名称必须是产物目录内的相对路径（用 / 分隔，不含空段、. 或 ..、反斜杠），"
            f"实际为 {name!r}"
        )
    problem = _artifact_name_problem(name, parts) if writing else None
    if problem is not None:
        raise ValueError(f"{problem}（名称是 {name!r}）")
    return parts
