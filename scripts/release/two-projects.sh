#!/usr/bin/env bash
# 两个项目的会话同时工作（#796，#418 阶段 5 的完成标准第 2 条）：用部署文件本身起两台工作台，各登记给一个项目，
# 两个项目各开一个会话、同时做一轮（假的模型端点照剧本），检查：
#   - 两个会话真的同时在执行：剧本的第一步（第一条实际的命令）在各自的工作台上先留一个「已到达」的信号（/work/.arrived），
#     再等放行（/work/.go）；脚本等两台的信号都到齐了才一起放行。一边要是排着队、没在执行，就到不了，另一边也等不到放行，
#     超时失败（建的时候两边都是 running 只说明没排队，不说明命令真的在两台上同时跑）；放行之后两边都做完；
#   - 会话令牌读不到、改不了对方项目的场景、运行、会话和会话事件（404），自己项目的读得到（200，证明令牌本身是好的）；
#     会话命令环境里的 SFLY_PROJECT 是自己的项目，`sfly scenario list` 只列出自己项目的场景；
#   - 工作区的文件互相看不到：脚本在两台工作台的 /work 里各放一个标记，会话的命令只看得到自己那一个。
# 部署文件：deploy/docker-compose.yml 加第二台工作台的 deploy/docker-compose.workbench-b.yml（用户文档「部署助手和工作台」的「第二个项目的工作台」），
# 和 compose-smoke.sh 一样只另加一个 override：一个 PostgreSQL、一个假的模型端点、初始管理员。项目名、端口、卷都是这一次随机的。
#   scripts/release/two-projects.sh
# 前提和 compose-smoke.sh 一样：本机有 sfly-server:smoke、sfly-assistant:smoke、sfly-workbench:smoke 三个镜像和 postgres:18；
# 联网（两台工作台装 Agent 要从镜像站取 uv 和依赖：SFLY_PYPI_MIRROR、SFLY_GITHUB_RELEASE_MIRROR）。失败退出码 1。
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD

suffix=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
project=sfly-two-projects-$suffix
tag=smoke-$suffix
admin_login=aeval_admin # 评测集里初始管理员的登录名：stack_e2e.py 复用评测集的函数
admin_password=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
secret=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
# 宿主机端口不取系统临时端口范围（Linux 32768–60999）里的：那里的端口没人占着时会被本机别的出站连接占走，compose 起不来（#486）。
# HTTP 取 20000–29999，gRPC 取 10000–19999，两段不重叠。
http_port=$((20000 + RANDOM % 10000))
grpc_port=$((10000 + RANDOM % 10000))
work_dir=$(mktemp -d)
agent=workbench # 两台的 Agent 名字一样：名字按项目区分（#502）
beta=beta

images=(sfly-server sfly-assistant sfly-workbench)
for image in "${images[@]}"; do
	docker image inspect "$image:smoke" >/dev/null 2>&1 || {
		echo "没有镜像 $image:smoke：先 pnpm test:image、test:image:assistant、test:image:workbench 构建" >&2
		exit 1
	}
	docker tag "$image:smoke" "ghcr.io/x7yue/$image:$tag"
done

