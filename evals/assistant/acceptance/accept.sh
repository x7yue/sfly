#!/usr/bin/env bash
# 骨架验收（#553）：在正式部署形态里，按「一句话之后的十分钟」逐行核对页面，假的模型端点照剧本回复，不调用真实模型。
#
#   evals/assistant/acceptance/accept.sh [--project <项目>] [--images <标签>] [--out <目录>] [--keep]
#
# - 环境照 scripts/release/compose-smoke.sh：deploy/docker-compose.yml --profile assistant 起控制面、助手、工作台（开着登录，
#   登记工作台），override 只加 PostgreSQL、假的模型端点（评测集的 fake_model.py 加这里的 accept-*.json 剧本）、被测机 sut
#   （普通 Agent sut-01 和示例服务 http://sut:9000，剧本里工作台要连它：放进出网名单 SFLY_WORKBENCH_EGRESS）、初始管理员。
#   项目名、端口、卷都是这一次随机的。
# - 准备：建一个编辑者账号（两人交替用），以评测集「编排」那道题的初始状态发布节点包 svc-probe、建场景「demo 巡检」。
# - 浏览器：Playwright 官方镜像（版本取 apps/web 的 @playwright/test，和 e2e 同一个）在这套环境的网络里跑 acceptance.spec.ts。
#   用例要重启、停掉容器时在控制目录里写请求，这个脚本在后台照做（compose stop、start、restart，换助手的模型设置，
#   或放行剧本里等着放行的长命令）。
# - 结果在 --out（默认 ~/.local/share/sfly/evals/<日期>-accept/<时间>/）：results.jsonl（每行 通过/失败、说明、证据路径）、
#   shots/、samples/、summary.md、日志。写完之后按值搜管理员和编辑者的密码、Agent 凭据，按格式搜会话令牌、个人令牌、
#   登录 Cookie 的名字加值，搜到就删掉这次的结果、以失败退出（结果要上传或贴出去）。
# - --project：在哪个项目里验收（终验在两个项目上各跑一遍，#796）。不是 default 时先建这个项目（POST /projects），工作台和被测机的
#   Agent 凭据签发在它里面，工作台登记给它（compose 的 SFLY_WORKBENCH_PROJECT 让探测对上），编辑者加进它，节点包和场景发布在它里面
#   （工作台上的 sfly 命令行带 SFLY_PROJECT）；所有项目内的接口和页面地址都用它。页面地址在别的项目里是 /p/<项目>/sessions，
#   要控制台有带项目的地址（#945）才打得开。
# 前提：本机有镜像 sfly-server、sfly-assistant、sfly-workbench 的 <标签>（默认 accept；构建见 README「骨架验收」）、postgres:18、
# Playwright 镜像；apps/web 装好了依赖；联网（工作台、被测机装 Agent 和依赖）。退出码：全部通过 0，有行没过 1，环境问题 2。
set -euo pipefail
cd "$(dirname "$0")/../../.."
root=$PWD
accept=$root/evals/assistant/acceptance
evals=$root/evals/assistant

project_name=default
images=accept
out=
keep=false
while [[ $# -gt 0 ]]; do
	case $1 in
	--project) project_name=$2; shift 2 ;;
	--images) images=$2; shift 2 ;;
	--out) out=$2; shift 2 ;;
	--keep) keep=true; shift ;;
	*)
		sed -n '2,22p' "$0" >&2
		exit 2
		;;
	esac
done
out=${out:-${AEVAL_HOME:-$HOME/.local/share/sfly/evals}/$(date +%Y-%m-%d)-accept/$(date +%H%M%S)}
mkdir -p "$out"
started=$(date +%s)

suffix=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
project=sfly-accept-$suffix
tag=accept-$suffix
admin_login=aeval_admin # 评测集里初始管理员的登录名：stack_e2e.py 复用评测集的函数
editor_login=accept_editor
admin_password=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
editor_password=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
secret=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
http_port=$((20000 + RANDOM % 10000))
grpc_port=$((http_port + 10000))
work_dir=$(mktemp -d)
ctl_dir=$out/.ctl
mkdir -p "$ctl_dir"
agent=workbench
assistant_model=fake/fake
playwright=mcr.microsoft.com/playwright:v$(node -p "require('$root/apps/web/node_modules/@playwright/test/package.json').version")-noble

