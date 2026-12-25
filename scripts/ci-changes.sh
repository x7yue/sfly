#!/usr/bin/env bash
# CI 变更面分层与全量红线判定脚本（#1452）：零外部依赖（纯 bash 3.2+ 与 git），确定性输出
# GitHub Actions `changes` job 的 key=value 结果。
#
# 用法：
#   bash scripts/ci-changes.sh \
#     --event pull_request --ref refs/pull/1/merge --base-ref dev \
#     --draft false --labels "enhancement" --git-range origin/dev HEAD
#   bash scripts/ci-changes.sh --event pull_request --base-ref dev --files-file -
#
# 优先级：
#   1. 绝不降级的强制全量红线：push:main、PR base 为 main、workflow_dispatch、schedule、
#      带 ci:full 标签、未知事件、无法确定 diff/空 diff，以及 CI 自身基建红线
#      （.github/workflows/ci.yml / .github/actions/** / scripts/ci-changes.sh）——即使草稿 PR 也全量运行。
#   2. 代码/构建根配置红线（package.json / 锁文件 / 工具版本 / biome.json / knip.jsonc /
#      buf*.yaml / clippy.toml / 根目录 tsconfig*.json / biome-plugins/** / packages/schema/** /
#      proto/** / packages/proto/**）与未映射路径：
#      - 非草稿 PR（含转 Ready for review）、push:dev、push:main、PR base main、ci:full：强制全量。
#      - 目标非 main 且无 ci:full 的草稿 PR（且未命中 CI 自身红线）：走 draft-redline-light，
#        打开全部快速静态与包级检查（rust / py / ts / ts-test-packages，改文档时按第 5 步开 docs-guard），
#        跳过重型的 ts-test-server / package / e2e。
#   3. 受影响面按文件取并集：docs / apps/web / sdk/python & std / agent / apps/server /
#      packages/{orchestration,client} / deploy / scripts / 其他 workflow。
#   4. 普通草稿 PR 轻检（draft == true 且未命中红线）：跳过 e2e、package、ts-test-server，
#      仅保留对应变更面的快速静态与包级检查；转为 Ready for review 后按正常变更面运行。
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)

event=""
ref=""
base_ref=""
draft="false"
labels_raw=""
files_file=""
has_git_range=0
git_base=""
git_head=""
repo=$root

require_args() {
	local flag=$1 need=$2 have=$3
	if ((have < need)); then
		echo "ci-changes.sh：${flag} 缺少参数" >&2
		exit 2
	fi
}

while (($# > 0)); do
	case $1 in
	--event)
		require_args "$1" 2 "$#"
		event=$2
		shift 2
		;;
	--ref)
		require_args "$1" 2 "$#"
		ref=$2
		shift 2
		;;
	--base-ref)
		require_args "$1" 2 "$#"
		base_ref=$2
		shift 2
		;;
	--draft)
		require_args "$1" 2 "$#"
		draft=$2
		shift 2
		;;
	--labels)
		require_args "$1" 2 "$#"
		if [[ -n $labels_raw ]]; then
			labels_raw="${labels_raw}"$'\n'"${2}"
		else
			labels_raw=$2
		fi
		shift 2
		;;
	--label)
		require_args "$1" 2 "$#"
		if [[ -n $labels_raw ]]; then
			labels_raw="${labels_raw}"$'\n'"${2}"
		else
			labels_raw=$2
		fi
		shift 2
		;;
	--files-file)
		require_args "$1" 2 "$#"
		files_file=$2
		shift 2
		;;
	--git-range)
		require_args "$1" 3 "$#"
		has_git_range=1
		git_base=$2
		git_head=$3
		shift 3
		;;
	--repo)
		require_args "$1" 2 "$#"
		repo=$2
		shift 2
		;;
	*)
		echo "ci-changes.sh：未知参数：${1}" >&2
		exit 2
		;;
	esac
done

