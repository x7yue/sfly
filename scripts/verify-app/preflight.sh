#!/usr/bin/env bash
# up.sh / down.sh / doctor.sh / publish-stub.sh 共用的前置检查（用 source 引入）：
#   require_linux   这套环境只能在 Linux 上跑（Agent 只能在 Linux 上编译，脚本用了 setsid 和 ss）。
#   need 命令 说明   缺这个命令行工具时打印说明并以 2 退出，不要等到脚本跑到一半才报错。
set -uo pipefail

# shellcheck disable=SC2034 # 引入它的脚本要用 REPO；按脚本位置推仓库根，不依赖 git（容器里的工作区副本也照用）
REPO=$(cd "$HERE/../.." && pwd -P)

require_linux() {
	[[ $(uname -s) == Linux ]] && return 0
	cat >&2 <<'EOF'
verify:app：这套环境只能在 Linux 上跑（Agent 只能在 Linux 上编译，脚本用了 setsid 和 ss）。
  在这台机器上用仓库的 Linux 容器（工具链与 CI 相同，PostgreSQL 在同网络的 sfly-linux-pg 里），
  启动、体检、清理要在同一次运行里做完：
      pnpm linux bash -c 'pnpm verify:app:up && pnpm verify:app:doctor; pnpm verify:app:down'
  分成几次 pnpm linux 不行：容器在命令结束时退出，里面起的进程一起没了。
EOF
	exit 2
}

need() { # 命令 说明
	command -v "$1" >/dev/null 2>&1 && return 0
	printf 'verify:app：需要 %s。%s\n' "$1" "$2" >&2
	exit 2
}
