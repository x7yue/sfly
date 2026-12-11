#!/usr/bin/env bash
# 启动一套独立的 sfly 验证环境：独立 PostgreSQL 库 + 从源码运行的控制面（托管刚构建的前端）+ 一个真实 Agent。
# 用法：up.sh [--no-build]
# 成功时最后一行打印 RUN=<运行目录>；运行目录里的 state.env 记录地址、端口、进程组和库名，doctor.sh / down.sh 读取它。
# 控制面对不带凭据的请求一律 401（#494）：控制面带一个初始管理员（state.env 的 ADMIN_LOGIN、ADMIN_PASSWORD，浏览器里用它登录），
# 登录 Cookie 存在 COOKIES（curl -b "$COOKIES" 读 API），sfly 命令行的登录存在 CLI_HOME（SFLY_HOME，publish-stub.sh 用它），
# Agent 用管理员为它签发的 Agent 凭据连接。state.env 和这两个文件只有属主能读。
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=preflight.sh
source "$HERE/preflight.sh"
require_linux
need python3 "启动脚本用它取空闲端口、拼数据库地址。Debian/Ubuntu：apt install python3。"
need psql "PostgreSQL 客户端。Debian/Ubuntu：apt install postgresql-client；macOS：brew install postgresql@18。"
need uv "仓库用 uv 管理 Python（版本见 .tool-versions）。装法：https://docs.astral.sh/uv/"
need curl "登录和健康检查用它请求控制面。Debian/Ubuntu：apt install curl。"

