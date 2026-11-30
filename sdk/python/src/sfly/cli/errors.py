"""平台命令的统一错误：原因、错误码，以及可以接着执行的下一步命令。"""

from __future__ import annotations

from typing import Any

# 退出码：运行成功 0，运行失败 1，命令本身出错（参数不对、连不上控制面、接口返回错误……）2，
# 运行被取消 3，场景文档只有警告（`scenario check`、`scenario push --strict`）4，
# 请求变成了待批准的操作、没有执行（只在控制面回 HTTP 202 时）7，
# 等待超时 124，按 Ctrl-C 停止 130。5、6 是 `sfly agent register-dev` 自己的（见 `agent.py`）。
EXIT_ERROR = 2
EXIT_WARNINGS = 4
EXIT_PENDING_APPROVAL = 7
EXIT_TIMEOUT = 124
EXIT_INTERRUPTED = 130
# 运行结束时的状态 → 退出码（`sfly run start --wait`、`sfly run wait`）。
EXIT_BY_STATUS = {"success": 0, "failed": 1, "cancelled": 3}


class CliError(Exception):
    """命令没能完成。`code` 是机器可读的错误码：控制面返回的错误码原样沿用，命令行自己产生的错误
    用 snake_case 的短名；`next` 是用户（或 AI 编程助手）接下来可以执行的命令，没有时为 None。
    `message` 可以有多行：第一行写原因，后面是细节（例如候选列表）。`hints` 是给程序读的结构化线索
    （例如控制面报错的 details），`--json` 时写进错误对象的 `details`，没有时为 None。"""

    def __init__(
        self, code: str, message: str, next: str | None = None, *, hints: Any = None
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.next = next
        self.hints = hints
