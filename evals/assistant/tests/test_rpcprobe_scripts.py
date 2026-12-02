"""探针（#539）拷进探针容器的文件：`aeval/rpcprobe.py` 的 `SCRIPTS` 逐个拷到容器里的同一个目录，
入口 `rpcprobe_run.py` 以脚本运行，从同目录 import 别的 `rpcprobe_*.py`。漏登记一个文件，
容器里一启动就 ImportError，但只有升级 pi 时的实跑才碰得到，所以在这里守着。
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

from aeval.rpcprobe import SCRIPTS

CONTAINER = Path(__file__).parent.parent / "container"


def test_the_copied_scripts_start_on_their_own(tmp_path: Path) -> None:
    # 和探针容器里一样：只有 SCRIPTS 里的文件，在别的目录下以脚本运行，搜索路径里没有仓库。
    probe = tmp_path / "probe"
    probe.mkdir()
    for name in SCRIPTS:
        shutil.copy(CONTAINER / name, probe / name)
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    done = subprocess.run(
        [sys.executable, str(probe / "rpcprobe_run.py"), "--help"],
        cwd=elsewhere,
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert done.returncode == 0, done.stderr
    assert "q17" in done.stdout


def test_scripts_match_the_container_folder() -> None:
    probe_files = {p.name for p in CONTAINER.iterdir() if p.name.startswith("rpcprobe")}
    assert probe_files <= set(SCRIPTS)
    assert all((CONTAINER / name).is_file() for name in SCRIPTS)