VERIFY_ROOT=${SFLY_VERIFY_ROOT:-$HOME/.local/state/sfly-verify}
ADMIN_URL=${DATABASE_URL:-postgres://sfly:sfly@127.0.0.1:5432/sfly}
# uv、vite、cargo 的临时文件很大，/tmp 在不少机器上是容量很小的 tmpfs：临时目录默认放到家目录下。
export TMPDIR=${TMPDIR:-$HOME/.t}
mkdir -p "$TMPDIR"

build=1
[[ ${1:-} == --no-build ]] && build=0

cd "$REPO"
psql "$ADMIN_URL" -qc 'SELECT 1' >/dev/null 2>&1 || {
	# 只打印主机和库名：DATABASE_URL 可能是用户设的、带真实密码，不能原样写进终端和日志。
	# 不是 URL 形式（psql 的 conninfo 串）或解析不了时整串都可能含密码，只给固定话术。
	# libpq 的 URI 形式允许把连接参数放进 query（如 ?password=、?sslpassword=），所以 query 也一并去掉。
	safe_url=$(python3 -c '
import sys, urllib.parse as u
try:
    p = u.urlparse(sys.argv[1])
except ValueError:
    print("<DATABASE_URL 无法解析，已隐藏>")
    sys.exit()
if not p.netloc:
    print("<DATABASE_URL 不是 URL 形式，已隐藏>")
    sys.exit()
print(p._replace(netloc=p.netloc.rsplit("@", 1)[-1], query="", fragment="").geturl())
' "$ADMIN_URL" 2>/dev/null) || safe_url='<DATABASE_URL 无法解析，已隐藏>'
	cat >&2 <<EOF
[up] 连不上 PostgreSQL（${safe_url}）。先启动一个，或用 DATABASE_URL 指向已有的库：
    docker run -d --name sfly-pg -e POSTGRES_USER=sfly -e POSTGRES_PASSWORD=sfly -e POSTGRES_DB=sfly -p 5432:5432 postgres:18
    pnpm linux 自带 sfly-linux-pg，用容器跑时不用另起。
EOF
	exit 2
}
if ((build)); then
	# 每次都重新构建：被验证的就是当前工作区的代码。增量构建通常几十秒。
	echo "[up] 构建前端、SDK wheel、Agent…" >&2
	pnpm --filter @sfly/web build >/dev/null
	pnpm --filter @sfly/server build >/dev/null
	cargo build -p sfly-agent --locked --quiet
fi
AGENT_BIN=${CARGO_TARGET_DIR:-$REPO/target}/debug/sfly-agent
for f in apps/web/dist/index.html "$AGENT_BIN"; do
	[[ -e $f ]] || { echo "[up] 缺少 ${f}，去掉 --no-build 重新运行" >&2; exit 1; }
done
ls apps/server/dist/sdk/*.whl >/dev/null 2>&1 || { echo "[up] 缺少 SDK wheel" >&2; exit 1; }

RUN="$VERIFY_ROOT/$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$RUN"/{data,agent,evidence/logs}
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
HTTP_PORT=$(free_port)
GRPC_PORT=$(free_port)
DB="sfly_verify_$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
DB_URL=$(python3 -c 'import sys,urllib.parse as u; p=u.urlparse(sys.argv[1]); print(p._replace(path="/"+sys.argv[2]).geturl())' "$ADMIN_URL" "$DB")
HTTP_URL="http://127.0.0.1:$HTTP_PORT"
GRPC_URL="http://127.0.0.1:$GRPC_PORT"
AGENT_NAME=verify-agent
ADMIN_LOGIN=verify_admin
ADMIN_PASSWORD=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
COOKIES="$RUN/cookies.txt"
CLI_HOME="$RUN/cli"

write_state() {
	(umask 077 && cat >"$RUN/state.env" <<EOF
RUN=$RUN
REPO=$REPO
HTTP_URL=$HTTP_URL
GRPC_URL=$GRPC_URL
HTTP_PORT=$HTTP_PORT
GRPC_PORT=$GRPC_PORT
DB=$DB
DB_URL=$DB_URL
ADMIN_URL=$ADMIN_URL
AGENT_NAME=$AGENT_NAME
SERVER_PGID=${SERVER_PGID:-}
AGENT_PGID=${AGENT_PGID:-}
BROWSER_SESSION=sfly-verify-$(basename "$RUN")
ADMIN_LOGIN=$ADMIN_LOGIN
ADMIN_PASSWORD=$ADMIN_PASSWORD
COOKIES=$COOKIES
CLI_HOME=$CLI_HOME
EOF
	)
	ln -sfn "$RUN" "$VERIFY_ROOT/current"
}
fail() {
	echo "[up] 失败：$1。日志在 $RUN/evidence/logs/，用 pnpm verify:app:down 清理" >&2
	exit 1
}

psql "$ADMIN_URL" -qc "CREATE DATABASE \"$DB\"" >/dev/null
write_state

# 控制面：setsid 让它自成进程组，down.sh 只杀这个进程组。迁移在启动时自动执行。
# 初始管理员的密码经环境变量交给控制面（库里还没有用户时建出来），不在命令行参数里。
SFLY_ADMIN_PASSWORD=$ADMIN_PASSWORD setsid env DATABASE_URL="$DB_URL" SFLY_DATA_DIR="$RUN/data" \
	SFLY_ADMIN_LOGIN="$ADMIN_LOGIN" \
	SFLY_HTTP_HOST=127.0.0.1 SFLY_HTTP_PORT="$HTTP_PORT" \
	SFLY_GRPC_HOST=127.0.0.1 SFLY_GRPC_PORT="$GRPC_PORT" \
	SFLY_PUBLIC_URL="$HTTP_URL" SFLY_PUBLIC_GRPC_URL="$GRPC_URL" \
	pnpm --filter @sfly/server start >"$RUN/evidence/logs/server.log" 2>&1 &
SERVER_PGID=$!
write_state

# 就绪 = 日志里打出监听地址，且 /api/health 报告数据库可用（迁移已完成）。
for _ in $(seq 120); do
	kill -0 "$SERVER_PGID" 2>/dev/null || fail "控制面提前退出"
	if grep -q "sfly control plane .*http $HTTP_URL" "$RUN/evidence/logs/server.log" &&
		curl -fsS "$HTTP_URL/api/health" 2>/dev/null | grep -q '"database":"ok"'; then
		break
	fi
	sleep 0.5
done
curl -fsS "$HTTP_URL/api/health" | grep -q '"database":"ok"' || fail "控制面 60 秒内没有就绪"

# 管理员登录（Cookie 存到 $COOKIES；带 Cookie 的写请求要 sec-fetch-site: same-origin），给 Agent 签发 Agent 凭据；
# sfly 命令行也登录一次（令牌存在 $CLI_HOME/credentials.json）。密码经标准输入，凭据不打印。
(umask 077 && : >"$COOKIES")
printf '{"login_name":"%s","password":"%s"}' "$ADMIN_LOGIN" "$ADMIN_PASSWORD" |
	curl -fsS -c "$COOKIES" -H 'content-type: application/json' -H 'sec-fetch-site: same-origin' --data-binary @- \
		"$HTTP_URL/api/auth/login" >/dev/null || fail "管理员登录"
AGENT_TOKEN=$(curl -fsS -b "$COOKIES" -H 'content-type: application/json' -H 'sec-fetch-site: same-origin' -d '{}' \
	"$HTTP_URL/api/projects/default/agents/$AGENT_NAME/credentials" |
	python3 -c 'import json, sys; print(json.load(sys.stdin)["token"])') || fail "给 $AGENT_NAME 签发 Agent 凭据"
printf '%s\n' "$ADMIN_PASSWORD" | SFLY_HOME="$CLI_HOME" uv run --locked --quiet sfly login --server "$HTTP_URL" \
	--login-name "$ADMIN_LOGIN" --password-stdin >/dev/null || fail "sfly login（命令行登录）"

# 真实 Agent：独立 SFLY_HOME / venv / 工作目录；用 PATH 上的 uv，不让 Agent 去外网装 uv。
# 首次连上后它用 uv 建空 venv、从控制面下载同版本的 SDK 运行时，然后才输出 welcome 事件。
# Agent 凭据经环境变量 SFLY_TOKEN 交给 Agent，不在命令行参数里。
mkdir -p "$RUN/agent/home"
SFLY_TOKEN=$AGENT_TOKEN setsid env SFLY_HOME="$RUN/agent/home" "$AGENT_BIN" \
	--server "$GRPC_URL" --name "$AGENT_NAME" \
	--venv "$RUN/agent/venv" --work-dir "$RUN/agent/work" --uv uv \
	>"$RUN/evidence/logs/agent.jsonl" 2>"$RUN/evidence/logs/agent.stderr.log" &
AGENT_PGID=$!
write_state

for _ in $(seq 360); do
	kill -0 "$AGENT_PGID" 2>/dev/null || fail "Agent 提前退出（退出码 78 是运行环境准备失败，看 agent.stderr.log）"
	grep -q '"event":"welcome"' "$RUN/evidence/logs/agent.jsonl" && break
	sleep 0.5
done
grep -q '"event":"welcome"' "$RUN/evidence/logs/agent.jsonl" || fail "Agent 180 秒内没有连上控制面"

echo "[up] 就绪：页面 $HTTP_URL ，Agent $AGENT_NAME 在线" >&2
echo "RUN=$RUN"
