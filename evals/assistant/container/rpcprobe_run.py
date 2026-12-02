"""探针（#539）在探针容器里的那一半：用助手服务的那套启动参数起 pi 的 RPC 模式，照问题做实验，
把看到的原样写成 JSON（不下结论；结论由 aeval/rpcprobe.py 在宿主机上算）。

远程工具扩展是产品里的那一份（助手镜像里的 `dist/extension.mjs`，#552 起；以前是评测集臂 B 的原型）
，
配置照产品的做法：这一轮的配置文件（`turn.json`：工作台的地址、工作区、命令的环境变量、默认超时）的路径
经环境变量 `SFLY_ASSISTANT_TURN_CONFIG` 交给扩展（apps/assistant/src/turn-config.ts）。

`python3 rpcprobe_run.py <问题> --out <文件>`，问题是 q1…q17。模型是同一个容器里的假模型端点
（fake_model.py，127.0.0.1:8101），它把收到的每个请求存进 `<根目录>/dump/`。

RPC 的读法照 pi 的文档：stdout 只按 LF 切记录（JSON 字符串里的 U+2028、U+2029 不算换行），
不用按 Unicode 换行切行的读法。

只用标准库，在工作台镜像自带的 python3 里运行。

这是入口，只有问题表和 `main()`。实验在同目录的 rpcprobe_pi.py（RPC 客户端和路径常量）、
rpcprobe_basic.py（第 1 到 10 题）、rpcprobe_interrupt.py（第 11 到 17 题）里：宿主机按
aeval/rpcprobe.py 的 `SCRIPTS` 把它们逐个拷进探针容器的同一个目录，以脚本运行时同目录的文件
直接 import。别的文件不要 import 这个入口：它以脚本运行时模块名是 `__main__`，再 import 一次
会得到第二份。
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import time
from collections.abc import Callable
from pathlib import Path

from rpcprobe_basic import q1, q2, q3, q4, q5, q6, q7, q8, q9, q10
from rpcprobe_interrupt import q11, q12, q13, q14, q15, q16, q17
from rpcprobe_pi import AGENT_DIR, DUMP, ROOT, SESSIONS, Record

QUESTIONS: dict[str, Callable[[], Record]] = {
    "q1": q1,
    "q2": q2,
    "q3": q3,
    "q4": q4,
    "q5": q5,
    "q6": q6,
    "q7": q7,
    "q8": q8,
    "q9": q9,
    "q10": q10,
    "q11": q11,
    "q12": q12,
    "q13": q13,
    "q14": q14,
    "q15": q15,
    "q16": q16,
    "q17": q17,
}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("question", choices=sorted(QUESTIONS))
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)
    # 每个问题从空的会话目录开始（同一题再跑一遍时不接着上次的会话）。
    shutil.rmtree(SESSIONS, ignore_errors=True)
    for folder in (ROOT, SESSIONS, DUMP):
        folder.mkdir(parents=True, exist_ok=True)
    # 每个问题从干净的设置目录开始：只有模型文件（宿主机放在 <根目录>/models.json）。
    shutil.rmtree(AGENT_DIR, ignore_errors=True)
    AGENT_DIR.mkdir()
    shutil.copy(ROOT / "models.json", AGENT_DIR / "models.json")
    (ROOT / "context.md").write_text("MARK-GIVEN-CONTEXT\n")
    started = time.monotonic()
    try:
        result = {"ok": True, **QUESTIONS[args.question]()}
    except Exception as error:  # 记下来交给宿主机，判成「没跑完」
        result = {"ok": False, "error": f"{type(error).__name__}: {error}"}
    result["seconds"] = round(time.monotonic() - started, 1)
    args.out.write_text(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
