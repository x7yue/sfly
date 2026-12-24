#!/usr/bin/env bash
# 安全清理本地闲置开发环境资源（#1454）：
#   bash scripts/dev-housekeep.sh [--dry-run | --apply] [--no-pg | --pg-only] [--idle-minutes <N>] [--repo <dir>]
#
# 默认模式为 --dry-run（只报告、不删除任何内容）。
# 1. Worktree 清理：仅针对已合入 origin/dev 或 origin/main、且 git status 完全干净的闲置 worktree；
#    绝不动主仓库、当前所在 worktree、locked worktree、存在未提交改动或进行中 git 操作的 worktree，
#    删除时执行 `git worktree remove` 且不加 `--force`，也不执行全局 `git worktree prune`。
# 2. PostgreSQL 清理（可选）：仅针对本机测试 PostgreSQL 中闲置超过 N 分钟（默认 60）、
#    且在 pg_stat_activity 中无活跃连接的 `sfly_test_*` 孤儿库；
#    逐个执行 `DROP DATABASE IF EXISTS "<db>"`，严禁使用 `WITH (FORCE)`。
set -euo pipefail

usage() {
	cat <<'EOF' >&2
用法：bash scripts/dev-housekeep.sh [选项]

选项：
  --dry-run             只报告可清理对象，不执行删除（默认）
  --apply               实际执行安全清理
  --no-pg               跳过本机 PostgreSQL 孤儿库检查/清理
  --pg-only             仅检查/清理本机 PostgreSQL 孤儿库，跳过 worktree
  --idle-minutes <N>    PostgreSQL 孤儿库闲置时间阈值（分钟，默认 60）
  --repo <dir>          指定仓库路径（默认当前 git 仓库根目录）
  -h, --help            显示本帮助
EOF
}

mode=dry-run
check_worktrees=1
check_pg=1
idle_minutes=${SFLY_HOUSEKEEP_IDLE_MINUTES:-60}
repo_arg=${SFLY_HOUSEKEEP_REPO:-}

