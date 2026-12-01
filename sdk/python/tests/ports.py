"""测试里「连不上的端口」（#832）。"""

from __future__ import annotations

import socket
from collections.abc import Iterator
from contextlib import contextmanager


@contextmanager
def refused_port() -> Iterator[int]:
    """一个连上去一定被拒绝的本机端口，`with` 块里一直如此。

    端口由一条本机连接的本端占着：显式绑定在 127.0.0.1（不设 SO_REUSEADDR），
    连到一个临时的监听。连它的得到拒绝；系统分端口时跳过它，Linux 上别的 socket 也绑不了它。
    只是绑一下就放掉的端口，可能被别的测试拿去监听，请求就发到了别人那里。
    只绑定、不连接也不行：macOS 上连这样的端口会超时，不是被拒绝。
    """
    with socket.socket() as listener, socket.socket() as holder:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        holder.bind(("127.0.0.1", 0))
        holder.connect(listener.getsockname())
        accepted, _ = listener.accept()
        with accepted:
            port: int = holder.getsockname()[1]
            yield port
