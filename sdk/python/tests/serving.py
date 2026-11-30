"""测试里的本地 HTTP 桩共用：在后台线程里跑服务，用完停干净。"""

from __future__ import annotations

import socket
import socketserver
import threading
import weakref
from typing import Any

# `shutdown()` 要等服务线程下一次检查停止标志才返回。标准库默认 0.5 秒查一次，
# 每个用例的清理就白等 0.5 秒。
POLL_INTERVAL = 0.01

# 每个服务此刻开着的连接：`stop_server` 关掉它们的读端，等着读下一个请求的处理线程才会结束。
_connections: weakref.WeakKeyDictionary[socketserver.BaseServer, set[socket.socket]] = (
    weakref.WeakKeyDictionary()
)
_lock = threading.Lock()


def serve_in_background(server: socketserver.BaseServer) -> threading.Thread:
    """在后台（daemon）线程里跑 `server`，返回这个线程；用完调 `stop_server`。
    多线程的服务改成记下每个处理线程（`server_close` 时等它们结束）。"""
    open_now: set[socket.socket] = set()
    with _lock:
        _connections[server] = open_now
    accept = server.get_request
    finish = server.shutdown_request

    def get_request() -> tuple[Any, Any]:
        request, address = accept()
        with _lock:
            open_now.add(request)
        return request, address

    def shutdown_request(request: Any) -> None:
        with _lock:
            open_now.discard(request)
        finish(request)

    server.get_request = get_request  # type: ignore[method-assign]
    server.shutdown_request = shutdown_request  # type: ignore[method-assign]
    if isinstance(server, socketserver.ThreadingMixIn):
        server.daemon_threads = False
        server.block_on_close = True
    thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": POLL_INTERVAL}, daemon=True
    )
    thread.start()
    return thread


def stop_server(server: socketserver.BaseServer) -> None:
    """停掉 `serve_in_background` 起的服务：关掉还开着的连接的读端（等着读下一个请求的
    处理线程读到结尾、结束；写没有关，正在回的回完），停接收循环，关监听端口，等处理线程都结束。
    先关读端再停循环：单线程的服务在循环里处理请求，处理线程挂在读上时循环停不下来。
    处理线程自己挂着等（睡着、等事件）的桩，调用之前先放行它们。"""
    _close_reading(server)
    server.shutdown()
    _close_reading(server)  # 停之前刚接进来的
    server.server_close()


def _close_reading(server: socketserver.BaseServer) -> None:
    with _lock:
        still_open = list(_connections.get(server, ()))
    for request in still_open:
        try:
            request.shutdown(socket.SHUT_RD)
        except OSError:
            pass  # 对面已经关了
