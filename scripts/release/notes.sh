#!/usr/bin/env bash
# 输出 Release 说明的固定部分（安装方式）；变更列表由 GitHub 自动生成，接在后面。
#   scripts/release/notes.sh <版本> <镜像名，例如 ghcr.io/x7yue/sfly-server> [上一个稳定版本，如 v0.5.0]
# 镜像标签用 version.sh image-tag 映射：测试版 X.Y.Z+beta.N 写成 X.Y.Z-beta.N（docker tag 不能含 +）；
# 附件名、SDK 与 API 客户端的下载路径用版本号原样（含 +）。
# 测试版的迁移指南链接和「从 vX.Y.Z 升级」里的起点用第三个参数（release.yml 传 previous-tag.sh 算出的上一个稳定 tag，
# 不写死系列号）；没有比基础版本旧的稳定版（首次发版）时不写「从哪个版本升级」。
set -euo pipefail
usage='用法：notes.sh <版本> <镜像名> [上一个稳定版本，如 v0.5.0]'
version=${1:?$usage}
image=${2:?$usage}
from=${3:-}
here=$(cd "$(dirname "$0")" && pwd)
image_tag=$(bash "$here/version.sh" image-tag "$version")

# 测试版（docs/agents/branching-and-release.md「测试版发布」）：开头说明这是测试版、不要用于生产，并链接迁移指南。
# 迁移指南链接和「从 vX.Y.Z 升级」的起点都用第三个参数（上一个稳定版本，不写死系列号）；没有时（首次发版）不写起点。
base=${version%%+*}
minor=${base%.*}
minor=${minor//./-}
guide=https://github.com/x7yue/sfly/blob/dev/docs/guide/migrate-${minor}.md
from=${from#refs/tags/}
from=${from#v}
guide_sentence=""
if [[ -n $from ]]; then
	if [[ $version =~ \+beta\.[0-9]+$ ]]; then
		guide_sentence="从 v${from} 升级的完整步骤见迁移指南：[v${from} → ${base}](${guide})。"
	else
		guide_sentence="从 v${from} 升级的完整步骤见迁移指南：[v${from} → v${base}](${guide})。"
	fi
fi
if [[ $version =~ \+beta\.[0-9]+$ ]]; then
	if [[ -n $from ]]; then
		upgrade="从 v${from} 升级的步骤、数据库迁移和破坏性变更见迁移指南：[v${from} → ${base}](${guide})。"
	else
		upgrade="数据库迁移和破坏性变更见迁移指南：[→ ${base}](${guide})。"
	fi
	cat <<EOF
## 测试版

这是 **sfly ${version} 测试版**（${base} 系列的开发预览，来自 \`dev\` 分支的全部改动），**不要用于生产环境**。${upgrade}

正式版以之后发布的 \`v${base}\` 为准；测试版不占 Latest，也不进正式版的变更列表。

EOF
fi

cat <<EOF
## 安装

控制面和 Agent 需要升级到同一版本：Agent 连上控制面后，从控制面下载与自身版本一致的 SDK 运行时。

**控制面**（Docker 镜像，linux/amd64 与 linux/arm64）

\`\`\`sh
docker pull ${image}:${image_tag}
\`\`\`

无法访问 ghcr.io 时，下载附件 \`sfly-server-${image_tag}-linux-<amd64|arm64>.tar.gz\`，然后执行：
\`gunzip -c sfly-server-${image_tag}-linux-amd64.tar.gz | docker load\`。
部署方式见仓库中的 \`deploy/docker-compose.yml\`。

**Agent**（musl 静态链接，不依赖 glibc 版本）：控制面镜像带着同版本的 x86_64 / aarch64 Agent，在测试机上运行

\`\`\`sh
curl -fsSL <控制面地址>/install.sh | sh -s -- --name <名称>
\`\`\`

离线分发时也可以直接用附件：\`tar -xzf sfly-agent-${version}-x86_64-unknown-linux-musl.tar.gz\`（arm64 机器用 aarch64-unknown-linux-musl）。

**SDK**：\`sfly-${version}-py3-none-any.whl\`（开发者安装 CLI：\`pip install "./sfly-${version}-py3-none-any.whl[cli]"\`）。

**API 客户端**：控制面镜像带着同版本的安装包，在自建页面的项目里运行 \`npm install <控制面地址>/client/${version}/sfly-client-${version}.tgz\`，见控制面开发文档里的「用 API 客户端做自己的页面」。有不兼容的变化时，列在下面的「API 客户端的不兼容变化」里。

校验下载的文件：\`sha256sum -c SHA256SUMS --ignore-missing\`。

## 升级注意：命令行

- **\`sfly debug\`、\`sfly skill update\` 的 \`--project\` 去掉（#499）**：\`--project\` 现在是平台命令共有的选项，用来选项目（\`--project\` > \`SFLY_PROJECT\` > 登录时记下的 > \`default\`）；这两个本地命令的节点包目录改用 \`--package-dir\`（旧名保留过一个版本，用到时提示改名）。还在用 \`--project <目录>\` 的脚本会报错（退出码 2）并提示改成 \`--package-dir\`，不会把目录当成项目名发给控制面。

## 升级注意：Agent 凭据

每台 Agent 现在用管理员为它**按台签发的凭据**连接控制面（\`sfly_agt_\` 开头，只对签发时指定的名字有效；\`Hello.token\` 放它，\`agent.env\` 里写作 \`SFLY_TOKEN\`，名字不变），Agent 下载节点包、上传产物也带着它；控制面派发任务时给每次任务尝试一个只在这次尝试有效、只能下载本项目产物的任务凭据（环境变量 \`SFLY_TASK_TOKEN\`）。协议只新增字段（\`AssignTask.task_token\`），旧 Agent 不认识它照常执行任务。

- **先有管理员账号**：给 Agent 签发凭据要管理员登录（部署时用 \`SFLY_ADMIN_LOGIN\`、\`SFLY_ADMIN_PASSWORD\` 建第一个平台管理员，或初始化码）。在 \`sfly\` 命令行里：\`sfly agent credentials issue <名称> --token-only\`，把原值经管道交给测试机上的安装命令，不要写在命令行参数里（写法见控制面开发文档的「安装 Agent」一节）。
- **不再接受不带凭据的 Agent 和共享令牌（#848）**：控制面只接受管理员按台签发的 Agent 凭据。还没有凭据的 Agent、配了 \`SFLY_AGENT_TOKEN\` 共享令牌的 Agent 连不上，被拒绝的说明里写明怎么签发和换成 Agent 凭据。控制面配了 \`SFLY_AGENT_TOKEN\`（非空）启动直接报错失败，升级前删掉这个环境变量（\`deploy/docker-compose.yml\` 和 \`.env.example\` 已去掉它）；库里旧的共享令牌记录启动时删掉。**从没有按台凭据的版本（如 0.5.0）升级的顺序**：那时没有管理员也没有签发凭据的命令，按台凭据只能由新版控制面签发。先停旧控制面、起新版控制面（启动时自动迁移，旧 Agent 记录都归到 \`default\` 项目、名字不变），建好第一个平台管理员，在 \`default\` 项目为每台旧 Agent 用旧名称签发凭据（\`sfly agent credentials issue <名称> --project default --token-only\` 或控制台 Agent 页面），把原值写进那台机器 \`agent.env\` 的 \`SFLY_TOKEN\` 后重启 Agent（0.5.0 的 Agent 认证通过后会因版本不一致自动更新到这一版；低于 0.5.0 的 Agent 被拒绝，要手动重跑安装命令）；已经是带按台凭据的版本时，先签发并换好凭据再升级。升级控制面时，上一版的 Agent 即使用 Agent 凭据连接，它正在排空的任务下载归档、上传产物、任务里下载产物仍照常（三条 HTTP 过渡通道只留给版本不一致的排空连接，ADR 0014）；跨域允许的 \`x-sfly-nickname\` 已删除。${guide_sentence}
- **被拒绝时 Agent 不再退出**：连接被控制面拒绝（凭据无效或被吊销、名字和凭据不一致、Agent 被停用……）时，Agent 以前直接退出、systemd 每 5 秒拉起一次；现在不退出，按 30 秒起、最长 5 分钟的间隔重试，原因只在第一次和变了的时候打印到标准错误，管理员改好之后自己连上。
- **\`install.sh --dev\` 的命名变了**：不再叫 \`dev-<系统用户名>-<主机名>\`。不给 \`--name\` 时，装好 \`sfly\` 之后用你的登录（\`SFLY_API_TOKEN\` 或 \`sfly login\`）向控制面注册自己的开发 Agent，名字由控制面生成（\`dev-<登录名>-<主机>\`），凭据记在你名下；没有登录也没有终端时直接失败并说明怎么办。重新运行沿用 \`agent.env\` 里已有的名字和 Agent 凭据（\`sfly_agt_\` 开头；旧版本装的开发机里是共享令牌，不沿用，会注册新的）。以前装的开发 Agent 重新运行后换成新名字，旧名字留在 Agent 列表里（离线），场景里选了旧名字的节点要改。\`--dev --name <名称>\` 照旧可用（这时要给管理员签发的凭据）。
- **旧开发机重新运行 \`--dev\` 撞名**：系统用户名恰好就是登录名、主机名也没变时，新名字和旧名字相同，控制面认为这个名字是别人留下的（你名下没有过它的凭据），注册被拒绝，安装脚本失败并写明办法：加 \`--dev-host <另一个主机名>\` 换个名字；或者请管理员为旧名字签发凭据（\`sfly agent credentials issue <旧名称>\`），再用 \`--dev --name <旧名称>\` 重新运行（凭据经环境变量 \`SFLY_TOKEN\` 给）；名字是你自己以前注册的开发 Agent 时，先 \`sfly agent revoke-dev <名称>\` 再重新运行。
- **\`--dev\` 不给 \`--name\` 时不能同时给 \`--token\`（或设置 \`SFLY_TOKEN\`）**：名字和凭据都由控制面生成。环境里还留着 \`SFLY_TOKEN\`（旧版本用它传共享令牌）的人照旧命令重新运行会直接报错：\`unset SFLY_TOKEN\` 再运行，或者同时给 \`--name\`。
- **新 Agent 连旧控制面**：带 Agent 凭据的新 Agent 连一个配了共享令牌的旧控制面会被拒绝（旧控制面只认共享令牌）；没配共享令牌的旧控制面照旧能连。旧控制面不下发任务凭据，Agent 不设置 \`SFLY_TASK_TOKEN\`，SDK 下载产物不带凭据。
- **命令行**：新增 \`sfly agent credentials issue|list|revoke\`、\`sfly agent register-dev|revoke-dev\`；\`sfly agent register-dev\` 没有登录凭据时退出码是 5，名字已被占用（409）时退出码是 6。
EOF
