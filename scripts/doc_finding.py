"""一条检查结果。放行名单按 `ref` 认；`kind` 不是 `ref` 的不能放行。"""

from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class Finding:
    path: str
    line: int
    ref: str  # 放行时写的引用原文
    message: str
    hints: list[str] = field(default_factory=list)  # 以「$ 」开头的是可以照着执行的命令
    kind: str = "ref"  # ref：文档引用；skill、plugin：skill 列表、biome 规则名（不能放行）
