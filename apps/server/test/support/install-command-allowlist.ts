// 安装命令写法检查的登记表：每项是文件、完整规整文本、次数。
import type { AllowEntry } from "./install-command-form.js";

export const ALLOW: AllowEntry[] = [
	{
		file: "scripts/verify-app/up.sh",
		text: '\'%s\\n\' "$ADMIN_PASSWORD" | SFLY_HOME="$CLI_HOME" uv run --locked --quiet sfly login --server "$HTTP_URL" --login-name "$ADMIN_LOGIN" --password-stdin >/dev/null || fail "sfly login（命令行登录）"',
		count: 1,
	},
	{
		file: "apps/server/src/agent-binaries/install.sh",
		text: "用法：curl -fsSL $SFLY_URL/install.sh | sh -s -- --name <名称> [选项]",
		count: 1,
	},
	{ file: "apps/server/src/agent-binaries/install.sh", text: '"install.sh: $*" >&2', count: 1 },
	{
		file: "apps/server/src/agent-binaries/install.sh",
		text: '"# sfly Agent 配置，由 $SFLY_URL/install.sh 生成；重新运行 install.sh 只改写它管理的键，其他行保留。"',
		count: 1,
	},
	{ file: "apps/server/src/agent-binaries/install.sh", text: '"SFLY_TOKEN=$token"; fi', count: 1 },
	{
		file: "apps/server/src/agent-binaries/install.sh",
		text: '"沿用 $env_file 里已有的开发 Agent ${name}（要换成新的：先 sfly agent revoke-dev ${name}，再删掉其中的 SFLY_AGENT_NAME 和 SFLY_TOKEN 两行，重新运行）"',
		count: 1,
	},
	{
		file: "apps/server/src/agent-binaries/install.sh",
		text: "(read -rs SFLY_API_TOKEN && export SFLY_API_TOKEN && curl -fsSL $SFLY_URL/install.sh | sh -s -- --dev)",
		count: 1,
	},
	{
		file: "apps/server/src/agent-binaries/install.sh",
		text: "- 在这台机器的终端里先登录：sfly login --server $SFLY_URL",
		count: 1,
	},
	{
		file: "apps/server/src/agent-binaries/install.sh",
		text: "'%s\\n' \"$registered\" | sed -n 's/^SFLY_TOKEN=//p')",
		count: 1,
	},
	{
		file: "apps/server/src/agents/min-agent-version.ts",
		text: "Agent「‹?›」的版本 ‹?› 低于控制面支持的最低版本 ‹?›（控制面只支持上一个 Release 起的 Agent），连接被拒绝，也就不能自动更新。在这台 Agent 的机器上手动升级：重新运行安装命令（curl -fsSL ‹?›/install.sh | sh -s -- 加上原来的参数，名称和凭据不变；当初用 sudo 装成系统级服务的照样用 sudo），见安装文档「版本与自动更新」里的「手动升级」",
		count: 1,
	},
	{
		file: "apps/server/src/auth/access-rules.ts",
		text: "需要登录或令牌：命令行运行 `sfly login`（脚本里设环境变量 SFLY_API_TOKEN），控制台先登录，API 客户端在 `token` 里给个人令牌或项目令牌（请求头 `Authorization: Bearer <令牌>`）",
		count: 1,
	},
	{
		file: "apps/server/src/agents/agent-auth.ts",
		text: "让项目管理员在控制台的 Agent 页面或运行 `sfly agent credentials issue <名字>` 为这台 Agent 签发 Agent 凭据，写进 agent.env 的 SFLY_TOKEN 后重启 Agent",
		count: 1,
	},
	{
		file: "apps/server/src/config/env-settings.ts",
		text: "SFLY_AGENT_TOKEN（Agent 共享令牌）不再支持：这个版本起 Agent 必须用按台签发的 Agent 凭据连接；去掉这个环境变量，让项目管理员在控制台的 Agent 页面或运行 `sfly agent credentials issue <名字>` 为每台 Agent 签发 Agent 凭据，写进 agent.env 的 SFLY_TOKEN 后重启 Agent",
		count: 1,
	},
	{
		file: "apps/server/src/control-plane.ts",
		text: "sfly: ‹?› 地址里的用户名和密码没能去掉（写法认不出来），/install.sh 和 /sdk/project-settings 把它当作没配；Agent 握手时下发的不受影响",
		count: 1,
	},
	{ file: "apps/server/src/http/agent-binary-routes.ts", text: "‹?›/install.sh", count: 1 },
	{
		file: "apps/server/src/http/moved-routes.ts",
		text: '这个接口已经搬到 ‹?› ‹?›（默认项目是 ‹?›）。发请求的命令行或 API 客户端太旧，请升级：重新运行 install.sh --dev，或者在项目里 uv add --dev "sfly[cli]==‹?›"；API 客户端升级到 ‹?›',
		count: 1,
	},
	{ file: "apps/web/src/agents/connect-command.ts", text: "‹?›/install.sh", count: 1 },
	{
		file: "apps/web/src/agents/credentials/credential-command.ts",
		text: "(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL ‹?› | sh -s -- --name ‹?›)",
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: 'curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name "$(uname -n)"',
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: '(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name "$(uname -n)")',
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: 'curl -fsSL {{SFLY_URL}}/install.sh | sudo sh -s -- --name "$(uname -n)"',
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: '(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sudo --preserve-env=SFLY_TOKEN sh -s -- --name "$(uname -n)")',
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: "(read -rs SFLY_API_TOKEN && export SFLY_API_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --dev)",
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: "curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --dev",
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: "sfly agent credentials issue worker-1 --token-only | ssh worker-1 'read -r SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name worker-1'",
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: 'curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name "$(uname -n)" --listen-port 6000 --public-address 10.20.30.40',
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: "(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name box1-alpha)",
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: "(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name box1-beta --listen-port 50053)",
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: "curl -fsSL {{SFLY_URL}}/install.sh | SFLY_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple SFLY_PYTHON_INSTALL_MIRROR=https://mirror.nju.edu.cn/github-release/astral-sh/python-build-standalone/ sh -s -- --dev",
		count: 1,
	},
	{
		file: "docs/guide/install-agent.md",
		text: "curl -fsSL {{SFLY_URL}}/install.sh | SFLY_USER_AGENT=acme-lab-sfly/1.0 sh -s -- --name <名称>",
		count: 1,
	},
	{
		file: "scripts/release/notes.sh",
		text: "每台 Agent 现在用管理员为它**按台签发的凭据**连接控制面（\\`sfly_agt_\\` 开头，只对签发时指定的名字有效；\\`Hello.token\\` 放它，\\`agent.env\\` 里写作 \\`SFLY_TOKEN\\`，名字不变），Agent 下载节点包、上传产物也带着它；控制面派发任务时给每次任务尝试一个只在这次尝试有效、只能下载本项目产物的任务凭据（环境变量 \\`SFLY_TASK_TOKEN\\`）。协议只新增字段（\\`AssignTask.task_token\\`），旧 Agent 不认识它照常执行任务。",
		count: 1,
	},
	{
		file: "scripts/release/notes.sh",
		text: "- **不再接受不带凭据的 Agent 和共享令牌（#848）**：控制面只接受管理员按台签发的 Agent 凭据。还没有凭据的 Agent、配了 \\`SFLY_AGENT_TOKEN\\` 共享令牌的 Agent 连不上，被拒绝的说明里写明怎么签发和换成 Agent 凭据。控制面配了 \\`SFLY_AGENT_TOKEN\\`（非空）启动直接报错失败，升级前删掉这个环境变量（\\`deploy/docker-compose.yml\\` 和 \\`.env.example\\` 已去掉它）；库里旧的共享令牌记录启动时删掉。**从没有按台凭据的版本（如 0.5.0）升级的顺序**：那时没有管理员也没有签发凭据的命令，按台凭据只能由新版控制面签发。先停旧控制面、起新版控制面（启动时自动迁移，旧 Agent 记录都归到 \\`default\\` 项目、名字不变），建好第一个平台管理员，在 \\`default\\` 项目为每台旧 Agent 用旧名称签发凭据（\\`sfly agent credentials issue <名称> --project default --token-only\\` 或控制台 Agent 页面），把原值写进那台机器 \\`agent.env\\` 的 \\`SFLY_TOKEN\\` 后重启 Agent（0.5.0 的 Agent 认证通过后会因版本不一致自动更新到这一版；低于 0.5.0 的 Agent 被拒绝，要手动重跑安装命令）；已经是带按台凭据的版本时，先签发并换好凭据再升级。升级控制面时，上一版的 Agent 即使用 Agent 凭据连接，它正在排空的任务下载归档、上传产物、任务里下载产物仍照常（三条 HTTP 过渡通道只留给版本不一致的排空连接，ADR 0014）；跨域允许的 \\`x-sfly-nickname\\` 已删除。${guide_sentence}",
		count: 1,
	},
	{
		file: "scripts/release/notes.sh",
		text: "- **\\`install.sh --dev\\` 的命名变了**：不再叫 \\`dev-<系统用户名>-<主机名>\\`。不给 \\`--name\\` 时，装好 \\`sfly\\` 之后用你的登录（\\`SFLY_API_TOKEN\\` 或 \\`sfly login\\`）向控制面注册自己的开发 Agent，名字由控制面生成（\\`dev-<登录名>-<主机>\\`），凭据记在你名下；没有登录也没有终端时直接失败并说明怎么办。重新运行沿用 \\`agent.env\\` 里已有的名字和 Agent 凭据（\\`sfly_agt_\\` 开头；旧版本装的开发机里是共享令牌，不沿用，会注册新的）。以前装的开发 Agent 重新运行后换成新名字，旧名字留在 Agent 列表里（离线），场景里选了旧名字的节点要改。\\`--dev --name <名称>\\` 照旧可用（这时要给管理员签发的凭据）。",
		count: 1,
	},
	{
		file: "scripts/release/notes.sh",
		text: "- **旧开发机重新运行 \\`--dev\\` 撞名**：系统用户名恰好就是登录名、主机名也没变时，新名字和旧名字相同，控制面认为这个名字是别人留下的（你名下没有过它的凭据），注册被拒绝，安装脚本失败并写明办法：加 \\`--dev-host <另一个主机名>\\` 换个名字；或者请管理员为旧名字签发凭据（\\`sfly agent credentials issue <旧名称>\\`），再用 \\`--dev --name <旧名称>\\` 重新运行（凭据经环境变量 \\`SFLY_TOKEN\\` 给）；名字是你自己以前注册的开发 Agent 时，先 \\`sfly agent revoke-dev <名称>\\` 再重新运行。",
		count: 1,
	},
	{
		file: "scripts/release/notes.sh",
		text: "- **\\`--dev\\` 不给 \\`--name\\` 时不能同时给 \\`--token\\`（或设置 \\`SFLY_TOKEN\\`）**：名字和凭据都由控制面生成。环境里还留着 \\`SFLY_TOKEN\\`（旧版本用它传共享令牌）的人照旧命令重新运行会直接报错：\\`unset SFLY_TOKEN\\` 再运行，或者同时给 \\`--name\\`。",
		count: 1,
	},
	{
		file: "scripts/release/std.sh",
		text: "`$SFLY_ADMIN_TOKEN` 是平台管理员本人的个人令牌：在控制台账号菜单的「令牌」页签发（范围要含「发布」），或者用 `sfly login` 登录之后直接 `sfly publish {name} --project public`（命令行自己带着令牌）。之后在场景里选用 `sfly-std` 的节点，版本选 `{version}`。",
		count: 1,
	},
	{
		file: "sdk/python/src/sfly/cli/__init__.py",
		text: "发布到哪个项目：公共项目写 public（标准节点包放在这里，只有平台管理员能发布）；不写时是 $SFLY_PROJECT，其次 sfly login 时记下的项目，都没有时是默认项目 default",
		count: 1,
	},
	{
		file: "sdk/python/src/sfly/cli/agent.py",
		text: "(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL ‹?› | sh -s -- --name ‹?›)",
		count: 1,
	},
	{ file: "sdk/python/src/sfly/cli/agent.py", text: "SFLY_TOKEN=‹?›", count: 1 },
	{
		file: "sdk/python/src/sfly/cli/client.py",
		text: "控制面地址里不要带用户名和密码（‹?›）：用 SFLY_API_TOKEN 或 sfly login 提供身份",
		count: 1,
	},
	{
		file: "sdk/python/src/sfly/cli/client.py",
		text:
			"警告：凭据文件 ‹?› 的权限是 ‹?›，别人也读得到里面的令牌：运行 chmod 600 ‹?›；令牌可能已经泄" +
			"露的话，sfly logout 后重新 sfly login",
		count: 1,
	},
	{
		file: "sdk/python/src/sfly/cli/client.py",
		text: '警告：sfly 命令行（‹?›）与控制面（‹?›）版本不一致，可能不兼容。升级：重新运行 install.sh --dev，或在项目里 uv add --dev "sfly[cli]==‹?›"',
		count: 1,
	},
	{
		file: "sdk/python/src/sfly/cli/session.py",
		text: "在哪个项目里操作（默认 $SFLY_PROJECT，其次 sfly login 时记下的，都没有时 default）",
		count: 1,
	},
	{
		file: "sdk/python/src/sfly/cli/login.py",
		text:
			"问控制面地址、登录名和密码（密码在终端里不回" +
			"显；脚本里用 --password-stdin 从标准输入读一行，密码不能写在命令行参数里），换一个个人令牌写进 $SFLY_HOME/credentials.json（权限 0600），之后 sfly 的平台命令（scenario、run、agent、package、api）都带着它。令牌的原值不打印。环境变量 SFLY_API_TOKEN 优先于这个文件（脚本、CI 里直接设它，不用登录）。这台控制面已经存过令牌时先换到新的、存好，再吊销旧的。退出码：成功 0，失败 2。",
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: "(read -rs SFLY_API_TOKEN && export SFLY_API_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --dev)",
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: "sfly login --server {{SFLY_URL}}",
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: `grep -v -E '^[[:space:]]*SFLY_TOKEN[[:space:]]*=' \\"\\$env_file\\" || true`,
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: `printf '%s=%s\\n' 'SFLY_TOKEN' \\"\\$tok\\"`,
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: `(umask 077; { [ -f \\"\\$env_file\\" ] && grep -v -E \\"^[[:space:]]*SFLY_TOKEN[[:space:]]*=\\" \\"\\$env_file\\" || true; printf \\"%s=%s\\\\n\\" SFLY_TOKEN \\"\\$t\\"; } > \\"\\$tmp\\")`,
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: '(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name "<旧名称>")',
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: "sfly agent credentials issue worker-1 --project default --token-only | ssh worker-1 'read -r SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name worker-1'",
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: `curl -fsSL {{SFLY_URL}}/install.sh | (export SFLY_TOKEN=\\"\\$tok\\"; sh -s -- --name '$name')`,
		count: 1,
	},
	{
		file: "docs/guide/migrate-0-6.md",
		text: `curl -fsS -H "Authorization: Bearer $SFLY_API_TOKEN" '{{SFLY_URL}}/projects/default/runs?status=failed'`,
		count: 1,
	},
];
