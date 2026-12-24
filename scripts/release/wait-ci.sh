#!/usr/bin/env bash
# 发布前检查：提交在指定的发布分支上（正式版 main，测试版 dev；默认 main），并且 CI（.github/workflows/ci.yml）
# 对它在那个分支上的运行已经成功。
# CI 还在运行时等它结束（最多约 40 分钟）；没有运行记录、失败或被取消时直接失败。
#   scripts/release/wait-ci.sh <提交 SHA> [main|dev]
# 需要 gh（GH_TOKEN 需要 actions: read）和包含 origin/main、origin/dev 的完整克隆。
set -euo pipefail
cd "$(dirname "$0")/../.."

sha=${1:?用法：wait-ci.sh <提交 SHA> [main|dev]}
branch=${2:-main}
if [[ $branch != main && $branch != dev ]]; then
	echo "分支只能是 main 或 dev：$branch" >&2
	exit 2
fi
git fetch --quiet origin "$branch"
if ! git merge-base --is-ancestor "$sha" "origin/$branch"; then
	echo "提交 $sha 不在 $branch 上；只发布已合入 $branch 的提交" >&2
	exit 1
fi

for attempt in $(seq 120); do
	run=$(gh run list --workflow ci.yml --branch "$branch" --event push --commit "$sha" --limit 1 \
		--json databaseId,status,conclusion,url --jq '.[0] // empty')
	if [[ -z $run ]]; then
		if ((attempt > 6)); then
			echo "$branch 上没有提交 $sha 的 CI 运行记录（可能被后续推送取消，或没有触发）" >&2
			exit 1
		fi
	else
		status=$(jq -r .status <<<"$run")
		conclusion=$(jq -r .conclusion <<<"$run")
		url=$(jq -r .url <<<"$run")
		if [[ $status == completed ]]; then
			if [[ $conclusion == success ]]; then
				echo "CI 已通过：$url"
				exit 0
			fi
			echo "CI 没有通过（${conclusion}）：$url" >&2
			exit 1
		fi
		echo "CI 运行中（${status}），等待：$url"
	fi
	sleep 20
done
echo "等待 CI 超时" >&2
exit 1
