#!/usr/bin/env bash
# compose 冒烟：用 deploy/docker-compose.yml 本身起控制面，检查它起得来、连得通：
#   - 只起控制面（和数据库），两个都在跑、健康检查通过；
#   - 控制面只映射 HTTP 和 Agent 网关两个端口，数据库没有发布端口；
#   - 经映射到宿主机的 HTTP 端口，/api/health 应答。
# compose 文件之外只加一个 override：一个 PostgreSQL（compose 里没有数据库）和初始管理员；
# 项目名、端口、卷都是这一次随机的，不碰别的 compose 部署。
#   scripts/release/compose-smoke.sh
# 前提：本机有镜像 sfly-server:smoke（先 pnpm test:image 构建）和 postgres:18。需要 docker compose。
set -euo pipefail
cd "$(dirname "$0")/../.."

suffix=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
project=sfly-compose-smoke-$suffix
tag=smoke-$suffix
version=$(bash scripts/release/version.sh check)
admin_password=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
# 宿主机端口不取 Linux 临时端口范围（32768–60999）：那里没人占着的端口会被出站连接占走（#486）；HTTP、gRPC 分在 20000–29999、10000–19999。
http_port=$((20000 + RANDOM % 10000))
grpc_port=$((10000 + RANDOM % 10000))
work_dir=$(mktemp -d)

# 本机的 :smoke 镜像打上这一次的 compose 标签（ghcr.io/…:<SFLY_VERSION>）：本机有这个标签 compose 就不去拉取。
docker image inspect sfly-server:smoke >/dev/null 2>&1 || {
	echo "没有镜像 sfly-server:smoke：先 pnpm test:image 构建" >&2
	exit 1
}
docker tag sfly-server:smoke "ghcr.io/x7yue/sfly-server:$tag"

# override：数据库、控制面的初始管理员。凭据一律写变量名（值经环境变量给 compose）。
cat >"$work_dir/override.yml" <<YAML
services:
  db:
    image: postgres:18
    environment: {POSTGRES_USER: sfly, POSTGRES_PASSWORD: sfly, POSTGRES_DB: sfly}
    tmpfs: [/var/lib/postgresql]
    healthcheck: {test: ["CMD", "pg_isready", "-U", "sfly"], interval: 2s, retries: 30}
  sfly:
    depends_on: {db: {condition: service_healthy}}
    environment:
      SFLY_ADMIN_LOGIN: compose_admin
      SFLY_ADMIN_PASSWORD: \${SFLY_ADMIN_PASSWORD}
YAML

compose() {
	SFLY_VERSION=$tag SFLY_HTTP_PORT=$http_port SFLY_GRPC_PORT=$grpc_port \
		DATABASE_URL=postgres://sfly:sfly@db:5432/sfly SFLY_PUBLIC_URL=http://127.0.0.1:$http_port \
		SFLY_ADMIN_PASSWORD=$admin_password \
		docker compose --env-file /dev/null -p "$project" -f deploy/docker-compose.yml -f "$work_dir/override.yml" "$@"
}

cleanup() {
	compose down -v --remove-orphans >/dev/null 2>&1 || true
	docker rmi "ghcr.io/x7yue/sfly-server:$tag" >/dev/null 2>&1 || true
	rm -rf "$work_dir"
}
trap cleanup EXIT

fail() {
	echo "compose 冒烟失败：$1" >&2
	compose logs --tail 25 2>&1 | cut -c1-300 >&2 || true
	exit 1
}

# 外部镜像先拉下来（#832）：拉取遇到 502、DNS 失败时等一会儿再试；compose up 自己拉的话一次失败就整个起不来。
docker image inspect postgres:18 >/dev/null 2>&1 || bash scripts/retry.sh docker pull --quiet postgres:18 >/dev/null
compose up -d --wait --wait-timeout 180 >/dev/null || fail "compose 没有起来"
running=$(compose ps --format '{{.Service}}' | sort | tr '\n' ' ')
[[ $running == "db sfly " ]] || fail "应当只有控制面（和数据库），实际是：$running"

# 端口：控制面映射这一次的 HTTP、gRPC 两个端口，数据库不发布端口。
ports=$(compose ps --format '{{.Ports}}' sfly)
[[ $ports == *":$http_port->8080/tcp"* && $ports == *":$grpc_port->50051/tcp"* ]] || fail "控制面的端口不对：$ports"
ports=$(compose ps --format '{{.Ports}}' db)
[[ $ports != *"->"* ]] || fail "数据库发布了端口：$ports"

# 经宿主机的端口连得到控制面。
health=$(curl -fsS --max-time 10 "http://127.0.0.1:$http_port/api/health") || fail "/api/health 没有应答"
[[ $health == *'"status":"ok"'* ]] || fail "/api/health 不是 ok：$health"

echo "compose 冒烟通过：docker compose up（sfly ${version}）"