while (($# > 0)); do
	case $1 in
	--dry-run)
		mode=dry-run
		;;
	--apply)
		mode=apply
		;;
	--no-pg)
		check_pg=0
		;;
	--pg-only)
		check_worktrees=0
		check_pg=1
		;;
	--idle-minutes)
		shift
		if (($# == 0)) || [[ ! $1 =~ ^[0-9]+$ ]] || (($1 < 1)); then
			echo "dev-housekeep：--idle-minutes 需要正整数" >&2
			exit 2
		fi
		idle_minutes=$1
		;;
	--repo)
		shift
		if (($# == 0)) || [[ -z $1 ]]; then
			echo "dev-housekeep：--repo 需要目录路径" >&2
			exit 2
		fi
		repo_arg=$1
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		echo "dev-housekeep：未知参数 $1" >&2
		usage
		exit 2
		;;
	esac
	shift
done

if [[ ! $idle_minutes =~ ^[0-9]+$ ]] || ((idle_minutes < 1)); then
	echo "dev-housekeep：SFLY_HOUSEKEEP_IDLE_MINUTES 需要正整数（当前：${idle_minutes}）" >&2
	exit 2
fi

canonical_dir() {
	local dir=$1
	if [[ -d $dir ]]; then
		(cd "$dir" && pwd -P)
	else
		printf '%s\n' "$dir"
	fi
}

has_in_progress_git_op() {
	local wt_path=$1
	local git_dir
	git_dir=$(git -C "$wt_path" rev-parse --git-dir 2>/dev/null || true)
	[[ -n $git_dir ]] || return 0
	if [[ $git_dir != /* ]]; then
		git_dir="${wt_path}/${git_dir}"
	fi
	local marker
	for marker in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD BISECT_LOG rebase-merge rebase-apply; do
		if [[ -e "${git_dir}/${marker}" ]]; then
			return 0
		fi
	done
	return 1
}

clean_worktrees() {
	local repo
	if [[ -n $repo_arg ]]; then
		repo=$(canonical_dir "$repo_arg")
	else
		repo=$(canonical_dir "$(git rev-parse --show-toplevel)")
	fi

	local current_wt=""
	if current_wt=$(git rev-parse --show-toplevel 2>/dev/null); then
		current_wt=$(canonical_dir "$current_wt")
	fi

	local merged_refs_raw=${SFLY_HOUSEKEEP_MERGED_REFS:-"origin/dev origin/main"}
	local valid_refs=()
	local valid_ref_count=0
	local ref
	while IFS= read -r ref; do
		[[ -n $ref ]] || continue
		if git -C "$repo" rev-parse -q --verify "${ref}^{commit}" >/dev/null 2>&1; then
			valid_refs+=("$ref")
			valid_ref_count=$((valid_ref_count + 1))
		fi
	done < <(printf '%s\n' "$merged_refs_raw" | tr ' ' '\n')

	printf '== Worktree 清理（模式：%s）==\n' "$mode"
	if ((valid_ref_count == 0)); then
		printf '跳过：仓库中未找到目标基准引用（%s），无法判断是否已合入。\n' "$merged_refs_raw"
		return 0
	fi

	local main_wt=""
	local wt_path="" wt_head="" wt_branch="" wt_locked=0 wt_prunable=0
	local eligible_count=0 removed_count=0 skipped_count=0

	process_wt_entry() {
		[[ -n $wt_path ]] || return 0
		local norm_path
		norm_path=$(canonical_dir "$wt_path")
		if [[ -z $main_wt ]]; then
			main_wt=$norm_path
			printf '  [保留] %s（主仓库，永不清理）\n' "$wt_path"
			skipped_count=$((skipped_count + 1))
			return 0
		fi

		local label=${wt_branch:-detached}
		if [[ -d "${wt_path}/.git" ]]; then
			printf '  [保留] %s（%s：包含 .git 目录的主工作区）\n' "$wt_path" "$label"
			skipped_count=$((skipped_count + 1))
			return 0
		fi
		if ((wt_prunable)) || [[ ! -d $wt_path ]]; then
			printf '  [保留] %s（%s：目录不存在或已失效，不自动 prune）\n' "$wt_path" "$label"
			skipped_count=$((skipped_count + 1))
			return 0
		fi
		if ((wt_locked)); then
			printf '  [保留] %s（%s：worktree 已锁定）\n' "$wt_path" "$label"
			skipped_count=$((skipped_count + 1))
			return 0
		fi
		if [[ -n $current_wt && $norm_path == "$current_wt" ]]; then
			printf '  [保留] %s（%s：当前所在 worktree）\n' "$wt_path" "$label"
			skipped_count=$((skipped_count + 1))
			return 0
		fi
		if has_in_progress_git_op "$wt_path"; then
			printf '  [保留] %s（%s：存在进行中的 git 操作）\n' "$wt_path" "$label"
			skipped_count=$((skipped_count + 1))
			return 0
		fi

		local status_out
		if ! status_out=$(git -C "$wt_path" status --porcelain --untracked-files=all 2>/dev/null); then
			printf '  [保留] %s（%s：无法读取 git status）\n' "$wt_path" "$label"
			skipped_count=$((skipped_count + 1))
			return 0
		fi
		if [[ -n $status_out ]]; then
			printf '  [保留] %s（%s：dirty，存在未提交或未跟踪改动）\n' "$wt_path" "$label"
			skipped_count=$((skipped_count + 1))
			return 0
		fi

		if [[ -z $wt_head ]]; then
			printf '  [保留] %s（%s：无有效 HEAD 提交）\n' "$wt_path" "$label"
			skipped_count=$((skipped_count + 1))
			return 0
		fi

		local merged_into=""
		local check_ref
		for check_ref in "${valid_refs[@]}"; do
			if git -C "$repo" merge-base --is-ancestor "$wt_head" "$check_ref" 2>/dev/null; then
				merged_into=$check_ref
				break
			fi
		done
		if [[ -z $merged_into ]]; then
			printf '  [保留] %s（%s：尚未合入 %s）\n' "$wt_path" "$label" "$merged_refs_raw"
			skipped_count=$((skipped_count + 1))
			return 0
		fi

		eligible_count=$((eligible_count + 1))
		if [[ $mode == apply ]]; then
			if git -C "$repo" worktree remove "$wt_path"; then
				printf '  [已清理] %s（%s，已合入 %s）\n' "$wt_path" "$label" "$merged_into"
				removed_count=$((removed_count + 1))
			else
				printf '  [跳过] %s（git worktree remove 拒绝删除）\n' "$wt_path" >&2
			fi
		else
			printf '  [待清理] %s（%s，已合入 %s，git status 干净）\n' "$wt_path" "$label" "$merged_into"
		fi
	}

	local line
	while IFS= read -r line || [[ -n $line ]]; do
		if [[ -z $line ]]; then
			process_wt_entry
			wt_path="" wt_head="" wt_branch="" wt_locked=0 wt_prunable=0
			continue
		fi
		case $line in
		"worktree "*) wt_path=${line#"worktree "} ;;
		"HEAD "*) wt_head=${line#"HEAD "} ;;
		"branch "*) wt_branch=${line#"branch refs/heads/"} ;;
		"locked"*) wt_locked=1 ;;
		"prunable"*) wt_prunable=1 ;;
		esac
	done < <(git -C "$repo" worktree list --porcelain)
	process_wt_entry

	if [[ $mode == apply ]]; then
		printf 'Worktree 汇总：符合条件 %d 个，已清理 %d 个，保留 %d 个。\n' "$eligible_count" "$removed_count" "$skipped_count"
	else
		printf 'Worktree 汇总：可安全清理 %d 个，保留 %d 个（追加 --apply 执行清理）。\n' "$eligible_count" "$skipped_count"
	fi
}

run_psql() {
	local sql=$1
	if [[ -n ${SFLY_HOUSEKEEP_PSQL_CMD:-} ]]; then
		"$SFLY_HOUSEKEEP_PSQL_CMD" "$sql"
		return $?
	fi
	if command -v psql >/dev/null 2>&1; then
		local pg_url=${SFLY_HOUSEKEEP_PG_URL:-${DATABASE_URL:-postgres://sfly:sfly@127.0.0.1:5432/postgres}}
		psql "$pg_url" -v ON_ERROR_STOP=1 -tAc "$sql"
		return $?
	fi
	local pg_container=${SFLY_HOUSEKEEP_PG_CONTAINER:-sfly-pg}
	local pg_user=${SFLY_HOUSEKEEP_PG_USER:-sfly}
	if command -v docker >/dev/null 2>&1; then
		local running
		running=$(docker ps --filter "name=^/${pg_container}$" --filter status=running --format '{{.Names}}' 2>/dev/null || true)
		if [[ $running == "$pg_container" ]]; then
			docker exec "$pg_container" psql -U "$pg_user" -d postgres -v ON_ERROR_STOP=1 -tAc "$sql"
			return $?
		fi
	fi
	return 127
}

clean_pg_databases() {
	printf '== PostgreSQL 孤儿库清理（模式：%s，闲置阈值：%d 分钟）==\n' "$mode" "$idle_minutes"

	local query
	query="SELECT d.datname
FROM pg_database d
WHERE d.datname LIKE 'sfly\\_test\\_%' ESCAPE '\\'
  AND NOT d.datistemplate
  AND NOT EXISTS (
    SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname
  )
  AND COALESCE(
    (SELECT max((pg_stat_file('base/' || d.oid || '/' || f, true)).modification)
     FROM pg_ls_dir('base/' || d.oid) AS f),
    (pg_stat_file('base/' || d.oid || '/PG_VERSION', true)).modification
  ) < now() - make_interval(mins => ${idle_minutes})
ORDER BY d.datname;"

	local db_list=""
	local rc=0
	db_list=$(run_psql "$query" 2>&1) || rc=$?
	if ((rc == 127)); then
		printf '跳过：未检测到可用 psql 或运行中的 %s 容器。\n' "${SFLY_HOUSEKEEP_PG_CONTAINER:-sfly-pg}"
		return 0
	fi
	if ((rc != 0)); then
		printf '跳过：无法查询本机 PostgreSQL（退出码 %d）：%s\n' "$rc" "$db_list" >&2
		return 0
	fi

	local eligible_count=0 dropped_count=0 failed_count=0
	local db
	while IFS= read -r db; do
		[[ -n $db ]] || continue
		if [[ ! $db =~ ^sfly_test_[A-Za-z0-9_]+$ ]]; then
			printf '  [跳过] 忽略非预期库名：%s\n' "$db" >&2
			continue
		fi
		eligible_count=$((eligible_count + 1))
		if [[ $mode == apply ]]; then
			# 严禁加 WITH (FORCE)：若期间有新连接进入，让 PostgreSQL 拒绝删除。
			if run_psql "DROP DATABASE IF EXISTS \"${db}\";" >/dev/null 2>&1; then
				printf '  [已删除] %s\n' "$db"
				dropped_count=$((dropped_count + 1))
			else
				printf '  [跳过] %s（可能已有新连接，未使用 FORCE）\n' "$db" >&2
				failed_count=$((failed_count + 1))
			fi
		else
			printf '  [待删除] %s（闲置超过 %d 分钟且无活跃连接）\n' "$db" "$idle_minutes"
		fi
	done <<<"$db_list"

	if [[ $mode == apply ]]; then
		printf 'PostgreSQL 汇总：符合条件 %d 个，已删除 %d 个，跳过 %d 个。\n' "$eligible_count" "$dropped_count" "$failed_count"
	else
		printf 'PostgreSQL 汇总：可安全删除 %d 个 sfly_test_* 孤儿库（追加 --apply 执行清理）。\n' "$eligible_count"
	fi
}

if ((check_worktrees)); then
	clean_worktrees
fi
if ((check_pg)); then
	if ((check_worktrees)); then
		printf '\n'
	fi
	clean_pg_databases
fi
