# 部署控制面

这一页写给部署和维护 sfly 控制面的人：用 Docker 部署、钥匙文件和管理命令、环境变量、反向代理、升级。Agent 的安装见 [安装 Agent](install-agent.md)；助手和工作台（可选）见 [部署助手和工作台](deploy-assistant.md)。

## 用 docker compose 部署

控制面以 Docker 镜像部署（`deploy/docker-compose.yml`，数据库用已有的 PostgreSQL）：

```text
cd deploy && cp .env.example .env   # 填好 DATABASE_URL、SFLY_PUBLIC_URL 等
docker login ghcr.io                 # 私有镜像：用有 read:packages 权限的个人令牌登录
docker compose up -d
```

- 镜像里是打成单文件的控制面、前端产物、数据库迁移、同版本的 SDK 运行时 wheel 和 API 客户端安装包；以 `node` 用户运行，数据（节点包、日志、产物）在卷 `/data`，启动时自动执行迁移，健康检查请求 `/api/health`。
- 无法访问 ghcr.io 时，用 Release 附件里的离线镜像：`gunzip -c sfly-server-X.Y.Z-linux-amd64.tar.gz | docker load`。
- 助手和工作台是可选的，不带 `--profile assistant` 时只有控制面：设置和步骤见 [部署助手和工作台](deploy-assistant.md)。
- 控制面是单进程设计，**同一个数据库只能运行一个实例**；控制面与 Agent 要升级到同一版本（镜像只带同版本的 SDK wheel）。
- 控制面统一配置的 PyPI 镜像和 GitHub Release 镜像见「安装 Agent」的[「镜像」](install-agent.md#镜像)；飞书通知要求控制面能直接访问飞书，见「飞书通知」的[「部署时的出网要求」](feishu-notify.md#部署时的出网要求)；自建页面的跨域（`SFLY_CORS_ORIGINS`）见「用 API 客户端做自己的页面」的[「跨域」](api-client.md#跨域)。

## 钥匙文件

**数据目录里的钥匙文件 `secrets.key`**（#505）：控制面第一次启动时生成，只有属主可读，加密运行的副本（secret 参数的原值）、项目密钥和飞书机器人的 Webhook 地址（#503）都用它，库里只记它的指纹。**它要和数据库分开备份**：丢了、被换了，控制面拒绝启动（说明里写明是哪个文件），要从备份放回原来的那一个；别的用户也读得到时同样拒绝启动，按说明 `chmod 600`。钥匙找不回来时，项目密钥、运行的加密副本和飞书机器人的 Webhook 地址都读不出来了：只能换一套新的数据库和数据目录，重新设置全部项目密钥、重新登记飞书机器人。

## 能力端口的票据

**能力端口的票据**（#504）：Agent 之间、助手服务和工作台之间调用能力端口要用控制面签名的短期票据（JWT，Ed25519），被调用的 Agent 验签名、目标、项目和过期时间，不过就拒绝：派发任务时给它引用的每台 Agent 签一张（到任务超时之后再 10 分钟，最长 7 天），助手的每一轮给工作台签一张；公钥在 Agent 连上时随握手下发。签名钥匙存在数据库里，私钥用 `secrets.key` 加密：两者要是同一套部署的。两个管理命令，在控制面所在的主机或容器里执行（要读得到数据目录和 `DATABASE_URL`，不需要控制面停下）：

- `node main.mjs peer-ticket <项目> <Agent> [--minutes N]`：给这台 Agent 签一张票据（默认 10 分钟，最长 60），印在标准输出，排查和评测用；每次签发在数据目录的 `peer-tickets.log` 记一行（谁、给哪台、到期时间）。容器里：`docker exec <容器> node /app/main.mjs peer-ticket default workbench`。
- `node main.mjs rotate-peer-key [--revoke-old]`：轮换签名钥匙。新钥匙 2 分钟后启用（控制面每 30 秒看一次库，先把新公钥推给在线的 Agent），旧钥匙签过的票据到期之前照样有效，7 天后旧公钥不再下发。钥匙泄露时加 `--revoke-old`：新钥匙立即启用、旧钥匙签的票据立即失效，在线的 Agent 最晚 30 秒后才收到新公钥，这期间的远端调用会失败。不定期自动轮换。

## 环境变量的取值和启动检查

保留期、大小上限、登录的空闲期限和后台定期任务的最短间隔（`SFLY_RETENTION_DAYS`、`SFLY_METRIC_RETENTION_DAYS`、`SFLY_LOG_LIMIT_MB`、`SFLY_ARTIFACT_LIMIT_MB`、`SFLY_METRIC_LIMIT_MB`、`SFLY_LOGIN_IDLE_HOURS`、`SFLY_BACKGROUND_MIN_INTERVAL_SECONDS`）在 `deploy/.env.example` 里写明了取值范围，docker compose 会把它们传给控制面：保留天数大于 0、最大 36500（约 100 年，**不想清理就填 36500**，没有别的「永不清理」的写法），大小上限换算成字节后在 1 到 2^53 − 1 之间，登录的空闲期限 2 分钟（写 0.0334 小时或更大）到 876000 小时，后台定期任务的最短间隔 0.25 到 3600 秒（默认不设，各个任务按自己的间隔；设大了控制面少查几次数据库，任务超时的判定、飞书通知的兜底、指标落库最多晚这么久）。不是数、不是有限的数、超出范围的值在控制面启动时就报错退出（写明变量名、填的原文和范围，几个一起报），不会启动之后才悄悄出错。字符串类的也一样（#619）：`SFLY_PUBLIC_URL`（带协议和主机的 http 或 https 地址）、`SFLY_PUBLIC_GRPC_URL`、`DATABASE_URL`（数据库连接库 pg 自己解析得了的连接串，Unix 套接字的写法也行）、两个镜像（http 或 https 地址；PyPI 镜像还认 `file://` 地址和绝对路径，GitHub Release 镜像还认 `file://` 地址：内网、离线的部署用共享目录做镜像）、`SFLY_CORS_ORIGINS`、`SFLY_TRUST_PROXY`，以及要一起给的 `SFLY_ADMIN_LOGIN` 和 `SFLY_ADMIN_PASSWORD`，和数值类的一起检查、一次报完（报错的顺序是读的顺序，是稳定的）。检查不比真正用这个值的一方更严：连接库、uv 认的写法，检查就认。报错里只回显数值类的值，最多 12 个字符（端口、天数、大小上限、代理的层数；更长的只说有多少个字符）：地址类（对外地址、两个镜像、`SFLY_CORS_ORIGINS`、`SFLY_DEV_ORIGINS`）、代理信任的地址段、数据库地址、管理员的登录名和密码一律不回显，说明里只说是哪个变量、第几项、哪里不对和一个正确的写法，所以凭据不会进启动输出和容器日志（地址的主机位置没有长度上限，什么都装得下，所以不回显它）。要填的变量见 `deploy/.env.example`，其余可选配置见 `apps/server/src/main.ts` 顶部注释（`.env.example` 开头也这样写）。

初始管理员（`SFLY_ADMIN_LOGIN`、`SFLY_ADMIN_PASSWORD`）有意不在 compose 里传，说明在 `deploy/.env.example`。compose 里 `.env` 的 `SFLY_HTTP_PORT`、`SFLY_GRPC_PORT` 只是宿主机端口的映射，控制面看不到；端口的空串用默认端口。

### 地址类的变量

`SFLY_PUBLIC_URL`、`SFLY_PUBLIC_GRPC_URL`、`SFLY_PYPI_MIRROR`、`SFLY_GITHUB_RELEASE_MIRROR`（#619）要写成 `http://` 或 `https://` 开头、有主机的地址（镜像还认 `file://`，见下面「镜像地址的写法」）；对外地址和网关地址另外不能带用户名密码、`?`、`#`，网关地址不能带路径。没写协议（`sfly.internal:8080`、`mirrors.ustc.edu.cn/pypi/simple`）、协议写错（`http//sfly:8080`）的，启动前就是一行说明。compose 会把 `SFLY_PUBLIC_URL` 和两个镜像传进容器。`SFLY_TRUST_PROXY`、`SFLY_CORS_ORIGINS`、`SFLY_ADMIN_LOGIN` 和 `SFLY_ADMIN_PASSWORD` 写错也是和别的一起、一次报完。

### 镜像地址的写法

`SFLY_PYPI_MIRROR` 和 `SFLY_GITHUB_RELEASE_MIRROR`（#619）认 uv 认的写法：`http://`、`https://` 地址（可以带用户名密码；Agent 的日志和失败原因里写 `***`，#733。凭据写在地址里只在 Agent 握手时下发给带 Agent 凭据的连接（以旧方式——共享令牌、不带凭据——连接的拿到的是去掉用户名和密码的地址，#494）；不用登录就能读的 `/install.sh` 和 `/sdk/project-settings`（`sfly init` 读它）给的是去掉用户名和密码的地址（按单个地址去，去不干净的当没配、启动时警告），#755：开发机上要认证的，凭据放各台机器的 `~/.netrc`，见「安装 Agent」的[「带用户名和密码的私有索引」](install-agent.md#带用户名和密码的私有索引)），PyPI 镜像还认 `file://` 地址和绝对路径（`/mnt/mirror/pypi/simple`），GitHub Release 镜像还认 `file://` 地址（裸的绝对路径 curl 不认，要写成 `file:///mnt/mirror/github-release`）。

### `DATABASE_URL`

`DATABASE_URL`（#619）在启动时先交给连接库（pg）自己解析一遍，**只拒连接库也解析不了的写法**（端口不是数字或超出范围、地址里有不该有的字符、写了多个主机、`sslcert`、`sslkey`、`sslrootcert` 指的文件读不到……）：启动前就是一行说明（说明里不回显填的值，里面有密码）。连接库认的写法都能用，包括 Unix 套接字的三种（`postgres://用户:密码@/库名?host=/var/run/postgresql`、`/var/run/postgresql 库名`、`socket:/var/run/postgresql?db=库名`，主机写成 `%2F` 编码的目录也行）、多个参数、`sslmode`、IPv6 地址；**写成 `用户:密码@主机/库名`（带 `@`、没有 `://`）的启动时就拒绝**：连接库不是照这个写法的意思用它，而是把整串当成库名、主机取默认值，第一次连库时把这串（含密码）当库名发给默认的主机；说明是固定的文字（「看起来带了用户名和密码，但没有写协议」，不回显填的值）。别的不带 `://` 的写法放行：Unix 套接字的路径、单独一个库名。**空串（`DATABASE_URL=`）和只有空白的**和别的变量一个规矩，当作没设置，用内置的默认地址 `postgres://sfly:sfly@127.0.0.1:5432/sfly`，不读 `PG*` 环境变量（`PGHOST`、`PGUSER`、`PGDATABASE`……）；compose 里 `DATABASE_URL` 是必填的，不能留空。`reset-password` 子命令读 `DATABASE_URL` 也按同样的规矩，写法和结果和控制面一致。

### 数据目录和监听地址

`SFLY_DATA_DIR`（#651）指的目录在启动时试写一次，写不了就启动失败（Docker 卷、挂载的宿主机目录的属主不对最常见：镜像里控制面以 `node`（uid 1000）运行），说明里写目录、当前用户和怎么改（`docker compose logs sfly` 第一行）。目录不存在时控制面会建它。`SFLY_DATA_DIR` 要写绝对路径，`~` 开头的不合法（环境变量里没有人展开它）；数据目录写不了时说明里写它的完整路径（启动输出和 `docker compose logs` 里都看得到：不要把要保护的东西写进目录的路径）。

`SFLY_HTTP_HOST`、`SFLY_GRPC_HOST` 只认 IP 地址或主机名（空串当作没设置），写成带协议、用户名密码、端口或路径的地址启动失败；compose 没有把这两个变量传进容器（容器里监听的就是 0.0.0.0），直接设环境变量运行的才会碰到。没设置（或空串）时只监听 IPv4 的 `0.0.0.0`；要同时监听 IPv6，写 `::`。**主机名只认字母、数字、连字符、下划线和点**（每一段不超过 63 个字符、总长不超过 253 个字符；IPv6 地址不带方括号，带区域标识时区域标识也算在总长里）。检查认的写法监听时仍可能失败（解析不了、本机没有这个地址）：说明只写变量名、端口和错误码，不带地址。

### 启动失败时

`restart: unless-stopped` 会让容器反复重启，页面和 Agent 一直连不上。看控制面的启动日志（`docker compose logs sfly`）：第一行是「sfly: 控制面没有启动，…」，写明是哪个变量和要求（数值类的还写填的值，最多 12 个字符；地址、名单、代理、数据库地址、监听地址、密码一律不回显；数据目录写不了时写它的完整路径），几个不合法的一次报完。改 `.env` 里对应的值，再 `docker compose up -d`。

## 反向代理

需要 TLS 或统一入口时，按 Fastify 官方建议在前面加反向代理。SSE 要关闭代理缓冲；Agent 网关是 gRPC（HTTP/2），要么单独开放 50051，要么用 `grpc_pass` 转发。nginx 示例：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_buffering off;          # SSE
    proxy_read_timeout 1h;
    client_max_body_size 1g;      # 节点包与产物上传
    proxy_set_header Host $host;                              # 原样传 Host，见下面「登录与反向代理」
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;  # 把对端地址追加在最后
}
```

日志下载（`GET /runs/:id/logs/download`、`GET /tasks/:id/logs/download`）靠 `proxy_http_version 1.1` 才分得出「没下完」：控制面在下载的过程中发现日志文件被删除、被截短，会断开连接。代理用 HTTP/1.0 连控制面时（nginx 1.29.7 之前 `proxy_http_version` 的默认值就是 1.0）响应靠关闭连接来结束，断开和正常结束分不出来，客户端拿到的文件只有断开之前的行，也不报错；用上面的示例（`proxy_http_version 1.1`）就看得出来（curl 退出码非 0，命令行 `sfly run logs --all` 报 `download_incomplete`）。命令行另外按响应头 `x-sfly-log-expect`（范围内有日志的任务数、各任务最后一个序号之和，大小固定）核对：代理用 HTTP/1.0 时，命令行也看得出没下完（浏览器的下载是普通下载，不核对；旧的控制面没有这个头，不核对）。

## 登录与反向代理

登录与反向代理（ADR 0029）：

- **浏览器要用 `SFLY_PUBLIC_URL` 打开控制台。** 登录 Cookie 只认同源的请求；内网用 http 访问时浏览器不发 `Sec-Fetch-Site`，控制面看请求的 `Origin`：配了 `SFLY_PUBLIC_URL` 就和它比，没配就和请求的 `Host` 比。对不上（主机名对 IP、端口不同、反向代理改写了 `Host` 又没配公开地址）时，页面看起来登录着，写请求却被当作没有登录，登出也不生效。登录页和控制台顶部会提示「请用 <公开地址> 打开」。所以反向代理后面要配 `SFLY_PUBLIC_URL`（浏览器看到的地址），或者让代理原样传 `Host`（nginx 的 `proxy_set_header Host $host`）。
- **来源地址（登录限速用）和 `SFLY_TRUST_PROXY`**：来源地址默认取 TCP 对端的地址。反向代理把它看到的客户端地址追加在 `X-Forwarded-For` 的最后，客户端自己写的在前面，所以要取「可信代理之前的那一个」，最左边的一段不作数（每次换一个就能绕过限速）。每个取值的意思：
  - 不设置（空、`false`、`0`）：不看 `X-Forwarded-For`，来源地址是 TCP 对端。**在反向代理后面这样配，所有人是同一个来源地址**：一个人输错很多次，这个地址上的所有人都被限速。
  - 代理的地址段，例如 `127.0.0.1,10.0.0.0/8`（推荐）：连接控制面的对端在段里，才信它带来的 `X-Forwarded-For`，从右往左跳过段里的地址，第一个不在段里的就是客户端；直连的客户端不在段里，写什么都不作数。
  - 代理的层数 `1`（也可以写 `true`）、`2`……（最多 10）：不管直连的对端是谁，都跳过右边这几个地址。用它时控制面的端口只能经代理访问（防火墙、只监听内网地址），否则直连的客户端能伪造来源。**层数要和实际的代理层数一致**：配多了，取到的是客户端自己写的地址，限速会被伪造的来源绕过；配少了（两层代理只写 `1`），取到的是内层代理的地址，所有人落在同一个限速桶里（偏向多拦，不是绕过）。
  - 写错了（认不出的值）启动失败，不会悄悄退回到不信任或全信任。

  限速用的来源地址会去掉端口，IPv6 按 /64 归在一起（同一个用户通常拿到一整个 /64）。
- **限速的维度**：按「登录名 + 来源地址」连续失败 5 次之后每次失败等待翻倍（2 秒起，上限 15 分钟），同一个来源地址上失败 30 次之后整个地址也限速；验证在途的尝试也算（并发的请求绕不过）。没有只按登录名（不看来源）的限速：那样任何人都能不停地输错，把某个账号（尤其是管理员）锁在外面，忘了密码的补救只有主机上的命令。另有并发上限：同时验证（和计算）的密码最多 2 个，再多的排队（最多 16 个），队列满了直接回 503 并带 `Retry-After`，不去算哈希：scrypt 和任务日志、产物、节点包下载共用一个线程池，没有上限时一阵并发的登录就能拖慢它们。
- **事件流**：登录被注销、用户被停用、令牌被吊销时，进程内立即关掉他已经打开的事件流；主机上的 `reset-password` 命令、直接改库、空闲期限到了这些进程内收不到通知的失效，由控制面每 30 秒重新检查一次打开着的流的凭据：**最迟 30 秒之后流被关**。
- **控制面用独立的主机名**，不和不受信任的应用共用父域：同站的别的子域可以写一个同名的 Cookie 盖住登录 Cookie（`__Host-` 前缀这一步没有做）。

## 不用 Docker 运行

不用 Docker 时，在 `.node-version` 指定的 Node 上直接运行 `pnpm bundle:server` 的产物：`node --enable-source-maps out/server/main.mjs`（前端、SDK、API 客户端、迁移、用户文档、Agent 目录和 install.sh 自动取 `main.mjs` 旁边的 `web/`、`sdk/`、`client/`、`drizzle/`、`docs/`、`agent/`、`install.sh`）。

## 升级

**升级时先停掉旧版控制面，再启动新版**，不要让两个版本同时连着同一个数据库：新版的迁移给场景、运行、Agent、节点包和飞书机器人加上了所属的项目（非空的列），迁移完成之后，旧版代码再插入运行或场景会因为缺这一列而失败。控制面与 Agent 要升级到同一版本。

### 所有调用都要凭据

**所有调用都要凭据**（#494）：不带凭据、只带共享令牌的请求一律 401，控制台没有登录就去登录页。升级之前：先建好第一个平台管理员（`SFLY_ADMIN_LOGIN`、`SFLY_ADMIN_PASSWORD`，或启动日志里的初始化码），把用户加进项目；命令行升级（重新运行 `install.sh --dev`）后 `sfly login`，脚本和 CI 设 `SFLY_API_TOKEN`；API 客户端给 `token`；自建页面换成项目令牌。`SFLY_AGENT_TOKEN` 至少 32 个字符，短了控制面起不来（用 `openssl rand -hex 32` 生成，用它的 Agent 的 `agent.env` 一起换）。以旧方式（共享令牌、不带凭据）连接的 Agent 还能用，只是在任何一个项目登记工作台之前（见「部署助手和工作台」的[「登记工作台」](deploy-assistant.md#登记工作台)）：下载归档、上传和下载产物只对它手上的任务放行（窗口期内知道任务 ID 的人能不带凭据下载那次运行的产物），镜像地址里的用户名和密码不发给它；下一版起不再接受（#848）。

### 建用户、停用和重置密码

第一个平台管理员建好之后（初始化页，或 `SFLY_ADMIN_LOGIN`、`SFLY_ADMIN_PASSWORD`），其余的用户由平台管理员在控制台上建：右上角账号菜单里的「用户」（地址 `/admin/users`，只有平台管理员看得到这一项）。

- **建用户**：登录名（小写字母、数字和下划线，1–32 个字符，建好不能改）、显示名、初始密码（输两遍）、是不是平台管理员（默认不是）。建好之后把初始密码告诉他，他登录后用账号菜单里的「修改密码」自己换。新用户不属于任何项目：到项目设置里按登录名把他加进项目（项目管理员也能加）。
- **停用、恢复**：停用后他的登录和个人令牌立即失效；成员关系、他建的场景和运行都保留，恢复后他重新登录即可。不能停用自己，让另一位平台管理员来。
- **重置密码**：输两遍新密码，他的全部登录随之退出（个人令牌不受影响）。不能重置自己的，用「修改密码」；唯一的平台管理员忘了密码时在控制面所在的主机上执行 `reset-password` 命令。

页面做的就是接口的事，接口只认平台管理员的登录 Cookie（个人令牌和 `sfly api` 都用不了）：`GET /users`、`POST /users`、`POST /users/:id/disable`、`/enable`、`/password`。页面不能用时（比如脚本批量建用户）在浏览器里带着登录 Cookie 调这几个接口。页面不做删除用户、改登录名、改是不是平台管理员。

### 升级前检查 `.env`

这几个变量以前不在 `docker-compose.yml` 里，换上新的 compose 之后行为会变：

- **以前写了也不生效的，换上新的 compose 之后会生效（这一条最要紧）。** `SFLY_RETENTION_DAYS`、`SFLY_METRIC_RETENTION_DAYS`、`SFLY_LOG_LIMIT_MB`、`SFLY_ARTIFACT_LIMIT_MB`、`SFLY_METRIC_LIMIT_MB`、`SFLY_LOGIN_IDLE_HOURS` 以前不在 compose 的 `environment` 里，`.env` 里写了控制面也读不到，一直是默认值。例如 `.env` 里一直放着 `SFLY_RETENTION_DAYS=7`：升级之后保留期从 30 天变成 7 天，运行结束超过 7 天的日志和产物会被清理（不可恢复）。升级前先看一眼 `.env` 里有没有这几项、值是不是你现在想要的，不想要的删掉或留空。
- **以前能启动、现在启动失败的写法**（按部署方式分开看；现在的写法见上面「环境变量的取值和启动检查」）：
  - **用 compose 部署的**：这六个变量以前根本没传进容器（见上一条），所以 `.env` 里这六项现在不合法的**任何**写法（`10MB`、`30d`、`0`、`abc`、保留天数超过 36500、登录的空闲期限不到 2 分钟……）以前都能启动，升级后控制面启动失败。
  - **直接给进程设环境变量的**（`docker run -e`、从源码起）：以前能启动、现在失败的有——`Infinity`、`1e400`（保留天数、日志和指标的上限、登录的空闲期限都受影响；保留天数写 `Infinity` 正是以前「清理每分钟报错、悄悄不清理」的那种）；保留天数超过 36500（想「永不清理」而填了很大的数的，改填 36500；36501 到约 247 万这一段以前真的能用，效果就是不清理）；十六进制（`0x1E`）；日志和指标的上限换算成字节后不到 1 字节（`0.0000001`，以前上限就是 0 字节）或超过 2^53 − 1（`8589934592`、`1e300`：这两个上限以前不检查范围，只有产物的上限检查）；登录的空闲期限超过 876000 小时或不到 2 分钟；端口写成 `+8080`、`8080.0`、`1e3`、`0x1F90`、`-0`。（`10MB` 这种带单位的写法以前直接设环境变量就启动不了，不在这一类。）
  - **端口的空串**是行为变化，不是启动失败：以前读成 0（让系统随机选端口），现在用默认端口，仍然能启动。
  - **地址类的变量**（#619，compose 和直接设环境变量的都受影响）：`SFLY_PUBLIC_URL`、`SFLY_PUBLIC_GRPC_URL`、`SFLY_PYPI_MIRROR`、`SFLY_GITHUB_RELEASE_MIRROR` 以前原样往下传。没写协议（`sfly.internal:8080`、`mirrors.ustc.edu.cn/pypi/simple`）以前也能启动：对外地址残缺，Agent 拿到的下载地址和网关地址是坏的，镜像到 Agent 装依赖时才失败；现在启动时就报错，写法见上面「地址类的变量」「镜像地址的写法」。compose 会把 `SFLY_PUBLIC_URL` 和两个镜像传进容器，升级前看一眼 `.env` 里这几项的写法。协议写错（`http//sfly:8080`）以前是 HTTP 已经开始监听之后才带着堆栈崩溃，现在启动前就是一行说明。`SFLY_TRUST_PROXY`、`SFLY_CORS_ORIGINS`、`SFLY_ADMIN_LOGIN` 和 `SFLY_ADMIN_PASSWORD` 写错以前也是启动失败（带堆栈的未捕获错误），现在和别的一起、一次报完，没有堆栈。
  - **`DATABASE_URL`**（#619）：以前原样交给连接库（pg），现在启动时先检查（写法见上面「`DATABASE_URL`」）：连接库也解析不了的写法以前在第一次连数据库时才失败（带堆栈），现在启动前就是一行说明；写成 `用户:密码@主机/库名` 的现在启动时就拒绝。**空串（`DATABASE_URL=`）和只有空白的行为变了**：以前原样交给连接库，它退回去读 `PG*` 环境变量（`PGHOST`、`PGUSER`、`PGDATABASE`……）；现在当作没设置，用内置的默认地址 `postgres://sfly:sfly@127.0.0.1:5432/sfly`。靠「`DATABASE_URL` 留空加 `PG*`」连数据库的部署（直接设环境变量的；compose 里 `DATABASE_URL` 是必填的，不能留空），升级前把 `DATABASE_URL` 写成完整的连接串。
  - compose 里 `.env` 的 `SFLY_HTTP_PORT`、`SFLY_GRPC_PORT` 只是宿主机端口的映射，控制面看不到，不受影响。
