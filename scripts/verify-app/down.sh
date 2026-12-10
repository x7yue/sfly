#!/usr/bin/env bash
# 清理 up.sh 启动的一套环境：只杀 state.env 里记录的进程组，删除独立数据库、数据目录、Agent 目录和登录（命令行的令牌、Cookie）。
# 证据目录 <运行目录>/evidence/（含 logs/）保留，最后打印它的路径。
# 用法：down.sh [运行目录]（默认 $SFLY_VERIFY_ROOT/current）。可重复运行。
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=preflight.sh
source "$HERE/preflight.sh"
require_linux
need psql "清理时要删掉这次验证建的数据库。Debian/Ubuntu：apt install postgresql-client。"

VERIFY_ROOT=${SFLY_VERIFY_ROOT:-$HOME/.local/state/sfly-verify}
RUN=$(readlink -f "${1:-$VERIFY_ROOT/current}")
[[ -f $RUN/state.env ]] || { echo "[down] 没有 $RUN/state.env" >&2; exit 1; }
# shellcheck disable=SC1091 # state.env 是 up.sh 运行时写的，检查时不存在
source "$RUN/state.env"

agent-browser --session "$BROWSER_SESSION" close >/dev/null 2>&1 || true

for pgid in $AGENT_PGID $SERVER_PGID; do
	if [[ -z $pgid ]] || ! kill -0 "$pgid" 2>/dev/null; then continue; fi
	kill -TERM -- "-$pgid" 2>/dev/null
	for _ in $(seq 20); do kill -0 "$pgid" 2>/dev/null || break; sleep 0.5; done
	kill -KILL -- "-$pgid" 2>/dev/null || true
done

psql "$ADMIN_URL" -qc "DROP DATABASE IF EXISTS \"$DB\" WITH (FORCE)" >/dev/null 2>&1 ||
	echo "[down] 删除数据库 $DB 失败，请手动删除" >&2
rm -rf "$RUN/data" "$RUN/agent" "$RUN/cli" "$RUN/cookies.txt"
[[ $(readlink -f "$VERIFY_ROOT/current") == "$RUN" ]] && rm -f "$VERIFY_ROOT/current"

echo "[down] 已清理。证据保留在 $RUN/evidence" >&2
