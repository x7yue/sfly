#!/usr/bin/env bash
# buf breaking 检查：把当前 proto/ 与基线提交比较。
# 基线：环境变量 PROTO_BASE_REF（CI 中为 PR 的目标分支或 push 前的提交），默认 origin/main，再退回 main。
# 实际比较的是基线和当前提交的合并基点：PR 的签出比目标分支现在的提交旧时，别人刚加的字段不会被当成「被删」（#916）。
# 基线不存在或基线中还没有 proto/ 时跳过（例如契约第一次引入时）。
set -euo pipefail
cd "$(dirname "$0")/.."

ref="${PROTO_BASE_REF:-}"
if [[ -z "$ref" ]]; then
	if git rev-parse --verify --quiet origin/main >/dev/null; then ref=origin/main; else ref=main; fi
fi

if ! tip="$(git rev-parse --verify --quiet "${ref}^{commit}")"; then
	echo "proto:breaking: 基线 '$ref' 不存在，跳过" >&2
	exit 0
fi
# 历史不相连、没有合并基点时仍用基线本身：比较更严，不放过。
sha="$(git merge-base HEAD "$tip" 2>/dev/null || echo "$tip")"
if ! git cat-file -e "${sha}:proto" 2>/dev/null; then
	echo "proto:breaking: 基线 '$ref' ($sha) 中没有 proto/，跳过" >&2
	exit 0
fi

if [[ "$sha" == "$tip" ]]; then
	echo "proto:breaking: 与 $ref ($sha) 比较" >&2
else
	echo "proto:breaking: 与 $ref ($tip) 和当前提交的合并基点 ($sha) 比较" >&2
fi
exec buf breaking --against ".git#ref=${sha},depth=10000"