- **`SFLY_TRUST_PROXY`、`SFLY_PUBLIC_GRPC_URL`**（#650）：以前 `.env` 里写了也传不进容器（compose 的 `environment` 里没有它们），现在传进去了。`.env` 里已经写着它们的部署，升级后行为会变，这正是写它们时想要的行为：写了 `SFLY_TRUST_PROXY` 的，登录限速开始按它取来源地址（反向代理后面不再所有人共用一个来源地址）；写了 `SFLY_PUBLIC_GRPC_URL` 的，下发给 Agent 的网关地址开始用它（以前取 `SFLY_PUBLIC_URL` 的主机加 50051），之后新装的 Agent 才会写进新的地址。**写错的值现在会让控制面启动失败**（#619 起启动时检查：代理信任只认地址段、层数、关键字；网关地址要带协议、不带路径）：升级前对着 `deploy/.env.example` 和上面「登录与反向代理」看一眼 `.env` 里这两项写的值。
- **数据目录、监听地址**（#651）：`SFLY_DATA_DIR` 指的目录写不了时以前控制面照常启动，要到第一次写文件（上传产物、写任务日志、存节点包）才报错；现在启动时试写一次，写不了就启动失败（见上面「数据目录和监听地址」）。`SFLY_HTTP_HOST`、`SFLY_GRPC_HOST` 写成带协议、用户名密码、端口或路径的地址以前原样交给监听（失败的报错会把整串带出来），现在启动失败。**空串的行为变了**：以前空串原样交给监听，同时监听 IPv4 和 IPv6（`::`）；现在和没设置一样，只监听 IPv4 的 `0.0.0.0`。靠空串同时监听 IPv6 的，改写成 `::`。以前能监听的主机名写法里，带字母、数字、连字符、下划线和点以外字符的现在启动失败。`SFLY_DATA_DIR` 写成 `~` 开头的以前会在当前目录下建出一个叫 `~` 的目录，现在不合法，要写绝对路径。
- **启动失败时**：看上面「启动失败时」。