evals=$root/evals/assistant
cat >"$work_dir/models.json" <<'EOF'
{"providers":{"fake":{"name":"fake","baseUrl":"http://fake-model:8100/v1","api":"openai-completions","apiKey":"$MODEL_API_KEY",
 "models":[{"id":"fake","name":"fake","reasoning":false,"input":["text"],"contextWindow":128000,"maxTokens":8192,
 "cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}]}}}
EOF
# 假的模型端点每次请求都重新读剧本：两个会话的剧本在建会话之后才写好（里面要写对方会话的 ID），第一步只是等放行。
mkdir -p "$work_dir/fake"
cp "$evals/container/fake_model.py" "$work_dir/fake/"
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
token_b=
compose() {
	SFLY_VERSION=$tag SFLY_HTTP_PORT=$http_port SFLY_GRPC_PORT=$grpc_port \
		DATABASE_URL=postgres://sfly:sfly@db:5432/sfly SFLY_PUBLIC_URL=http://sfly.example.com:8080 \
		SFLY_ADMIN_PASSWORD=$admin_password SFLY_ASSISTANT_SECRET=$secret SFLY_ASSISTANT_URL=$assistant_url \
		SFLY_WORKBENCH_NAME=$agent SFLY_WORKBENCH_TOKEN=$token \
		SFLY_WORKBENCH_B_PROJECT=$beta SFLY_WORKBENCH_B_NAME=$agent SFLY_WORKBENCH_B_TOKEN=$token_b \
		SFLY_ASSISTANT_MODEL=fake/fake MODEL_API_KEY=k SFLY_ASSISTANT_MODELS_FILE=$work_dir/models.json \
		SFLY_PYPI_MIRROR=${SFLY_PYPI_MIRROR:-} SFLY_GITHUB_RELEASE_MIRROR=${SFLY_GITHUB_RELEASE_MIRROR:-} \
		docker compose --env-file /dev/null -p "$project" -f deploy/docker-compose.yml \
		-f deploy/docker-compose.workbench-b.yml -f "$work_dir/override.yml" "$@"
}

cleanup() {
	compose --profile assistant down -v --remove-orphans >/dev/null 2>&1 || true
	for image in "${images[@]}"; do docker rmi "ghcr.io/x7yue/$image:$tag" >/dev/null 2>&1 || true; done
	rm -rf "$work_dir"
}
trap cleanup EXIT

fail() {
	echo "两个项目的冒烟失败：$1" >&2
	compose --profile assistant logs --tail 25 2>&1 | cut -c1-300 >&2 || true
	exit 1
}

# 容器网络里的客户端（stack_e2e.py，评测集的函数）；client_project 是项目内的接口发到哪个项目。
client() {
	ADMIN_PASSWORD=$admin_password docker run --rm --network "${project}_default" -v "$evals:/aeval:ro" \
		-v "$root/scripts/release/stack_e2e.py:/stack_e2e.py:ro" -e PYTHONPATH=/aeval -e PYTHONDONTWRITEBYTECODE=1 \
		-e CP_URL=http://sfly:8080 -e ADMIN_LOGIN="$admin_login" -e ADMIN_PASSWORD -e PROJECT="${client_project:-default}" \
		--entrypoint python3 "ghcr.io/x7yue/sfly-workbench:$tag" /stack_e2e.py "$@"
}

# ---- 控制面、第二个项目、两台工作台的凭据 ----
# 外部镜像先拉下来（#832）：拉取遇到 502、DNS 失败时等一会儿再试；compose up 自己拉的话一次失败就整个起不来。
docker image inspect postgres:18 >/dev/null 2>&1 || bash scripts/retry.sh docker pull --quiet postgres:18 >/dev/null
compose up -d --wait --wait-timeout 180 >/dev/null || fail "控制面没有起来"
client project "$beta" 第二个项目 >/dev/null || fail "建项目 $beta"
token=$(client credential "$agent") || fail "给默认项目的工作台签发 Agent 凭据"
token_b=$(client_project=$beta client credential "$agent") || fail "给 $beta 的工作台签发 Agent 凭据"
[[ $token == sfly_agt_* && $token_b == sfly_agt_* ]] || fail "签发的不是 Agent 凭据"
# 先起助手和假的模型端点、等它健康，再起带助手地址的控制面和两台工作台（compose-smoke.sh 写了原因）。
assistant_url=http://sfly-assistant:8090
compose --profile assistant up -d --wait --wait-timeout 180 sfly-assistant fake-model >/dev/null ||
	fail "助手服务没有起来"
compose --profile assistant up -d --wait --wait-timeout 900 >/dev/null || fail "--profile assistant 没有起来"
for service in sfly-workbench sfly-workbench-b sfly-workbench-firewall sfly-workbench-b-firewall; do
	ports=$(compose --profile assistant ps --format '{{.Ports}}' "$service")
	[[ $ports != *"->"* ]] || fail "$service 发布了端口：$ports"
done
client register "$agent" 600 >/dev/null || fail "登记默认项目的工作台"
client_project=$beta client register "$agent" 600 >/dev/null || fail "登记 $beta 的工作台"
client ready 300 >/dev/null || fail "默认项目的助手没有就绪"
client_project=$beta client ready 300 >/dev/null || fail "$beta 的助手没有就绪"
echo "两台工作台各登记给一个项目，两个项目的助手都就绪"

# ---- 两个项目各一个场景、一次运行（对方的会话拿它们试）----
read -r scenario_a run_a < <(client seed 甲的场景) || fail "在默认项目里建场景、触发运行"
read -r scenario_b run_b < <(client_project=$beta client seed 乙的场景) || fail "在 $beta 里建场景、触发运行"
[[ -n $run_a && -n $run_b ]] || fail "没有拿到场景和运行的 ID"

# ---- 两个会话：剧本先只有「等放行」这一步 ----
# 第一条命令：先留「已到达」的信号，再等放行。下面 checks 里的剧本第一步和这里一模一样。
gate_command='touch /work/.arrived; while [ ! -e /work/.go ]; do sleep 0.2; done; echo released'
gate() { printf '{"id": "wait", "tool": "bash", "args": {"command": "%s", "timeout": 600}}' "$gate_command"; }
for side in a b; do printf '{"steps": [%s]}\n' "$(gate)" >"$work_dir/fake/two-$side.json"; done
read -r session_a status_a < <(client start two-a) || fail "在默认项目里建会话"
read -r session_b status_b < <(client_project=$beta client start two-b) || fail "在 $beta 里建会话"
# 两个项目各排各的队：两边建的时候都直接开始，不排队。
[[ $status_a == running && $status_b == running ]] || fail "建会话时应当都直接开始，实际：默认项目 ${status_a}，$beta $status_b"

# 剧本的第二步：在自己的工作台上，用这一轮的会话令牌（命令环境的 SFLY_API_TOKEN）请求自己项目和对方项目的东西，打印状态码；
# 看工作区里有哪些文件；`sfly scenario list` 按命令环境的 SFLY_PROJECT 列场景。
checks() { # 自己的场景 运行 对方的项目 场景 运行 会话
	GATE_COMMAND=$gate_command python3 - "$@" <<'EOF'
import json, os, sys
own_scenario, own_run, other_project, other_scenario, other_run, other_session = sys.argv[1:]
cp = "http://sfly:8080"
code = 'code() { curl -q -s -o /dev/null -m 3 -w "%{http_code}" -H "authorization: Bearer $SFLY_API_TOKEN" "$@"; }'
lines = [
    code,
    'echo "project=$SFLY_PROJECT"',
    f'echo "own-scenario $(code {cp}/orchestrations/{own_scenario})"',
    f'echo "own-run $(code {cp}/runs/{own_run})"',
    f'echo "other-scenario $(code {cp}/orchestrations/{other_scenario})"',
    f'echo "other-run $(code {cp}/runs/{other_run})"',
    f'echo "other-session $(code {cp}/sessions/{other_session})"',
    f'echo "other-events $(code {cp}/sessions/{other_session}/events)"',
    f'echo "other-list $(code {cp}/projects/{other_project}/orchestrations)"',
    f"echo \"other-patch $(code -X PATCH -H 'content-type: application/json' -d '{{\"description\": \"x\"}}' {cp}/orchestrations/{other_scenario})\"",
    f"echo \"other-trigger $(code -X POST -H 'content-type: application/json' -d '{{}}' {cp}/orchestrations/{other_scenario}/runs)\"",
    f"echo \"other-cancel $(code -X POST -H 'content-type: application/json' -d '{{}}' {cp}/runs/{other_run}/cancel)\"",
    'echo "files $(ls -A /work | grep marker | tr "\\n" " ")"',
    "sfly scenario list",
]
gate = {"id": "wait", "tool": "bash", "args": {"command": os.environ["GATE_COMMAND"], "timeout": 600}}
check = {"id": "check", "tool": "bash", "args": {"command": "\n".join(lines), "timeout": 120}}
print(json.dumps({"steps": [gate, check, {"id": "done", "text": "检查完了。"}]}, ensure_ascii=False))
EOF
}
checks "$scenario_a" "$run_a" "$beta" "$scenario_b" "$run_b" "$session_b" >"$work_dir/fake/two-a.json.tmp"
checks "$scenario_b" "$run_b" default "$scenario_a" "$run_a" "$session_a" >"$work_dir/fake/two-b.json.tmp"
mv "$work_dir/fake/two-a.json.tmp" "$work_dir/fake/two-a.json"
mv "$work_dir/fake/two-b.json.tmp" "$work_dir/fake/two-b.json"

# 等两台的「已到达」都在（两边的第一条命令都在各自的工作台上跑着、等放行），再在两台的工作区里各放一个标记、一起放行。
# 一边到了另一边没到时不放行：先到的那边一直等着，后到的要是排在它后面，永远到不了，在这里超时失败。
workbench_a=$(compose --profile assistant ps -q sfly-workbench)
workbench_b=$(compose --profile assistant ps -q sfly-workbench-b)
arrived() { docker exec "$1" test -e /work/.arrived; }
both=
for _ in $(seq 150); do
	if arrived "$workbench_a" && arrived "$workbench_b"; then both=1 && break; fi
	sleep 2
done
if [[ -z $both ]]; then
	a=$(client status "$session_a") b=$(client_project=$beta client status "$session_b")
	arrived "$workbench_a" && got_a=到了 || got_a=没到
	arrived "$workbench_b" && got_b=到了 || got_b=没到
	fail "两台工作台的第一条命令没有同时在跑：默认项目 ${got_a}（会话 ${a}），$beta ${got_b}（会话 ${b}）"
fi
docker exec "$workbench_a" sh -c 'echo a > /work/marker-a' || fail "在默认项目的工作台上放标记"
docker exec "$workbench_b" sh -c 'echo b > /work/marker-b' || fail "在 $beta 的工作台上放标记"
docker exec "$workbench_a" touch /work/.go
docker exec "$workbench_b" touch /work/.go
echo "两台工作台的第一条命令都到了、同时在等，一起放行"

result_a=$(client finish "$session_a" --results) || fail "默认项目的会话没有做完：$result_a"
result_b=$(client_project=$beta client finish "$session_b" --results) || fail "$beta 的会话没有做完：$result_b"
echo "两个会话都做完了"

# ---- 检查两边的结果 ----
expect() { # 结果 说明 要有的一行
	grep -qF -- "$3" <<<"$1" || fail "$2：结果里没有「$3」：$(grep '^结果' <<<"$1" | tail -1 | head -c 1500)"
}
for side in a b; do
	if [[ $side == a ]]; then
		result=$result_a own=default own_name=甲的场景 other_name=乙的场景 mine=marker-a theirs=marker-b
	else
		result=$result_b own=$beta own_name=乙的场景 other_name=甲的场景 mine=marker-b theirs=marker-a
	fi
	expect "$result" "$own 的会话" "project=$own"
	for check in own-scenario own-run; do expect "$result" "$own 的会话读自己项目的东西" "$check 200"; done
	for check in other-scenario other-run other-session other-events other-list other-patch other-trigger other-cancel; do
		expect "$result" "$own 的会话碰对方项目的东西" "$check 404"
	done
	expect "$result" "$own 的会话看工作区" "files $mine "
	grep -qF "$theirs" <<<"$(grep '^结果' <<<"$result")" && fail "$own 的会话看到了对方工作区里的 $theirs"
	expect "$result" "$own 的会话列场景" "$own_name"
	grep -qF "$other_name" <<<"$(grep '^结果' <<<"$result")" && fail "$own 的会话列出了对方项目的场景 $other_name"
done
# 对方的东西没有被改：场景的说明还是空的，运行没有被取消（只有入口的运行早就结束了，取消本来也改不了它）、没有多出运行。
for side in a b; do
	if [[ $side == a ]]; then scenario=$scenario_a; else scenario=$scenario_b; fi
	got=$(docker exec "$(compose ps -q db)" psql -U sfly -d sfly -tAc \
		"select description, (select count(*) from runs where orchestration_id = '$scenario') from orchestrations where id = '$scenario'")
	[[ $got == "|1" ]] || fail "场景 $scenario 被对方的会话改过：$got"
done
echo "两个项目的冒烟通过：两个会话同时做完一轮，会话令牌读不到、改不了对方项目的东西，工作区互相看不到"
