#!/usr/bin/env bash
# 文档的检查（`pnpm lint:docs`）：ADR 的编号和正文；文档里的路径、章节号、链接、pnpm 和 sfly 命令、手写的 HTTP 接口、环境变量名；
# 表格有没有分隔行（check_doc_tables.py，拦住被空行截断的表）；
# 仓库自带 skill 的目录布局（.agents/skills 里是真实文件，.claude/skills 里是指向它的软链接）
# 和 AGENTS.md「Agent skills」的列表；代码和文档里写的 biome 规则名要有对应的 biome-plugins/<名称>.grit；
# GLOSSARY.md 里不用的说法不再出现（check_terms.py：secret 参数的旧说法（敏感、保密、机密），
# 加上 GLOSSARY.md 各词条 `_Checked_` 行列的说法）。
# 中间两项都在 check_doc_references.py 里。
# 每一项都跑完再报，前一项失败不挡住后面的；推送前钩子和 CI 的 ts job 都跑它。
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

status=0
bash scripts/check-adr-numbers.sh || status=1
uv run --locked python scripts/check_doc_references.py || status=1
uv run --locked python scripts/check_doc_tables.py || status=1
uv run --locked python scripts/check_terms.py || status=1
exit "$status"
