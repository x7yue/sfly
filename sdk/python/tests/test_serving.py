"""测试桩的 `stop_server`：停完之后端口连不上，处理请求的线程都结束了。"""

from __future__ import annotations

import http.client
import socket
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer, ThreadingHTTPServer

import pytest
from serving import serve_in_background, stop_server


class KeepAlive(BaseHTTPRequestHandler):
    """HTTP/1.1：回完一个请求之后，处理线程接着等这条连接上的下一个请求。"""

    protocol_version = "HTTP/1.1"
    threads: list[threading.Thread]

    def do_GET(self) -> None:
        self.threads.append(threading.current_thread())
        self.send_response(200)
        self.send_header("content-length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args: object) -> None:
        pass


def refused(port: int) -> bool:
    try:
        socket.create_connection(("127.0.0.1", port), timeout=2).close()
    except OSError:
        return True
    return False


@pytest.mark.parametrize("server_class", [ThreadingHTTPServer, HTTPServer])
def test_after_stop_the_port_is_closed_and_no_handler_is_left_waiting(
    server_class: type[HTTPServer],
) -> None:
    threads: list[threading.Thread] = []
    server = server_class(("127.0.0.1", 0), type("H", (KeepAlive,), {"threads": threads}))
    port = server.server_address[1]
    serving = serve_in_background(server)
    # 连接一直开着（客户端没有关）：处理请求的线程停在读这条连接上的下一个请求。
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    client.request("GET", "/")
    assert client.getresponse().read() == b"ok"

    stop_server(server)

    assert refused(port)
    assert threads and not any(thread.is_alive() for thread in threads)
    assert not serving.is_alive()
    client.close()