log() { printf '验收：%s\n' "$*"; }

for image in sfly-server sfly-assistant sfly-workbench; do
	docker image inspect "$image:$images" >/dev/null 2>&1 || {
		echo "没有镜像 $image:${images}：先照 evals/assistant/README.md「骨架验收」构建" >&2
		exit 2
	}
	docker tag "$image:$images" "ghcr.io/x7yue/$image:$tag"
done

cat >"$work_dir/models.json" <<'EOF'
{"providers":{"fake":{"name":"fake","baseUrl":"http://fake-model:8100/v1","api":"openai-completions","apiKey":"$MODEL_API_KEY",
 "models":[{"id":"fake","name":"fake","reasoning":false,"input":["text"],"contextWindow":128000,"maxTokens":8192,
 "cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}]}}}
EOF
mkdir -p "$work_dir/fake"
cp "$evals/container/fake_model.py" "$accept"/accept-*.json "$work_dir/fake/"
cat >"$work_dir/override.yml" <<EOF
services:
  db:
    image: postgres:18
    environment: {POSTGRES_USER: sfly, POSTGRES_PASSWORD: sfly, POSTGRES_DB: sfly}
    tmpfs: [/var/lib/postgresql]
    healthcheck: {test: ["CMD", "pg_isready", "-U", "sfly"], interval: 2s, retries: 30}
  fake-model:
    profiles: [assistant]
    image: ghcr.io/x7yue/sfly-workbench:$tag
    entrypoint: [python3, /fake/fake_model.py, --port, "8100"]
    healthcheck: {disable: true}
    volumes: ["$evals:/aeval:ro", "$work_dir/fake:/fake:ro"]
  sut:
    profiles: [assistant]
    image: ghcr.io/x7yue/sfly-workbench:$tag
    user: root
    init: true
    depends_on: {sfly: {condition: service_healthy}}
    entrypoint: [sh, /accept/sut.sh]
    healthcheck: {disable: true}
    environment:
      SFLY_SUT_URL: http://sfly:8080
      SFLY_SUT_TOKEN: \${SFLY_SUT_TOKEN:-}
    volumes: ["$evals/container/demo_svc.py:/accept/demo_svc.py:ro", "$accept/sut.sh:/accept/sut.sh:ro"]
  sfly:
    depends_on: {db: {condition: service_healthy}}
    environment:
      SFLY_ADMIN_LOGIN: $admin_login
      SFLY_ADMIN_PASSWORD: \${SFLY_ADMIN_PASSWORD}
    networks:
      default:
        aliases: [sfly.example.com]
EOF

assistant_url=
token=
sut_token=
compose() {
	SFLY_VERSION=$tag SFLY_HTTP_PORT=$http_port SFLY_GRPC_PORT=$grpc_port \
		DATABASE_URL=postgres://sfly:sfly@db:5432/sfly SFLY_PUBLIC_URL=http://sfly.example.com:8080 \
		SFLY_ADMIN_PASSWORD=$admin_password SFLY_ASSISTANT_SECRET=$secret SFLY_ASSISTANT_URL=$assistant_url \
		SFLY_WORKBENCH_NAME=$agent SFLY_WORKBENCH_PROJECT=$project_name SFLY_WORKBENCH_TOKEN=$token SFLY_SUT_TOKEN=$sut_token \
		SFLY_ASSISTANT_MODEL=$assistant_model MODEL_API_KEY=k SFLY_ASSISTANT_MODELS_FILE=$work_dir/models.json \
		SFLY_PYPI_MIRROR=${SFLY_PYPI_MIRROR:-} SFLY_GITHUB_RELEASE_MIRROR=${SFLY_GITHUB_RELEASE_MIRROR:-} \
		SFLY_WORKBENCH_EGRESS=sut:9000 \
		docker compose --env-file /dev/null -p "$project" -f deploy/docker-compose.yml -f "$work_dir/override.yml" "$@"
}

watcher=
cleanup() {
	local code=$?
	[[ -n $watcher ]] && kill "$watcher" 2>/dev/null || true
	[[ -e $out/compose.log ]] || compose --profile assistant logs --no-color >"$out/compose.log" 2>&1 || true
	# 失败退出时 CI 会把这些日志上传（#1094）：和结尾一样先扫凭据，扫到就删掉这次的结果。
	if [[ $code -ne 0 && -d $out ]]; then drop_if_leaked "$out"/*.log || true; fi
	if [[ $keep == true ]]; then
		log "留着环境：docker compose -p $project …（控制面 http://127.0.0.1:${http_port}）"
	else
		compose --profile assistant down -v --remove-orphans >/dev/null 2>&1 || true
		for image in sfly-server sfly-assistant sfly-workbench; do docker rmi "ghcr.io/x7yue/$image:$tag" >/dev/null 2>&1 || true; done
	fi
	rm -rf "$work_dir" "$ctl_dir"
}
trap cleanup EXIT

# 凭据不能出现在要贴出去、上传的文件里：按值搜密码和 Agent 凭据，按格式搜令牌和登录 Cookie；参数是文件或目录，输出有凭据的文件。
# 还没拿到的值（空的）不搜：空串会匹配每一行。不存在的参数不搜（通配符没匹配到时原样传进来）。
# 扫描本身出错（grep 返回 2 以上：文件读不了等）时没扫完，不能确认没有凭据：把存在的参数全部当成有凭据输出。
leaked_files() {
	local values=() paths=() value path by_value='' by_format='' status_value=0 status_format=0
	for value in "$admin_password" "$editor_password" "$token" "$sut_token" "$secret"; do
		[[ -n $value ]] && values+=(-e "$value")
	done
	for path in "$@"; do
		[[ -e $path ]] && paths+=("$path")
	done
	((${#paths[@]})) || return 0
	if ((${#values[@]})); then
		by_value=$(grep -rlaF "${values[@]}" "${paths[@]}" 2>/dev/null) || status_value=$?
	fi
	by_format=$(grep -rlaE 'sfly_(ses|pat|prj|agt|tsk)_[0-9a-f]{16}|sfly_login=[A-Za-z0-9_-]{8}' "${paths[@]}" 2>/dev/null) || status_format=$?
	if ((status_value > 1 || status_format > 1)); then
		echo "凭据扫描出错，没扫完的当作有凭据" >&2
		printf '%s\n' "${paths[@]}"
		return 0
	fi
	printf '%s\n%s\n' "$by_value" "$by_format" | sort -u | sed '/^$/d'
}

# 参数里有凭据就删掉这次的结果（$out）、返回 1。
drop_if_leaked() {
	local leaked
	leaked=$(leaked_files "$@")
	[[ -z $leaked ]] && return 0
	echo "结果里有凭据，删掉这次的结果：$leaked" >&2
	rm -rf "$out"
	return 1
}

# 把一个日志的最后 n 行（默认 80）打进 job 日志，没有凭据才打：准备失败时命令自己的输出在日志文件里（#1094）。
show_log() {
	[[ -s $1 ]] || return 0
	if [[ -n $(leaked_files "$1") ]]; then
		echo "$1 里有凭据，不显示" >&2
		return 0
	fi
	echo "--- $1（最后 ${2:-80} 行）" >&2
	tail -n "${2:-80}" "$1" | cut -c1-300 >&2
	echo "---" >&2
}

# 环境没准备好：每个服务最后 30 行日志先写进结果目录、扫过凭据才打进 job 日志（打出去的撤不回，公开的 job 日志里不能有凭据）。
fail() {
	echo "验收的环境没有准备好：$1" >&2
	compose --profile assistant logs --no-color --tail 30 >"$out/fail-tail.log" 2>&1 || true
	show_log "$out/fail-tail.log" 400
	exit 2
}

# 容器网络里的客户端：评测集的函数加 stack_e2e.py、accept_client.py。凭据经环境变量，命令行里只有名字。
client() {
	ADMIN_PASSWORD=$admin_password EDITOR_PASSWORD=$editor_password docker run --rm --network "${project}_default" \
		-v "$evals:/aeval:ro" -v "$root/scripts/release/stack_e2e.py:/client/stack_e2e.py:ro" \
		-v "$accept/accept_client.py:/client/accept_client.py:ro" -e PYTHONPATH=/aeval:/client -e PYTHONDONTWRITEBYTECODE=1 \
		-e CP_URL=http://sfly:8080 -e ADMIN_LOGIN="$admin_login" -e ADMIN_PASSWORD -e EDITOR_PASSWORD -e PROJECT="$project_name" \
		--entrypoint python3 "ghcr.io/x7yue/sfly-workbench:$tag" "/client/$1" "${@:2}"
}

# ---- 环境 ----
log "起控制面（${project}）"
# 外部镜像先拉下来（#832）：拉取遇到 502、DNS 失败时等一会儿再试；compose up 自己拉的话一次失败就整个起不来。
docker image inspect postgres:18 >/dev/null 2>&1 || bash scripts/retry.sh docker pull --quiet postgres:18 >/dev/null
compose up -d --wait --wait-timeout 180 >/dev/null || fail "控制面没有起来"
if [[ $project_name != default ]]; then
	client stack_e2e.py project "$project_name" "验收（${project_name}）" >/dev/null || fail "建项目 ${project_name}"
fi
token=$(client stack_e2e.py credential "$agent") || fail "给工作台签发 Agent 凭据"
sut_token=$(client stack_e2e.py credential sut-01) || fail "给被测机签发 Agent 凭据"
# 先起助手和假的模型端点、等它健康，再起带助手地址的控制面和工作台（compose-smoke.sh 写了原因）。
assistant_url=http://sfly-assistant:8090
compose --profile assistant up -d --wait --wait-timeout 180 sfly-assistant fake-model >/dev/null || fail "助手服务没有起来"
log "起工作台和被测机（第一次要装 Agent，几分钟）"
compose --profile assistant up -d --wait --wait-timeout 900 >/dev/null || fail "--profile assistant 没有起来"
client stack_e2e.py register "$agent" 600 >/dev/null || fail "登记工作台"
client stack_e2e.py ready 300 >/dev/null || fail "助手没有就绪"
client accept_client.py agent sut-01 600 >/dev/null || fail "被测机 sut-01 没有在线"

# ---- 准备：编辑者账号；节点包 svc-probe 和场景「demo 巡检」（评测集「编排」那道题的初始状态，见 aeval/tasks/orchestrate.py）----
editor_id=$(client accept_client.py user "$editor_login" 乙) || fail "建编辑者账号"
compose exec -T db psql -qU sfly -c \
	"insert into project_members (project_id, user_id, role, created_at) values ('$project_name', '$editor_id', 'editor', now())" \
	>/dev/null || fail "把编辑者加进项目"
workbench=$(compose --profile assistant ps -q sfly-workbench)
docker exec "$workbench" mkdir -p /tmp/seed/overlay /tmp/seed/scenario
docker cp "$evals/tasks/fix/reference/." "$workbench:/tmp/seed/overlay/"
python3 - "$evals/tasks/shared/scenario-demo.json" >"$work_dir/scenario.json" <<'EOF'
import json, sys
print(json.dumps({"document": json.load(open(sys.argv[1]))["document"]}, ensure_ascii=False))
EOF
docker cp "$work_dir/scenario.json" "$workbench:/tmp/seed/scenario/demo.json"
description=$(python3 -c "import sys; sys.path.insert(0, '$evals'); from aeval.tasks.fix import DESCRIPTION; print(DESCRIPTION)")
# 不带凭据的请求一律 401（#494）：工作台上的 sfly 命令行先用初始管理员登录（密码经环境变量名交给 docker exec、
# 经管道交给 --password-stdin，不进命令行参数），准备完就登出（吊销这枚令牌，不留在工作台的卷上：助手的命令读得到它）。
ADMIN_PASSWORD=$admin_password docker exec -i -e ADMIN_LOGIN="$admin_login" -e ADMIN_PASSWORD -e DESCRIPTION="$description" \
	-e SFLY_PROJECT="$project_name" \
	-w /tmp/seed "$workbench" bash -e <<'EOF' >"$out/seed.log" 2>&1 ||
trap 'sfly logout >/dev/null 2>&1 || rm -f ~/.sfly/credentials.json' EXIT
printf '%s\n' "$ADMIN_PASSWORD" | sfly login --login-name "$ADMIN_LOGIN" --password-stdin >/dev/null
unset ADMIN_PASSWORD
sfly init svc-probe
cd svc-probe
for part in src tests; do [ -d /tmp/seed/overlay/$part ] && cp -r /tmp/seed/overlay/$part/. $part/; done
uv sync -q
uv run -q sfly publish
sfly scenario create --name "demo 巡检" --description "$DESCRIPTION" --from /tmp/seed/scenario/demo.json
EOF
	{ show_log "$out/seed.log"; fail "准备节点包和场景（$out/seed.log）"; }
log "环境准备好了，用时 $(($(date +%s) - started)) 秒"

# ---- 控制目录：用例要做的容器操作 ----
(
	while true; do
		for request in "$ctl_dir"/*.req; do
			[[ -e $request ]] || continue
			read -r action service <"$request"
			rm -f "$request"
			case $action in
			no-model) assistant_model= ;;
			model) assistant_model=fake/fake ;;
			esac
			case $action in
			stop | start | restart) compose --profile assistant "$action" "$service" ;;
			# 放行剧本里的长命令：它们一秒打一行，直到工作台上有这个文件才结束（见 acceptance.spec.ts 的 release）。
			release) docker exec "$(compose --profile assistant ps -q sfly-workbench)" touch "/tmp/accept-release-$service" ;;
			no-model | model) compose --profile assistant up -d --wait --wait-timeout 180 "$service" ;;
			*) false ;;
			esac >>"$out/ctl.log" 2>&1
			echo $? >"${request%.req}.done"
			echo "$(date +%T) $action $service → $(cat "${request%.req}.done")" >>"$out/ctl.log"
		done
		sleep 0.5
	done
) &
watcher=$!

# ---- 浏览器 ----
browser_started=$(date +%s)
set +e
ACCEPT_ADMIN_PASSWORD=$admin_password ACCEPT_EDITOR_PASSWORD=$editor_password docker run --rm --init \
	--network "${project}_default" --ipc host --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI=1 \
	-e ACCEPT_BASE_URL=http://sfly.example.com:8080 -e ACCEPT_OUT=/out -e ACCEPT_CTL=/out/.ctl \
	-e ACCEPT_PROJECT="$project_name" -e ACCEPT_WORKBENCH="$agent" \
	-e ACCEPT_ADMIN_LOGIN="$admin_login" -e ACCEPT_ADMIN_PASSWORD \
	-e ACCEPT_EDITOR_LOGIN="$editor_login" -e ACCEPT_EDITOR_PASSWORD \
	-v "$root:$root:ro" -v "$out:/out" -w "$root/apps/web" "$playwright" \
	npx playwright test -c "$accept/playwright.config.ts" >"$out/playwright.log" 2>&1
browser_code=$?
set -e
finished=$(date +%s)

# ---- 结果 ----
python3 - "$out" "$((browser_started - started))" "$((finished - browser_started))" "$project_name" <<'EOF'
import json, sys
from pathlib import Path
out, setup, browser, project = Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
rows = [json.loads(line) for line in (out / "results.jsonl").read_text().splitlines()] if (out / "results.jsonl").exists() else []
lines = [f"# 骨架验收（项目 {project}）", "", f"准备环境 {setup} 秒，浏览器核对 {browser} 秒。", "", "| 行 | 结论 | 说明 | 证据 |", "|---|---|---|---|"]
for row in rows:
    detail = str(row["detail"]).replace("|", "\\|").replace("\n", " ")
    lines.append(f"| {row['row']} | {'通过' if row['ok'] else '**失败**'} | {detail} | {'、'.join(row['evidence'])} |")
(out / "summary.md").write_text("\n".join(lines) + "\n")
EOF

kill "$watcher" 2>/dev/null || true
watcher=
compose --profile assistant logs --no-color >"$out/compose.log" 2>&1 || true
# 工作台这一趟的峰值（用户文档「部署助手和工作台」的「工作台容器的资源」按它定上限，#763；容器重启过的从重启算起）。
peak=$(compose --profile assistant ps -q sfly-workbench)
log "工作台的峰值：内存 $(docker exec "$peak" cat /sys/fs/cgroup/memory.peak) 字节，进程数 $(docker exec "$peak" cat /sys/fs/cgroup/pids.peak)"

# 凭据不能出现在结果里（结果要上传或贴出去）。
drop_if_leaked "$out" || exit 2

failed=$(grep -c '"ok": false\|"ok":false' "$out/results.jsonl" 2>/dev/null || true)
log "结果：$out/summary.md（浏览器退出码 ${browser_code}，没过的行 ${failed:-0}，总用时 $((finished - started)) 秒）"
cat "$out/summary.md"
[[ $browser_code -eq 0 && ${failed:-0} -eq 0 ]] || exit 1