emit() {
	local mode=$1 reason=$2
	local r_rust=$3 r_py=$4 r_ts=$5 r_pkg_test=$6 r_srv_test=$7 r_pkg=$8 r_e2e=$9 r_docs=${10}
	printf 'mode=%s\n' "$mode"
	printf 'reason=%s\n' "$reason"
	printf 'run_rust=%s\n' "$r_rust"
	printf 'run_py=%s\n' "$r_py"
	printf 'run_ts=%s\n' "$r_ts"
	printf 'run_ts_test_packages=%s\n' "$r_pkg_test"
	printf 'run_ts_test_server=%s\n' "$r_srv_test"
	printf 'run_package=%s\n' "$r_pkg"
	printf 'run_e2e=%s\n' "$r_e2e"
	printf 'run_docs_guard=%s\n' "$r_docs"
	exit 0
}

emit_full() {
	emit full "$1" true true true true true true true false
}

has_label() {
	local target=$1 item trimmed
	local normalized
	normalized=$(printf '%s' "$labels_raw" | tr ',' '\n')
	while IFS= read -r item; do
		trimmed=$(printf '%s' "$item" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
		if [[ $trimmed == "$target" ]]; then
			return 0
		fi
	done <<<"$normalized"
	return 1
}

is_ci_infra_redline_path() {
	case $1 in
	.github/workflows/ci.yml | scripts/ci-changes.sh | .github/actions/*)
		return 0
		;;
	*)
		return 1
		;;
	esac
}

is_code_redline_path() {
	case $1 in
	package.json | pnpm-lock.yaml | pnpm-workspace.yaml | Cargo.toml | Cargo.lock | \
		pyproject.toml | uv.lock | .node-version | .python-version | .tool-versions | \
		rust-toolchain.toml | biome.json | knip.jsonc | buf.yaml | buf.gen.yaml | clippy.toml)
		return 0
		;;
	tsconfig*.json)
		# 仅仓库根目录的 tsconfig*.json（不含子目录斜杠）
		[[ $1 != */* ]] && return 0
		return 1
		;;
	biome-plugins/* | packages/schema/* | proto/* | packages/proto/*)
		return 0
		;;
	*)
		return 1
		;;
	esac
}

# 1. 事件级强制全量红线（绝不跳过）
case $event in
workflow_dispatch)
	emit_full "workflow_dispatch"
	;;
schedule)
	emit_full "schedule"
	;;
push)
	if [[ $ref == refs/heads/main || $ref == main ]]; then
		emit_full "push:main"
	fi
	;;
pull_request)
	if [[ $base_ref == main || $base_ref == refs/heads/main ]]; then
		emit_full "pr-base:main"
	fi
	if has_label "ci:full"; then
		emit_full "label:ci:full"
	fi
	;;
*)
	emit_full "event:${event:-unknown}"
	;;
esac

# 2. 获取变更文件列表；无法确定或空 diff 时保守回退全量
files=()
load_files_stream() {
	local line
	while IFS= read -r line; do
		line=${line%$'\r'}
		line=${line#./}
		[[ -n $line ]] || continue
		files+=("$line")
	done
}

if [[ -n $files_file ]]; then
	if [[ $files_file == - ]]; then
		load_files_stream
	else
		load_files_stream <"$files_file"
	fi
elif ((has_git_range)); then
	if [[ -z $git_base || -z $git_head || $git_base == 0000000000000000000000000000000000000000 ]]; then
		emit_full "missing-base-sha"
	fi
	if ! git -C "$repo" rev-parse -q --verify "${git_base}^{commit}" >/dev/null 2>&1 ||
		! git -C "$repo" rev-parse -q --verify "${git_head}^{commit}" >/dev/null 2>&1; then
		emit_full "unresolved-git-range"
	fi
	if [[ $event == push ]] &&
		! git -C "$repo" merge-base --is-ancestor "$git_base" "$git_head"; then
		emit_full "non-fast-forward-push"
	fi
	if ! diff_out=$(git -C "$repo" diff --name-only "${git_base}...${git_head}"); then
		emit_full "git-diff-failed"
	fi
	load_files_stream <<<"$diff_out"
else
	emit_full "no-file-source"
fi

if ((${#files[@]} == 0)); then
	emit_full "empty-diff"
fi

# 3. 逐文件映射受影响面（CI 自身红线立即强制全量；代码/根配置红线与未映射路径先记录，以便继续识别 CI 红线与文档改动）
run_rust=false
run_py=false
run_ts=false
run_ts_test_packages=false
run_ts_test_server=false
run_package=false
run_e2e=false
touched_docs=false
hit_code_redline=false
code_redline_reason=""

for file in "${files[@]}"; do
	if is_ci_infra_redline_path "$file"; then
		emit_full "redline:${file}"
	fi
	if is_code_redline_path "$file"; then
		hit_code_redline=true
		[[ -n $code_redline_reason ]] || code_redline_reason="redline:${file}"
		continue
	fi
	case $file in
	docs/* | .agents/* | .claude/*)
		touched_docs=true
		;;
	apps/web/*)
		run_ts=true
		run_ts_test_packages=true
		run_e2e=true
		;;
	apps/server/*)
		run_ts=true
		run_ts_test_packages=true
		run_ts_test_server=true
		run_package=true
		run_e2e=true
		;;
	agent/*)
		run_rust=true
		run_ts_test_server=true
		run_package=true
		;;
	sdk/python/* | std/*)
		run_py=true
		run_ts=true
		;;
	packages/orchestration/* | packages/client/*)
		run_ts=true
		run_ts_test_packages=true
		run_ts_test_server=true
		run_package=true
		run_e2e=true
		;;
	deploy/* | scripts/release/*)
		run_py=true
		run_ts=true
		run_package=true
		;;
	scripts/e2e-*)
		run_py=true
		run_ts=true
		run_e2e=true
		;;
	scripts/* | .github/workflows/*)
		run_py=true
		run_ts=true
		;;
	*.md)
		touched_docs=true
		;;
	*)
		hit_code_redline=true
		[[ -n $code_redline_reason ]] || code_redline_reason="unmapped:${file}"
		;;
	esac
done

# 4. 代码/根配置红线与草稿 PR 轻检（已排除 main、ci:full 与 CI 自身红线）：
#    草稿 PR 跳过 e2e 与重型集成/打包 job；命中代码/根配置红线或未映射路径时打开全部快速静态与包级检查，
#    非草稿 PR 或 push 则强制全量。
mode="filtered"
reason="path-filter"
if [[ $event == pull_request && $draft == true ]]; then
	mode="draft"
	if [[ $hit_code_redline == true ]]; then
		reason="draft-redline-light"
		run_rust=true
		run_py=true
		run_ts=true
		run_ts_test_packages=true
	else
		reason="draft-pr-light"
	fi
	run_e2e=false
	run_package=false
	run_ts_test_server=false
elif [[ $hit_code_redline == true ]]; then
	emit_full "$code_redline_reason"
fi

# 5. 文档守卫：改动了文档但全量 ts + py + ts-test-server 未全部运行时启用
run_docs_guard=false
if [[ $touched_docs == true ]]; then
	if [[ $run_ts != true || $run_py != true || $run_ts_test_server != true ]]; then
		run_docs_guard=true
	fi
fi

# 6. 保底：至少要有一个纳入 check 的 job 运行，绝不出现静默全跳
if [[ $run_rust != true && $run_py != true && $run_ts != true &&
	$run_ts_test_packages != true && $run_ts_test_server != true &&
	$run_package != true && $run_docs_guard != true ]]; then
	emit_full "no-check-job-selected"
fi

emit "$mode" "$reason" \
	"$run_rust" "$run_py" "$run_ts" "$run_ts_test_packages" "$run_ts_test_server" \
	"$run_package" "$run_e2e" "$run_docs_guard"
