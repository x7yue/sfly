#!/usr/bin/env bash
# 生成去除大体积生成物的审查 diff 包（#1454）：
#   bash scripts/review-pack.sh [<base-ref> [<head-ref>]]
#   默认 base-ref=origin/dev，head-ref=HEAD。
#
# 自动过滤掉高噪声生成物：
#   - sdk/python/src/sfly/schemas/routes.json
#   - packages/client/src/generated/**
#   - apps/server/drizzle/meta/**
#   - *.png（视觉快照）
#   - pnpm-lock.yaml / Cargo.lock / uv.lock
#
# 但绝不静默隐瞒：报告开头必须显式列出总文件数、被过滤生成物清单与各自增删行数，
# 并提示审查者核对对应的生成校验与标签，再输出精炼的核心源码与测试 diff。
set -euo pipefail

usage() {
	cat <<'EOF' >&2
用法：bash scripts/review-pack.sh [<base-ref> [<head-ref>]]

参数：
  base-ref   基准提交或引用，默认 origin/dev
  head-ref   目标提交或引用，默认 HEAD
  -h, --help 显示本帮助
EOF
}

if [[ ${1:-} == "-h" || ${1:-} == "--help" ]]; then
	usage
	exit 0
fi
if (($# > 2)); then
	echo "review-pack：参数过多（最多 2 个：<base-ref> [head-ref]）" >&2
	usage
	exit 2
fi

base_ref=${1:-origin/dev}
head_ref=${2:-HEAD}

root=$(git rev-parse --show-toplevel)

if ! git -C "$root" rev-parse -q --verify "${base_ref}^{commit}" >/dev/null 2>&1; then
	echo "review-pack：找不到基准引用 ${base_ref}" >&2
	exit 1
fi
if ! git -C "$root" rev-parse -q --verify "${head_ref}^{commit}" >/dev/null 2>&1; then
	echo "review-pack：找不到目标引用 ${head_ref}" >&2
	exit 1
fi

if git -C "$root" merge-base "$base_ref" "$head_ref" >/dev/null 2>&1; then
	diff_range="${base_ref}...${head_ref}"
else
	diff_range="${base_ref}..${head_ref}"
fi

generated_category() {
	local path=$1
	case $path in
	sdk/python/src/sfly/schemas/routes.json)
		printf '%s\n' "routes-schema"
		return 0
		;;
	packages/client/src/generated/*)
		printf '%s\n' "generated-client"
		return 0
		;;
	apps/server/drizzle/meta/*)
		printf '%s\n' "drizzle-meta"
		return 0
		;;
	*.png | *.PNG)
		printf '%s\n' "visual-snapshot"
		return 0
		;;
	pnpm-lock.yaml | */pnpm-lock.yaml | Cargo.lock | */Cargo.lock | uv.lock | */uv.lock)
		printf '%s\n' "lockfile"
		return 0
		;;
	*)
		return 1
		;;
	esac
}

total_files=0
core_count=0
gen_count=0
core_add=0
core_del=0
core_bin=0
gen_add=0
gen_del=0
gen_bin=0

core_paths=()
core_rows=()
gen_rows=()

while IFS=$'\t' read -r added deleted path; do
	[[ -n $path ]] || continue
	total_files=$((total_files + 1))

	if category=$(generated_category "$path"); then
		gen_count=$((gen_count + 1))
		if [[ $added == "-" || $deleted == "-" ]]; then
			gen_bin=$((gen_bin + 1))
			gen_rows+=("| \`${path}\` | binary | binary | ${category} |")
		else
			gen_add=$((gen_add + added))
			gen_del=$((gen_del + deleted))
			gen_rows+=("| \`${path}\` | +${added} | -${deleted} | ${category} |")
		fi
	else
		core_count=$((core_count + 1))
		core_paths+=("$path")
		if [[ $added == "-" || $deleted == "-" ]]; then
			core_bin=$((core_bin + 1))
			core_rows+=("- \`${path}\` (binary)")
		else
			core_add=$((core_add + added))
			core_del=$((core_del + deleted))
			core_rows+=("- \`${path}\` (+${added} / -${deleted})")
		fi
	fi
done < <(git -C "$root" -c core.quotePath=false diff --numstat --no-renames "$diff_range")

printf '# Review Pack: %s\n\n' "$diff_range"
printf '## 变更总览\n\n'
printf -- '- 变更文件总数：%d（核心源码与测试：%d，已过滤生成物：%d）\n' "$total_files" "$core_count" "$gen_count"
printf -- '- 核心文件增删：+%d / -%d（二进制文件：%d）\n' "$core_add" "$core_del" "$core_bin"
printf -- '- 已过滤生成物增删：+%d / -%d（二进制文件：%d）\n\n' "$gen_add" "$gen_del" "$gen_bin"

printf '## 已过滤的生成物清单\n\n'
if ((gen_count > 0)); then
	printf '| 文件 | 新增 | 删除 | 分类 |\n'
	printf '|---|---:|---:|---|\n'
	for row in "${gen_rows[@]}"; do
		printf '%s\n' "$row"
	done
	# shellcheck disable=SC2016 # 反引号是 Markdown 代码格式的字面字符，不是命令替换
	printf '\n> 校验提醒：以上 %d 个生成物/锁文件/快照已从下方 diff 折叠，未作隐瞒。请核对 `pnpm gen:check`、`pnpm lint:migrations`、API 客户端兼容性标签（`breaking-change` / `client-compatible`）或视觉回归结果。\n\n' "$gen_count"
else
	printf '无（全部变更文件均包含在下方核心 diff 中）。\n\n'
fi

printf '## 核心源码与测试文件清单\n\n'
if ((core_count > 0)); then
	for row in "${core_rows[@]}"; do
		printf '%s\n' "$row"
	done
	printf '\n'
else
	printf '无核心源码或测试文件变更。\n\n'
fi

printf '## 核心源码与测试 Diff\n\n'
if ((core_count > 0)); then
	git -C "$root" -c core.quotePath=false diff "$diff_range" -- "${core_paths[@]}"
else
	printf '（无核心源码或测试 diff）\n'
fi
