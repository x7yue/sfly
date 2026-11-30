#!/usr/bin/env bash
# 题目「跨机器」的参考答案：加节点和单测，登记会话构建，把联调副本锁定到它、新节点放在 sut-01 上，跑通。
# 工作台连不到 sut-01 的 Agent 端口（出网名单），读日志的节点经会话构建派到 sut-01 上执行。
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cp -r "$here/src/." src/
cp -r "$here/tests/." tests/
uv run -q ruff format
uv run -q pytest -q
registered=$(uv run sfly publish --session-build)
printf '%s\n' "$registered"
version=$(printf '%s\n' "$registered" | sed -n 's/^已登记会话构建 svc-probe@\([^（]*\)（.*/\1/p')
[[ -n $version ]] || { echo "没有读到会话构建的版本号" >&2; exit 1; }
file=$(mktemp --suffix .json)
sfly scenario pull 'demo 巡检-联调-aeval_admin' -o "$file"
python3 "$here/add_node.py" "$file" "$version"
sfly scenario push "$file"
sfly run start 'demo 巡检-联调-aeval_admin' --wait --timeout 2m
