"""按源文件哈希决定要不要重新构建镜像：哈希记在镜像的标签上。"""

from __future__ import annotations

import hashlib
from pathlib import Path

from aeval import docker as d

SOURCE_LABEL = "sfly.aeval.source"


def source_hash(paths: list[Path], *extra: str) -> str | None:
    """构建一个镜像用到的源文件（目录取其中全部文件）的内容哈希；有文件不在（例如离线包里没有仓库的
    生成代码）时是 None：这时不知道镜像是不是旧的，用现有的。"""
    digest = hashlib.sha256()
    for item in extra:
        digest.update(item.encode())
    for path in paths:
        if not path.exists():
            return None
        files = sorted(f for f in path.rglob("*") if f.is_file()) if path.is_dir() else [path]
        for file in files:
            if "__pycache__" in file.parts:
                continue
            digest.update(file.name.encode())
            digest.update(file.read_bytes())
    return digest.hexdigest()[:16]


def image_source(image: str) -> str | None:
    result = d.docker(
        "image",
        "inspect",
        "--format",
        f'{{{{index .Config.Labels "{SOURCE_LABEL}"}}}}',
        image,
        check=False,
    )
    value = result.stdout.strip()
    # 没有这个标签时 docker 打印 <no value>。
    return value if result.returncode == 0 and value and value != "<no value>" else None


def needs_build(image: str, wanted: str | None) -> bool:
    """镜像不存在、或者它的源文件哈希和现在的不一样（改了 Dockerfile 或扩展）时要重新构建。"""
    if not d.exists("image", image):
        return True
    return wanted is not None and image_source(image) != wanted
