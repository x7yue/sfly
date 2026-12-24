#!/usr/bin/env bash
# 发布版本号：Agent、SDK 运行时、控制面和 API 客户端共用一个版本号（控制面按「Agent 版本 == SDK wheel 版本」
# 给 Agent 下发 SDK，见 apps/server/src/sdk/sdk-wheels.ts；API 客户端和控制面同版本，ADR 0022）。
#
#   version.sh show                         列出各文件里的版本号
#   version.sh check [vX.Y.Z | vX.Y.Z+beta.N]
#                                           各文件版本号一致（给出 tag 时还要与 tag 一致，并且正式版要求发版性能报告
#                                           docs/perf/X.Y.Z/report.json 已提交、版本号与 tag 一致；控制面最低支持的
#                                           Agent 版本总是上一个稳定 Release），否则失败
#   version.sh check-beta <X.Y.Z+beta.N | vX.Y.Z+beta.N>
#                                           校验测试版版本号格式，并确认 MIN_AGENT_VERSION 等于基础版本对应的
#                                           上一个稳定 Release（不要求仓库文件已改为该版本，也不要求性能报告；
#                                           用于构建期注入式测试版发布 release-beta.yml）
#   version.sh set X.Y.Z | X.Y.Z+beta.N     改写全部版本号，并同步更新 Cargo.lock 和 uv.lock 里的工作区条目
#   version.sh image-tag [版本]             输出镜像标签：X.Y.Z 原样，X.Y.Z+beta.N 写成 X.Y.Z-beta.N（docker tag
#                                           不能含 +）。不给版本时取当前版本号
#
# 支持正式版 X.Y.Z 和测试版 X.Y.Z+beta.N（docs/agents/branching-and-release.md「测试版发布」）。
# 测试版用 + 本地版本段：Cargo、uv build（sfly-0.6.0+beta.1-py3-none-any.whl）和 npm pack
# （sfly-client-0.6.0+beta.1.tgz）都原样保留；用 - 的话 Python 会规范成 0.6.0b1，控制面的精确版本比较对不上，
# Agent 拿不到 SDK。其他预发布写法（0.2.0-rc.1 / 0.2.0rc1 等）在 Cargo 和 Python 里写法不同，不支持。
set -euo pipefail
cd "$(dirname "$0")/../.."

CARGO=agent/Cargo.toml
PYPROJECT=sdk/python/pyproject.toml
PYINIT=sdk/python/src/sfly/__init__.py
SERVER=apps/server/package.json
CLIENT=packages/client/package.json
CLIENT_TS=packages/client/src/version.ts
CARGO_LOCK=Cargo.lock
UV_LOCK=uv.lock
SEMVER='^[0-9]+\.[0-9]+\.[0-9]+$'
BETA='^[0-9]+\.[0-9]+\.[0-9]+\+beta\.[0-9]+$'
RELEASE='^[0-9]+\.[0-9]+\.[0-9]+(\+beta\.[0-9]+)?$'
MIN_AGENT=apps/server/src/agents/min-agent-version.ts

# 花括号里的命令以分号结尾、不用 sed -i：这样 GNU sed 和 macOS 的 BSD sed 都能用。
toml_version() { sed -nE '/^\[(package|project)\]/,/^\[/{s/^version = "([^"]*)".*/\1/p;}' "$1" | head -n1; }
edit() { sed -E "$2" "$1" >"$1.tmp" && mv "$1.tmp" "$1"; }
read_versions() {
	printf '%s\t%s\n' \
		"$CARGO" "$(toml_version "$CARGO")" \
		"$PYPROJECT" "$(toml_version "$PYPROJECT")" \
		"$PYINIT" "$(sed -nE 's/^__version__ = "([^"]*)".*/\1/p' "$PYINIT")" \
		"$SERVER" "$(node -p "require('./$SERVER').version")" \
		"$CLIENT" "$(node -p "require('./$CLIENT').version")" \
		"$CLIENT_TS" "$(sed -nE 's/^export const CLIENT_VERSION = "([^"]*)".*/\1/p' "$CLIENT_TS")"
}

cmd_show() { read_versions; }

