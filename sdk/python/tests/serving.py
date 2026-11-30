"""测试里的本地 HTTP 桩共用：在后台线程里跑服务。"""

from __future__ import annotations

import socketserver
import threading

# `shutdown()` 要等服务线程下一次检查停止标志才返回。标准库默认 0.5 秒查一次，
# 每个用例的清理就白等 0.5 秒。
POLL_INTERVAL = 0.01


def serve_in_background(server: socketserver.BaseServer) -> threading.Thread:
    """在后台（daemon）线程里跑 `server`，返回这个线程；停止照旧 `server.shutdown()`。"""
    thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": POLL_INTERVAL}, daemon=True
    )
    thread.start()
    return thread