# 发版前必跑性能测试（docs/agents/branching-and-release.md「发版」）：在 release/X.Y.Z 分支上 `pnpm perf --release`，
# 通过后它把报告存进 docs/perf/X.Y.Z/。0.4.0 漏过一次，所以发版的 tag 检查要求这份报告已经提交、版本号对得上。
check_perf_report() {
	local version=$1 report=docs/perf/$1/report.json found
	if [[ ! -f $report ]]; then
		echo "$report 不存在：发版前必须跑性能测试。在 release/$version 分支上提交版本号之后运行 pnpm perf --release（约 10 分钟），" >&2
		echo "把存进去的 docs/perf/$version/ 提交进发版 PR；不通过时先修复再重跑（docs/agents/branching-and-release.md「发版」）。" >&2
		exit 1
	fi
	# shellcheck disable=SC2016 # 单引号里是 JS 代码
	if ! found=$(node -e '
		const report = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
		process.stdout.write(String(report?.version?.sfly ?? ""));
	' "$report" 2>/dev/null); then
		echo "$report 不是 JSON，读不出 version.sfly：它由 pnpm perf --release 写入，不要手动修改或从别处复制（docs/perf/README.md）。" >&2
		exit 1
	fi
	if [[ $found != "$version" ]]; then
		echo "$report 的 version.sfly 是 '$found'，应为 '$version'：这不是 $version 的发版性能报告。" >&2
		echo "在 release/$version 分支上提交之后运行 pnpm perf --release，重新生成 docs/perf/$version/（不要手动修改或从别处复制）。" >&2
		exit 1
	fi
}

# 控制面最低支持的 Agent 版本是上一个 Release（#436，docs/ARCHITECTURE.md §5.5「最低支持的 Agent 版本」）：发 X.Y.Z（或测试版
# X.Y.Z+beta.N）时它要等于低于 X.Y.Z 的最高的稳定 Release tag vA.B.C（测试版按基础版本 X.Y.Z 找，测试版 tag 不算；
# 发版工作流 checkout 时带全部 tag）。还没有更早的 Release 时不查。
check_min_agent_version() {
	local version=$1 base=${1%%+*} tags previous min
	if ! tags=$(git tag -l 'v*' 2>/dev/null); then
		echo "读不到 git tag：发版检查要找上一个 Release（checkout 时带上全部 tag，fetch-depth: 0）" >&2
		exit 1
	fi
	previous=$(printf '%s\n%s\n' "$base" "$tags" | sed 's/^v//' | grep -E "$SEMVER" | sort -uV | grep -x -B1 "$base" | head -n1)
	[[ $previous == "$base" ]] && return 0
	min=$(sed -nE 's/^export const MIN_AGENT_VERSION = "([^"]*)";$/\1/p' "$MIN_AGENT")
	if [[ $min != "$previous" ]]; then
		echo "$MIN_AGENT 的 MIN_AGENT_VERSION 是 '$min'，应为上一个 Release '$previous'：控制面最低支持上一个 Release 起的 Agent。" >&2
		echo "在发版 PR 里把它改成 \"$previous\"，并删掉只为更旧的 Agent 留的兼容分支（docs/agents/branching-and-release.md「发版」）。" >&2
		exit 1
	fi
}

cmd_check() {
	# 给了参数（哪怕是空串）就按 tag 检查：空的 tag 要报错，不能退化成不带参数的日常检查。
	local expected=${1:-} tagged=
	if (($#)); then
		tagged=1
		expected=${expected#refs/tags/}
		if [[ ! ${expected#v} =~ $RELEASE || $expected != v* ]]; then
			echo "tag 必须是 vX.Y.Z 或 vX.Y.Z+beta.N：$expected" >&2
			exit 1
		fi
		expected=${expected#v}
	fi
	local file version failed=0
	while IFS=$'\t' read -r file version; do
		[[ -z $expected ]] && expected=$version
		if [[ -z $version || $version != "$expected" ]]; then
			echo "$file 的版本号是 '$version'，应为 '$expected'" >&2
			failed=1
		fi
	done < <(read_versions)
	if ((failed)); then
		echo "用 'pnpm release:version set X.Y.Z' 统一版本号" >&2
		exit 1
	fi
	if [[ ! $expected =~ $RELEASE ]]; then
		echo "版本号必须是 X.Y.Z 或 X.Y.Z+beta.N：$expected" >&2
		exit 1
	fi
	if [[ -n $tagged ]]; then
		# 测试版不要求发版性能报告（docs/agents/branching-and-release.md「测试版发布」）。
		if [[ ! $expected =~ $BETA ]]; then
			check_perf_report "$expected"
		fi
		check_min_agent_version "$expected"
	fi
	echo "$expected"
}

cmd_check_beta() {
	local raw=${1:-} version
	version=${raw#refs/tags/}
	version=${version#v}
	if [[ ! $version =~ $BETA ]]; then
		echo "测试版版本号必须是 X.Y.Z+beta.N：${raw}" >&2
		exit 1
	fi
	check_min_agent_version "$version"
	echo "$version"
}

cmd_set() {
	local version=${1:?用法：version.sh set X.Y.Z | X.Y.Z+beta.N}
	if [[ ! $version =~ $RELEASE ]]; then
		echo "版本号必须是 X.Y.Z 或 X.Y.Z+beta.N（其他预发布写法不支持）：${version}" >&2
		exit 1
	fi
	edit "$CARGO" '/^\[package\]/,/^\[/{s/^version = "[^"]*"/version = "'"$version"'"/;}'
	edit "$PYPROJECT" '/^\[project\]/,/^\[/{s/^version = "[^"]*"/version = "'"$version"'"/;}'
	edit "$PYINIT" 's/^__version__ = "[^"]*"/__version__ = "'"$version"'"/'
	edit "$CLIENT_TS" 's/^(export const CLIENT_VERSION = ")[^"]*"/\1'"$version"'"/'
	# 工作区成员的版本号变化只影响锁文件里自身的 [[package]] 条目，直接原地改写：
	# 既与 `cargo update --offline --workspace` / `uv lock --offline` 逐字节一致，
	# 又能在冷缓存的 CI runner（release-beta.yml 构建期注入）里不依赖另一侧工具链即可完成。
	# shellcheck disable=SC2016 # 单引号里是 JS 代码，$1/$2 是正则替换的分组引用
	node -e '
		const fs = require("node:fs");
		const [version, serverFile, clientFile, cargoLock, uvLock] = process.argv.slice(1);
		for (const file of [serverFile, clientFile]) {
			const text = fs.readFileSync(file, "utf8");
			const next = text.replace(/("version":\s*)"[^"]*"/, `$1"${version}"`);
			if (next === text && !/"version":\s*"/.test(text)) {
				throw new Error(`${file} 中找不到 version 字段`);
			}
			fs.writeFileSync(file, next);
		}
		for (const [file, pkg] of [[cargoLock, "sfly-agent"], [uvLock, "sfly"]]) {
			if (!fs.existsSync(file)) {
				throw new Error(`锁文件 ${file} 不存在，无法同步 ${pkg} 的版本条目`);
			}
			const text = fs.readFileSync(file, "utf8");
			const re = new RegExp(`(\\[\\[package\\]\\]\\r?\\nname = "${pkg}"\\r?\\nversion = ")[^"]*(")`, "g");
			const matches = text.match(re);
			if (!matches || matches.length !== 1) {
				throw new Error(`${file} 中应恰好有 1 处 ${pkg} 的版本条目，实际匹配 ${matches ? matches.length : 0} 处`);
			}
			fs.writeFileSync(file, text.replace(re, `$1${version}$2`));
		}
	' "$version" "$SERVER" "$CLIENT" "$CARGO_LOCK" "$UV_LOCK"
	cmd_check >/dev/null
	echo "版本号已改为 ${version}："
	read_versions
}

# 镜像标签：docker tag 不能含 +，测试版 X.Y.Z+beta.N 写成 X.Y.Z-beta.N，正式版原样。
cmd_image_tag() {
	local version=${1:-}
	if [[ -z $version ]]; then
		version=$(cmd_check)
	fi
	if [[ ! $version =~ $RELEASE ]]; then
		echo "版本号必须是 X.Y.Z 或 X.Y.Z+beta.N：$version" >&2
		exit 1
	fi
	echo "${version//+/-}"
}

case ${1:-} in
show) cmd_show ;;
check) shift; cmd_check "$@" ;;
check-beta) cmd_check_beta "${2:-}" ;;
set) cmd_set "${2:-}" ;;
image-tag) cmd_image_tag "${2:-}" ;;
*)
	echo "用法：version.sh show | check [vX.Y.Z | vX.Y.Z+beta.N] | check-beta <X.Y.Z+beta.N> | set X.Y.Z | X.Y.Z+beta.N | image-tag [版本]" >&2
	exit 2
	;;
esac
