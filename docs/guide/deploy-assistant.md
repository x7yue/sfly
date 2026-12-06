# 部署助手和工作台

这一页写给部署 sfly 的人：怎么在控制面旁边开助手（会话功能）和它用的工作台。控制面本身的部署见 [部署控制面](deploy.md)。

助手（会话功能，ADR 0027）是可选的：compose 里放在 `assistant` profile 里，不带它时只有控制面（`docker compose config` 的输出和没有这几个服务时一样），不用助手的部署不带 pi。带上 `--profile assistant`（或 `COMPOSE_PROFILES=assistant`）多三个服务，**都不映射端口**：

| 服务 | 镜像 | 卷 | 谁连得到它 |
|---|---|---|---|
| `sfly-assistant` | `ghcr.io/x7yue/sfly-assistant:<SFLY_VERSION>`：助手服务和 pi（Node） | `sfly-assistant-data`（会话目录）；模型文件只读挂载到 `/config/models.json`；内存上限 2 GiB | 同一个网络里的容器连得到它的端口（工作台连不到：出网名单不放行），每个请求要带共享密钥 `SFLY_ASSISTANT_SECRET`：只有控制面有它 |
| `sfly-workbench` | `ghcr.io/x7yue/sfly-workbench:<SFLY_VERSION>`：Debian slim 加 git、ripgrep、fd、jq、curl、procps、python3、iptables；**没有 Node，没有 pi，没有 Agent**，非 root 用户（uid 1000） | `sfly-workbench-home`（家目录）、`sfly-workbench-work`（工作区 `/work`） | 同一个网络里的控制面和助手服务：不映射（能力端口只认控制面签的票据，#504；也不让网络外够得着它） |
| `sfly-workbench-firewall` | 同一个工作台镜像，以 root 运行出网名单（`deploy/workbench/firewall.py`），只加 `NET_ADMIN` | 无 | 工作台的网络命名空间归它（工作台是 `network_mode: service:sfly-workbench-firewall`），网络别名 `sfly-workbench` 挂在它上面；见下面「出网名单」 |

## 开助手

按顺序做：

1. 在 `.env` 里设置（`deploy/.env.example` 里每一项都有说明）：

   ```ini
   SFLY_ASSISTANT_URL=http://sfly-assistant:8090   # compose 里助手服务的服务名；控制面和助手服务读同一个 SFLY_ASSISTANT_SECRET
   SFLY_ASSISTANT_SECRET=<openssl rand -hex 24 的输出>
   SFLY_WORKBENCH_NAME=workbench                   # 工作台容器里那台 Agent 的名字（不写就是 workbench）：下面按这个名字签发凭据、登记
   SFLY_ASSISTANT_MODEL=gateway/<模型 id>          # 模型文件和这几项的写法见下面「助手的模型」
   SFLY_ASSISTANT_MODELS_FILE=./assistant-models.json
   MODEL_API_KEY=<模型的密钥>                      # 模型文件里 "$MODEL_API_KEY" 引用的变量，只传给助手容器
   ```

   `SFLY_WORKBENCH_TOKEN` 先留空，下一步才有。
2. 先起控制面并建好管理员：`docker compose up -d`，用启动日志里的初始化码在 `/setup` 页建第一个平台管理员（见「部署控制面」的[「所有调用都要凭据」](deploy.md#所有调用都要凭据)）。
3. **给工作台签发它自己的 Agent 凭据**（不用共享令牌 `SFLY_AGENT_TOKEN`：共享令牌能冒充任何一台 Agent；Agent 凭据只对签发时指定的名字有效，泄露了吊销它就行）。在装了 `sfly` 命令行的机器上（Release 附件的 wheel，或别的开发机）：

   ```text
   sfly login --server <控制面地址>        # 管理员登录
   sfly api POST /projects/default/agents/workbench/credentials
   ```

   响应里的 `token`（`sfly_agt_` 开头）是原值，**只显示这一次**，填进 `.env` 的 `SFLY_WORKBENCH_TOKEN`（`.env` 里写着凭据，权限设成只有部署的人读得到）。`workbench` 换成你在 `SFLY_WORKBENCH_NAME` 里写的名字。等价的专用命令是 `sfly agent credentials issue workbench --token-only`（只把原值写到标准输出）。
4. 起助手和工作台：`docker compose --profile assistant up -d`。第一次启动工作台时它从控制面装 Agent、uv 和 sfly 命令行，要一两分钟（下面「工作台容器」）。
5. **登记工作台**：工作台在 Agent 页上在线（它用自己的 Agent 凭据连上来过）之后，平台管理员登记它（部署里第一次登记要平台管理员，见下面「登记工作台」）（控制面里没有指名工作台的环境变量，不登记就是「助手」页写「没有登记工作台」）：

   ```text
   sfly api PUT /projects/default/workbench --body '{"agent": "workbench"}'
   ```

   `workbench` 换成工作台那台 Agent 的名字。**登记之后控制面只接受 Agent 凭据，共享令牌（`SFLY_AGENT_TOKEN`）和不带凭据的连接都被拒绝**，对整个部署生效、不只这个项目；条件、被拒绝时怎么办见下面「登记工作台」。
6. 确认：`docker compose --profile assistant ps` 里三个服务都在；控制台的 Agent 页上 `workbench` 在线、「与控制面一致」是「是」；「助手」页顶上的就绪状态是可以用（没有就绪时它写明缺什么：模型没配、没有登记工作台、工作台不在线……）。

## 登记工作台

登记工作台用 `PUT /projects/<项目>/workbench`（请求体 `{"agent": "<Agent 的名字>"}`，项目管理员；用 `sfly login` 登录的个人令牌或控制台的登录，项目令牌、会话令牌不行）。**部署里第一次登记要平台管理员**：它让整个部署只接受 Agent 凭据，不能撤回；项目管理员来登记时是 403 `workbench_switch_platform_admin_only`。登记过一次之后，项目管理员可以登记、换自己项目的工作台：

- **条件**（任何一条不满足就是 409，不改任何东西，响应的 `error.code` 说是哪条）：
  - 这台 Agent 在这个项目里，而且**用自己的 Agent 凭据连上来过**（最近一次连接用的是 Agent 凭据）、没有被停用：`workbench_agent_unknown`（没有这台 Agent，或它在别的项目里：说法一样）、`workbench_agent_not_on_credential`、`workbench_agent_disabled`；
  - **部署里没有停用的 Agent 都已经换成 Agent 凭据**：`agents_not_on_credentials`，`error.details.agents` 列出这个项目里还没换的 Agent 的名字，`error.details.other_projects` 是别的项目里还没换的台数（不给名字，说明里写「另有 N 台在别的项目里，请部署者处理」）。「换了」按每台 Agent **最近一次连接用的是不是 Agent 凭据**算：只签发过凭据、没用它连上来过的不算换了（要换进它的 `agent.env`、重启，连上来之后才算）；停用的 Agent 不算。**这一条只在第一次登记时查**：控制面已经只接受 Agent 凭据（已经有项目登记过工作台）之后，旧方式的 Agent 反正连不上，换工作台不再查它，只看上面工作台本身的那三条。
- **被拒绝时怎么办**：对列出的每一台，二选一，然后再登记一次：① 给它换成 Agent 凭据（`sfly agent credentials issue <名字> --token-only` 签发，写进那台机器的 `agent.env` 里的 `SFLY_TOKEN`（`.env` 不是它的配置），重启 Agent，到 Agent 页上看它「最近一次连接用的是 Agent 凭据」；换法见「安装 Agent」的[「Agent 凭据」](install-agent.md#agent-凭据)）；② 不用它了就停用（`sfly api POST /projects/<项目>/agents/<名字>/disable`），停用的不挡登记，停用的 Agent 连不上也不派发。
- **登记之后，各种连接的去留**：带 Agent 凭据的 Agent 照常；**共享令牌的连接和不带凭据的连接都被拒绝**（包括以前能连上的、已经登记过的名字），Agent 不退出，标准错误里写着「控制面已经登记了工作台，只接受 Agent 凭据」，换上 Agent 凭据之后它自己连上；已经连着的带 Agent 凭据的连接不受影响。登记不会断开任何已经连着的连接（条件保证登记那一刻没有以旧方式连着的 Agent）；检查和登记在引擎的锁里一起做，和连接的登记互斥，所以登记的那一刻一台旧方式的 Agent 同时连上来，要么登记被拒绝并列出它，要么它被拒绝。这个开关由库里是不是有项目登记了工作台得出，控制面重启之后照旧。**登记同时关掉 Agent 请求控制面的 HTTP 的过渡放行**（#494）：以旧方式连着的 Agent 下载节点包归档、上传和下载产物，只在还没有任何项目登记工作台时放行，而且只放行它手上那次任务用得到的；登记之后都要 Agent 凭据换来的任务凭据。
- **换一台工作台**：用另一台 Agent 再登记一次（工作台本身的三条条件照旧，上一条里「部署里都换成 Agent 凭据」不再查）；响应里的 `previous_agent` 是换下来的。登记同一台是幂等的。**换的时候在做的一轮不受影响**：它在原来的工作台上做完（这一轮开始时交给助手服务的是当时的工作台，登记不打断它、不重发）；**下一轮**（对这个会话再说话，或者新建会话）才交给新的工作台，就绪状态和写接口每次读登记的那一台。**新工作台的 `/work` 里没有原来那台的文件**（工作区是每台工作台自己持久卷上的 git 仓库，不会跟着登记搬过去）：换了之后会话在新工作台上从一个空的工作区开始，要留的东西先从原来的工作台拷出来。**没有注销登记的接口**：共享令牌不再接受是有意的单向开关（注销等于重新打开共享令牌的口子）。确实要退回登记之前（例如要退回旧版本的控制面），停掉控制面，在库里 `update projects set workbench_agent = null`，再启动。

## 工作台容器

工作台容器的文件在 `deploy/workbench/`：

- **Agent 不烤进镜像**，来自控制面：入口脚本从控制面（compose 里的服务名 `http://sfly:8080`）下载 `install.sh`，按「安装 Agent」的 [`--dev`](install-agent.md#开发机--dev) 方式装好（Agent、uv、sfly 命令行，版本和控制面一致），然后前台启动 Agent。Agent 之后自己自更新（ADR 0014），**`sfly` 命令行不会**（它钉在装时的版本），所以每次启动入口脚本还要对一下控制面的 `install.sh`，变了就重装（下面「已经装好」）。所以镜像只在操作系统工具变化时才不同。
- **`SFLY_PUBLIC_URL` 写浏览器看到的地址，工作台容器也要连得到它。** 它同时决定登录 Cookie 的跨站检查（见「部署控制面」的[「登录与反向代理」](deploy.md#登录与反向代理)：从别的地址打开控制台，写请求会被当成没有登录）和 `/install.sh` 里写给 Agent 的控制面地址、网关地址（`SFLY_PUBLIC_GRPC_URL`，不设时取同一个主机的 50051）。**不要为了让工作台连得上把它改成服务名 `http://sfly:8080`**：浏览器和飞书卡片里的链接都会指向打不开的地址。让工作台容器连得上这个地址，在 `docker-compose.override.yml` 里二选一：

  - 公开地址是 `http://<主机名>:8080`、网关是 50051（容器里的端口）：给 `sfly` 服务加一个和公开地址主机名相同的网络别名，容器里这个主机名就指到控制面容器：

    ```yaml
    services:
      sfly:
        networks:
          default:
            aliases: [sfly.example.com]   # SFLY_PUBLIC_URL 里的主机名
    ```

  - 公开地址经过宿主机上的反向代理（https、80、443……），或端口不是 8080 和 50051（宿主机映射的端口和容器里的不一样）：让工作台把这个主机名指到宿主机，连宿主机上发布出来的端口。**前提两条**：宿主机的防火墙放行从容器网段到这些端口的连接；反向代理监听的是所有地址，不只 `127.0.0.1`（容器是从宿主机的网桥地址连进来的）。公开地址写的是 IP 地址时通常什么都不用改（容器里本来就连得到）：

    ```yaml
    services:
      sfly-workbench-firewall:
        extra_hosts: ["sfly.example.com:host-gateway"]   # 主机名换成 SFLY_PUBLIC_URL 里的
    ```

    加在 `sfly-workbench-firewall` 上，不是 `sfly-workbench`：工作台共用它的网络命名空间和 `/etc/hosts`（Docker 不让共用网络的容器自己加 `extra_hosts`），出网名单也按它解析这个主机名。

  改了公开地址（主机名或端口）之后 `docker compose --profile assistant up -d`，不要只重启工作台：出网名单是在 `sfly-workbench-firewall` 创建时按公开地址和网关定的，运行中只重新解析原来的主机名。`up -d` 按新地址重建它、写好新规则（`docker compose --profile assistant ps` 里它是 `healthy`），工作台跟着重启，入口脚本发现 `install.sh` 变了会重装，`agent.env` 里的地址随之更新。用了上面 `extra_hosts` 的，主机名也要一起改。
- **已经装好、控制面也没变就不重装。** 入口脚本的判断（全部满足才算装好）：`~/.sfly/.workbench-installed`（第一行 `name=` 是这台 Agent 的名字，第二行 `install_sh_sha256=` 是装的时候那份 `install.sh` 的 sha256）、`~/.sfly/bin/sfly-agent`、`~/.sfly/agent.env`、`~/.local/bin/sfly` 都在。标记是安装脚本成功结束之后才写的，所以上次装到一半被打断（容器在下载或装 uv 的中途被停掉）时下次启动会重装，不会把半套当成装好；卷里留着的下载到一半的临时文件会先清掉。装好之后每次启动再用几秒的超时取一次控制面的 `install.sh`（它的内容只取决于控制面的版本和配置，不随请求变）：和标记里的 sha256 不一样（控制面升级了，或改了 `SFLY_PUBLIC_URL`、镜像）就重装（幂等，工作区和装好的节点包环境不动）；一样就直接启动；取不到（控制面连不上）也直接启动，不挡着已经装好的 Agent。**重装失败也不挡着**（升级时镜像暂时不通、离线缓存缺新版 `sfly` 命令行的依赖、切到要认证的镜像还没挂 `.netrc`）：这条分支不先删标记，失败时打印原因，`sfly-agent` 和 `agent.env` 还在就照常启动已有的 Agent，标记不动、`sfly` 命令行还是旧版本，下次启动再试；看启动日志里的「重新安装没有成功」，解决之后重启容器。要强制重装：`docker compose --profile assistant exec sfly-workbench rm /home/workbench/.sfly/.workbench-installed` 再重启容器；要从头来，删掉 `sfly-workbench-home` 卷。
- **删掉容器再建，工作区和环境都在**：家目录（里面有 `~/.sfly` 的 Agent、共享 venv、任务目录，`~/.local`、`~/.cache` 里的 uv 和 sfly 命令行）和 `/work` 都是命名卷；`docker compose --profile assistant rm -sf sfly-workbench` 之后再 `up -d`，Agent 不重装、已经装好的节点包环境还在。卷首次挂载时沿用镜像里的属主（uid 1000）；改成挂宿主机目录时要先 `chown -R 1000:1000` 它，写不了时入口脚本写明是哪个目录、怎么改，容器不会带着半个环境起来。
- **换工作台凭据**：只是轮换（没有怀疑泄露）：签发新的、改 `.env`、`docker compose --profile assistant up -d` 重建工作台；每次启动都把环境里的凭据交给 Agent（环境变量优先于 `agent.env`），不用重装。**凭据可能已经在工作台上泄露时（最常见的是模型把它读走了），只换凭据不够**：家目录卷里的 Agent 二进制、`~/.local/bin`、`agent.env` 都是模型写得了的，入口脚本下次启动会执行卷里的 Agent 二进制、把新凭据交给它，模型换掉的程序就拿到了新凭据。要这样做：① 吊销旧凭据（`sfly agent credentials revoke <名称> <凭据 id>`）；② `docker compose --profile assistant rm -sf sfly-workbench`，再删掉家目录卷 `sfly-workbench-home`（`docker volume rm <compose 项目名>_sfly-workbench-home`）；**`/work` 里的内容当作不可信**（脚本、`.git` 里的钩子和配置都可能被改过），要留的先审过再拷出来；③ 签发新凭据、改 `.env`、`up -d`：第一次启动重新从控制面装。
- **控制面升级之后**：`SFLY_VERSION` 改成新版本，`docker compose --profile assistant up -d`（三个服务的镜像标签都变了，都会重建）；工作台起来时发现控制面的 `install.sh` 变了，重装：Agent 二进制、`agent.env` 和 `sfly` 命令行换成新版本。**只升级了控制面、工作台容器没有重建时**（例如镜像标签用的是 `latest`），要自己重启它：`docker compose --profile assistant restart sfly-workbench`。不要省这一步：`sfly` 命令行和控制面版本不一致时会提示「重新运行 install.sh --dev」，工作台上的模型照做、又不带 `--name`，会向控制面注册一台新的开发 Agent、改掉 `agent.env`。
- **凭据**：`SFLY_WORKBENCH_TOKEN` 只传给工作台这一个服务（不进控制面和助手容器的环境，不写进镜像、不进日志）；入口脚本经环境变量 `SFLY_TOKEN`（不是命令行参数，`ps` 看不到）把它交给安装脚本和 Agent，并把自己的变量从环境里去掉；Agent 起的命令的环境里没有它。**但同一枚凭据还在这几处，工作台上的模型（同一个系统用户）都读得到**：`~/.sfly/agent.env`；Agent 进程的环境（`/proc/<Agent 的 pid>/environ`）；容器的 1 号进程（`docker-init`）的环境（`/proc/1/environ`：容器创建时的环境，里面一直有 `SFLY_WORKBENCH_TOKEN`，入口脚本去不掉）。这是 ADR 0029 的已知边界：凭据只对这一个名字有效，不能用来冒充别的 Agent；泄露了怎么办见上面「换工作台凭据」。入口脚本自己用的命令（`cat`、`curl`、`sh`……）只在系统目录里找，不会执行家目录里模型放的同名程序；**但这只管入口脚本自己，卷里的程序碰得到凭据**：`install.sh` 重装时在系统目录里找不到 `uv` 会用 `~/.local/bin/uv`（模型改标记就能逼出一次重装），它和卷里的 Agent 二进制一样在 exec Agent 之前执行、环境里有 `SFLY_TOKEN`。这是同一个已知边界：家目录卷里模型写得了的程序会拿到凭据，所以凭据可能泄露时要删卷（上面「换工作台凭据」）。
- **出网名单**（#498）：工作台出网只放行名单，其余出站连接被拒（连接立即失败）。规则由 `sfly-workbench-firewall` 在工作台的网络命名空间里用 iptables 写（`deploy/workbench/firewall.py`，开头写全了规则）；工作台自己没有 `NET_ADMIN`，模型的命令改不了它。
  - **默认放行**：控制面（`http://sfly:8080`、`SFLY_PUBLIC_URL`、网关 `SFLY_PUBLIC_GRPC_URL`，不设时公开地址的主机加 50051）和包镜像（`SFLY_PYPI_MIRROR`、`SFLY_GITHUB_RELEASE_MIRROR`、`SFLY_PYTHON_INSTALL_MIRROR` 的主机和端口；**前两个没设时**放行 uv 的官方来源：`pypi.org`、`files.pythonhosted.org`、`astral.sh`、`releases.astral.sh`、`github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com` 的 443）。镜像只认 `http`、`https`、`file://` 地址和绝对路径；后两种不出网，不用放行。
  - **独立的 Python 下载镜像**：写在 `.env` 的 `SFLY_PYTHON_INSTALL_MIRROR`，工作台的安装脚本和出网名单用这同一个地址。**旧卷升级**：以前在工作台家目录卷的 `agent.env` 里写过它的，要把同一个地址写进 `.env`：出网名单不认卷里的文件（工作台上的模型写得了它），不写的话装 Python 时连接被拒。
  - **另外放行**：`.env` 的 `SFLY_WORKBENCH_EGRESS`，写「主机:端口」（TCP），空格分隔；主机写域名或四段十进制的 IPv4 地址（`0xc0000201` 这类十六进制、八进制写法不认），不能写 IPv6 地址；改了之后 `docker compose --profile assistant up -d`（出网名单的容器重建，工作台跟着重启）。名单或镜像地址写错时 `sfly-workbench-firewall` 启动失败，日志只写变量名、第几条和原因（不回显原值：可能误填了凭据），工作台不会在没有名单的情况下起来。
  - **上游 DNS**（#1005）：Docker 的内置 DNS 把外部名字转发给上游。宿主的上游是回环地址（systemd-resolved 的 `127.0.0.53`）时从宿主那边转发，名单管不到；不是回环时（宿主的 `resolv.conf` 写的是真实的 DNS，或 `daemon.json`、compose 配了 `dns`）从工作台的网络命名空间直接发给上游，出网名单就放行这几个上游的 53 端口（UDP、TCP），地址从 Docker 写进容器 `/etc/resolv.conf` 的 `# ExtServers` 那一行读、每轮重读。这是唯一不来自成功解析的放行：工作台也能直连这几个上游的 53（经内置 DNS 本来就能让它们查任意名字）。认不出那一行时不放行，日志写明；之后有名字解析不了时日志醒目地提示，把宿主的上游 DNS 的 IP 写进 `.env` 的 `SFLY_WORKBENCH_DNS`（空格分隔，最多 3 个；`resolvectl dns` 看得到），再 `docker compose --profile assistant up -d`。写错时出网名单的容器起不来，日志只写第几条和原因。
  - **工作台上的节点够不着被测系统**：探测类的节点派到被测机那边的 Agent 上跑（会话构建，#456）；确实要从工作台连的地址才加进名单。
  - **工作台上的节点也调不到别的 Agent 的 [Agent 能力](sdk-reference.md)**（`ctx.agent()`，例如读被测机上的日志文件）：默认名单不放行任何 Agent 的能力端口，这样的节点放在工作台的 Agent 上时运行失败，报 `AgentUnreachable`（连不上那台 Agent 的能力端口）。要么把节点放到那台 Agent 上，要么把那台 Agent 能力端口的「主机:端口」（默认 50052）加进 `SFLY_WORKBENCH_EGRESS`。只加本项目的 Agent：别的项目的 Agent 的能力端口只认它自己项目的票据，加进来也调用不了，还会被下面的探测告警。
  - **怎么生效**：只管出站，能力端口的入站照旧（控制面和助手服务连 `sfly-workbench`）。名单里每个放行的地址都有到期时间，只有成功的 DNS 解析能加入或续期（上游 DNS 除外，见上）。主机名每 60 秒解析一次（有名字一时解析不了时 5 秒后就再解析一次：DNS 恢复之后几秒内放行，不用等满一分钟），整套规则原子替换：控制面和 `SFLY_WORKBENCH_EGRESS` 里的，这次结果里没有的地址马上撤销，有的续 3 分钟，名字不存在了全部撤销；包镜像只续这次见到的，一小时（CDN 每次给的地址不一样），名字不存在了也全部撤销。期限从每次解析成功返回的时刻算，解析失败什么都不续。名单只放行 TCP；IPv6 除了上游 DNS 不允许主动新建非回环连接。
  - **先有规则、再有工作台**：出网名单的容器先写只放行回环的 IPv4、IPv6 规则，再写完整的名单，然后才在本网络命名空间的 `127.0.0.1:47123` 上应答；工作台的入口脚本等到它应答才下载、安装、启动 Agent（`SFLY_WORKBENCH_REQUIRE_FIREWALL=1`）。compose 起、宿主机重启时 Docker 直接恢复容器（不经过 compose 的健康等待）、手工 `docker start` 都一样。只重启了 `sfly-workbench-firewall`（它自己崩了、`docker restart`）时，工作台还留在旧的网络命名空间里，只剩回环、连不出去，助手页显示工作台不在线：`docker compose --profile assistant up -d` 或重启工作台容器即可。
  - **探测项目外 Agent 的能力端口**：控制面每 10 分钟（工作台换了连接时下一轮）请部署者为这台工作台配置的探测服务，在出网名单容器的网络命名空间里、同一套规则下只试连接别的项目里在线 Agent 的能力端口（不调用，按 1000 个一批）。连得通的在助手页和会话页上告警，写明是哪台、什么地址：说明名单没有挡住它（多半是 `SFLY_WORKBENCH_EGRESS` 写得太宽）。没测成的只写个数（不列别的项目的 Agent）；一轮整个没测成时写明时间和原因，上次测成的结果留着；工作台换了连接之后旧结果作废。两个页面开着时每 10 秒刷新一次。结果只在控制面的内存里，重启后下一轮重探；没有开助手时不探。
    - **探测服务在哪**：控制面的 `SFLY_FIREWALL_PROBES`，写「项目/工作台的 Agent 名=主机:端口」（默认项目里的可以不写项目），compose 里已经写好（`<SFLY_WORKBENCH_PROJECT>/<SFLY_WORKBENCH_NAME>=sfly-workbench:47124`，`SFLY_WORKBENCH_PROJECT` 不写时是 `default`；叠了第二台工作台的文件时再加上第二台的一项，见下面「第二个项目的工作台」）；自己写的时候，别的项目的工作台写上项目，例如 `beta/workbench=10.0.0.6:47124`。它说的是「出网名单容器在哪」，不是「哪台 Agent 是工作台」（那个由项目管理员登记，存在库里）。控制面只把项目外 Agent 的地址发到这里，不发到 Agent 自报的地址，也不跟随重定向（遇到重定向算没测成）；没有项目外的 Agent 时也请求一次，连不上就是没测成。
    - **测量方**：出网名单容器里的进程（`firewall.py`），工作台上的模型改不了、停不了它，也抢不了它的端口（工作台不是 root，端口在规则写好、应答就绪之前就被占住）。它只接受控制面的连接（来源要是 `http://sfly:8080` 的主机此刻在名单里的地址），别的连接不读就关。别的项目的 Agent 自报的地址先按名单的规则判断，写法不对的、IPv6 的、回环段的数字地址记作没测成，不去连。
    - **边界**：量的是部署者指定的那个出网名单容器的网络命名空间，不证明登记的那台 Agent 就在里面（工作台的凭据被拿到别处用的情况不在这里防）；没有出网名单容器、或者没有给这台工作台配置探测地址的部署，显示没测成，不显示干净；结果只是告警，不参与授权和就绪判定。别的项目的 Agent 自报的主机名解析到回环地址时（比如 `localhost`），会连到工作台自己，报出一条假的告警。
  - **已知边界**：按 IP 放行，名单里的主机和别的服务共用一个 IP（CDN、同一台机器）时，那些服务也一并放行；DNS 查询本身不限（经 Docker 内置的 DNS 出去，可能被当成隐蔽通道）；被测机之间不隔离，被测机上的节点代码仍然够得着别的 Agent 的能力端口。**撤销不是即时的**：成功解析到新地址时，旧地址最迟一轮（60 秒）后撤销；解析一直失败时，最迟 3 分钟（包镜像一小时）后撤销。**已经建立的连接不会被切断**：规则放行已建立连接的回包，名单项撤销之后，旧连接照样能用到它自己结束。**名单里不能写 IPv6 地址**（工作台只放行 IPv4）。
- **工作台容器的资源**（#763）：`sfly-workbench` 的内存上限 **4 GiB**（`mem_limit: 4g`，`memswap_limit` 同样是 4g：不能靠 swap 撑过上限），进程数上限 **4096**（`pids_limit: 4096`，线程也算），`no-new-privileges`（setuid 程序提不了权），去掉全部能力（`cap_drop: [ALL]`）。这几项防的是模型的命令占满宿主机的内存和进程数，拖垮同一台机器上的控制面和数据库。
  - **量过的峰值**（CI 的 cgroup `memory.peak`、`pids.peak`，2026-11-28）：装 Agent、uv、`sfly` 命令行再做完一次会话约 150 MiB、19 个进程；骨架验收里写节点、`uv run pytest`、联调约 85 MiB、18 个（中途重启过容器，从重启算起）。上限留得宽：节点包的依赖大（要编译的扩展、数据处理库）时安装和运行会大得多，uv 按 CPU 核数开线程。
  - **超了会怎样**：内存超了，内核杀掉容器里占内存最多的进程（多半是正在跑的命令，会话里看到它失败；被杀的是 Agent 时容器按 restart 策略重启，`docker inspect` 里 `OOMKilled` 为 `true`）；进程数满了，新进程起不来（`fork` 失败）。两种情况下控制面照常应答、工作台上的 Agent 还在：compose 冒烟用小的上限（256 MiB、64 个进程）和有上界的负载核对这一点。
  - **要调**：写在 `docker-compose.override.yml` 里，再 `docker compose --profile assistant up -d`：

    ```yaml
    services:
      sfly-workbench:
        mem_limit: 8g
        memswap_limit: 8g
        pids_limit: 8192
    ```
- **隔离做到哪一层**（ADR 0029）：数据和接口层：每个请求都经契约路由的检查，Agent 只属于一个项目，派发前检查。**机器层面按项目隔离**（#504）：Agent 的能力端口只接受控制面签的、给它的、它所在项目的票据，别的项目的节点代码、被测机上的程序、工作台上模型的命令都调用不了别的项目的 Agent（读文件、写文件、执行命令）。出网名单和它的探测保留，是另一层防护和诊断。仍不隔离的：同一个项目里的会话之间；被测机之间的网络；票据在任务结束后到过期之前仍然有效（控制面吊销不了单张票据），能拿到它的只有同一台 Agent 上同一个系统用户的进程，而那台 Agent 上跑的本来就都是这个项目的任务。

## 会话的工作区在哪、怎么清

每个会话一个工作区（ADR 0035）：新建的会话在工作台的 `/work/sessions/<会话 ID>/`，平台每一轮结束时提交的就是这个目录，同一个项目的两个会话互相不再带着对方留下的文件。这不是安全边界：助手能在工作台上执行任意命令，用绝对路径照样读得到别的会话的目录，这里保证的是它的工作目录、skill、提交都只在自己的目录里。

- **升级前建的会话**继续用共用的 `/work`（行为不变，仍和别的旧会话共用）；要隔离就新开会话。
- **结束的会话的目录留着，平台不自动删**：里面可能还有你要看的文件。每个会话里 `uv sync` 都各建一个 `.venv`，所以工作台的磁盘随会话数增长：确认不再需要的会话，人工删 `/work/sessions/<会话 ID>`（在工作台容器里 `rm -rf`，或 `docker compose --profile assistant exec sfly-workbench rm -rf /work/sessions/<会话 ID>`）；会话 ID 在会话页的地址里。
- 工作台容器的磁盘上限（见上面「工作台容器的资源」）按「同时留着多少个会话目录、每个多大」来定。

## 第二个项目的工作台

会话用的是**会话所在项目登记的那台工作台**：工作区（`/work`）、家目录和出网名单都是一台一份。所以第二个项目要用助手，要再起一台工作台、登记给它；两个项目的会话各排各的队，同时做、互不等，互相看不到对方工作台上的文件。助手服务（`sfly-assistant`）和模型两个项目共用：同时最多几个 pi 进程见下面「助手容器的内存」。会话令牌只限会话所在的项目（读不到、改不了别的项目的场景、运行、会话和会话事件，一律 404），会话里的命令带着 `SFLY_PROJECT`（会话所在的项目），`sfly` 命令行的项目内接口都发到它。

第二台工作台写在 `deploy/docker-compose.workbench-b.yml` 里（叠在 `docker-compose.yml` 上，两个服务 `sfly-workbench-b-firewall`、`sfly-workbench-b`，卷 `sfly-workbench-b-home`、`sfly-workbench-b-work`，和第一台一一对应，只换了名字、网络别名和变量）。按顺序做：

1. 第一台照上面「开助手」做好（控制面、助手、默认项目的工作台都在）。
2. **建第二个项目**（平台管理员）：`sfly api POST /projects --body '{"id": "beta", "display_name": "乙项目"}'`（`admin` 可以指定第一位项目管理员，见 API 文档）。
3. **在那个项目里给第二台签发 Agent 凭据**：`sfly api POST /projects/beta/agents/workbench/credentials`（Agent 的名字按项目区分，两台都叫 `workbench` 不冲突）。
4. 在 `.env` 里设置（`deploy/.env.example` 里有说明）：

   ```ini
   SFLY_WORKBENCH_B_PROJECT=beta          # 第二台登记在哪个项目（必填）
   SFLY_WORKBENCH_B_NAME=workbench        # 第二台那台 Agent 的名字（不写就是 workbench）
   SFLY_WORKBENCH_B_TOKEN=<上一步的 token>
   SFLY_WORKBENCH_B_EGRESS=               # 第二台的出网名单另外放行的地址，写法同 SFLY_WORKBENCH_EGRESS，两台各管各的
   ```

   第一台登记的不是默认项目时，还要设 `SFLY_WORKBENCH_PROJECT=<它的项目>`：控制面按「项目/Agent 名」找出网名单容器上的探测服务（`SFLY_FIREWALL_PROBES`，两个文件里都已经按这几个变量写好）。
5. 起来：以后所有 `docker compose` 命令都带上这些文件。**用了 `-f`（或 `COMPOSE_FILE`）之后，compose 不再自动读 `docker-compose.override.yml`**，所以已经有 override 的（反向代理的网络别名、`extra_hosts`、`.netrc`、资源上限……）要把它写在最后，顺序是：`docker-compose.yml`、`docker-compose.workbench-b.yml`、`docker-compose.override.yml`（后面的盖前面的，override 里也可以改第二台）：

   ```text
   # 没有 docker-compose.override.yml 时
   docker compose -f docker-compose.yml -f docker-compose.workbench-b.yml --profile assistant up -d
   # 有 docker-compose.override.yml 时
   docker compose -f docker-compose.yml -f docker-compose.workbench-b.yml -f docker-compose.override.yml --profile assistant up -d
   ```

   或者在 `.env` 里写一次，之后的 `docker compose` 命令不用再带 `-f`：`COMPOSE_FILE=docker-compose.yml:docker-compose.workbench-b.yml`，有 override 的写 `COMPOSE_FILE=docker-compose.yml:docker-compose.workbench-b.yml:docker-compose.override.yml`。

   控制面因为探测的配置变了会重建一次（几秒），第二台第一次启动要装 Agent（一两分钟）。
6. **等第二台的 Agent 上线**：`sfly api GET /projects/beta/agents` 里 `workbench` 的 `status` 是 `online`（或控制台那个项目的 Agent 页显示在线）。还没上线时看 `docker compose … logs sfly-workbench-b`（同样带上第 5 步的文件）：缺凭据、出网名单没写好都写在这里。
7. **登记第二台**（上线之后；那个项目的项目管理员，或平台管理员）：`sfly api PUT /projects/beta/workbench --body '{"agent": "workbench"}'`。之后那个项目的「助手」页顶上是可以用。

给第二台加 `extra_hosts`、`.netrc`、更大的资源上限，写法和第一台一样，服务名换成 `sfly-workbench-b-firewall`、`sfly-workbench-b`。第一台的设置（资源上限、安全选项）以后改了，`docker-compose.workbench-b.yml` 照着改。平台的自动测试每次都按这种方式起两台工作台、两个项目各开一个会话同时做一轮，检查上面说的这些。

## 离线部署

先加载三个镜像附件（`gunzip -c sfly-server-X.Y.Z-linux-amd64.tar.gz | docker load`，助手和工作台同样）。工作台装 Agent、uv、Python 包走控制面下发的镜像（`SFLY_PYPI_MIRROR`、`SFLY_GITHUB_RELEASE_MIRROR`，见「安装 Agent」的[「镜像」](install-agent.md#镜像)；内网用共享目录做镜像时写 `file://` 地址，见「部署控制面」的[「镜像地址的写法」](deploy.md#镜像地址的写法)），Agent 本身来自控制面镜像，所以工作台容器不需要出网，只要连得到控制面和镜像（出网名单默认就只放行这些）；助手容器里的 pi 用 `--offline` 启动、只启用读、写、编辑、命令四个工具，不会去下载 `rg`、`fd`。只有助手容器要连得到模型端点（见下面「助手的模型」）。

## 镜像要认证时怎么配工作台

私有索引、内网镜像站要用户名密码时：控制面不再把带凭据的镜像地址写进不用登录就能读的 `/install.sh`（#755），工作台上的安装脚本靠 `~/.netrc` 认证。工作台的家目录是卷，第一次启动时里面没有 `.netrc`：装 uv 和 `sfly` 命令行会 401、安装失败、容器反复重启。所以在 `docker-compose.override.yml` 里把一个 uid 1000 读得到的 netrc 只读挂进去：

```yaml
services:
  sfly-workbench:
    volumes:
      - type: bind
        source: ./workbench.netrc   # 宿主机上的文件：属主 uid 1000、权限 600（chown 1000:1000 workbench.netrc && chmod 600 workbench.netrc）
        target: /home/workbench/.netrc
        read_only: true
```

文件里每个镜像主机一段：`machine <镜像主机>`、`login <用户名>`、`password <密码>`（PyPI 镜像和 GitHub Release 镜像不在同一台主机时各写一段）。**这个文件工作台上的模型读得到**；控制面的镜像地址带用户名密码时，Agent 握手拿到的是带凭据的原值，装节点包依赖时 `uv` 的 `--default-index` 参数里就是它，`ps` 看得到（Agent 写进日志的地址里是 `***`，但进程参数里是原值）。两种配法凭据都在模型够得着的地方：**给工作台单独一个只读、最小权限的镜像账号，不要用别处也在用的账号**。

## 助手容器的内存

助手服务同时最多 8 个 pi 进程，一个会话空闲 15 分钟没有收到命令就回收它的 pi 进程，下一条命令用同一条启动命令从会话文件恢复，所以常驻的进程不会只增不减；到了 8 个、又来了新的会话时，先回收最久没动的空闲进程，8 个都在做时新的一轮得到 503（`process_limit`，控制面把这一轮以 `failed` 结束，写「助手服务同时在做的会话太多」）。被回收的进程退出之前新的进程就可以起（不同会话互不等；同一个会话自己的旧进程要等它退出才起新的），所以同时活着的 pi 可以比上限多出正在退出的那些：健康的空闲进程关 stdin 后约 0.1 秒就退出，卡住的最多 20 秒（10 秒后 SIGTERM、再 10 秒后 SIGKILL），**最坏是上限的两倍**（上限 8 时最多 16 个，其中 8 个在退出、不在做事，比完整会话的峰值轻；实测上限设成 2 时同时有 4 个）。余量按「8 个在做加几个刚被回收的」留，卡住的进程是不该发生的事，发生时看助手服务的日志里「没有退出」。内存按**完整会话的峰值**留：8 个进程 × 约 194 MiB（一个 pi 进程跑完整的一个会话，峰值 191–194 MiB，量的是 `VmHWM`）= 1552 MiB ≈ 1.52 GiB，加上断线续传的缓冲最多 64 MiB（按序列化后的字节算，和进程数无关）、助手服务自己和读写，容器上限 2 GiB（compose 的 `mem_limit: 2g`）留出约 0.4 GiB 的余量。**这是用假的模型端点量到的下限，不是真实模型的数**：真实模型的上下文更长，每个进程的峰值只会更高；用很短的一轮（探针）量到的每个进程只有约 141 MiB（空闲常驻）到 162 MiB（一轮峰值），也不要拿它定上限。内存紧、会话多时，容器可能被内核杀掉（Docker 按 `restart` 策略重启它，正在做的一轮中断）：这时在 `docker-compose.override.yml` 里调大 `sfly-assistant` 的 `mem_limit`，上线之前用真实模型和真实长度的会话量一次。

## 助手的模型

助手（ADR 0027）用的模型和它的密钥只放在**助手容器**里：模型的四个工具都在工作台上执行，够不着助手容器，所以密钥不需要经过工作台，工作台也不需要连得到模型端点。**离线部署时只有助手容器要连得到模型端点**（内网的模型网关，或离线的模型服务）；控制面、工作台、浏览器都不用。

- **模型文件**：给助手容器挂一份 pi 的 `models.json`（容器里的路径 `SFLY_ASSISTANT_MODELS`，默认 `/config/models.json`）。格式就是 pi 的，字段见 pi 文档的「Models Configuration」一页（[models-configuration.md](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models-configuration.md)，助手镜像里装的 pi 版本的同一页随包带在 `node_modules` 里）：内网的兼容端点常要按它验证过的差异开兼容开关（`compat`），所以不自己另定一套格式。下面的模板对应 `evals/assistant/models.example.json` 里内网档的那一项（`endpoint` 是 `baseUrl`，`model` 是 `id`），不含任何供应商的名字：

  ```json
  {
    "providers": {
      "gateway": {
        "name": "内网模型网关",
        "baseUrl": "https://llm-gateway.internal/v1",
        "api": "openai-completions",
        "apiKey": "$MODEL_API_KEY",
        "models": [
          {
            "id": "<模型 id>",
            "name": "<显示名>",
            "reasoning": false,
            "input": ["text"],
            "contextWindow": 131072,
            "maxTokens": 16384,
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
          }
        ]
      }
    }
  }
  ```

- **密钥用环境变量引用，不写进文件**：`apiKey`、`headers` 的值里写 `"$变量名"` 或 `"${变量名}"`（可以夹在文字里，`"Bearer $MODEL_API_KEY"`），值由助手容器的环境变量给出（`docker run -e MODEL_API_KEY`、compose 的 `environment`，不要把值写在命令行或镜像里）；助手服务只把模型文件引用到的变量交给 pi，别的环境（含共享密钥 `SFLY_ASSISTANT_SECRET`）都不给。不支持 `"!命令"` 的写法。密钥的值不会出现在会话事件、日志、`/health` 和接口的响应里；模型文件改了之后，下一次启动 pi 起按新的内容认。助手服务在个别情形下会让当前内容只保留结构。
- **`SFLY_ASSISTANT_MODEL`**：用文件里的哪个模型，写成 `<提供方>/<模型 id>`，和文件里 `providers` 下的名字、`models` 里的 `id` 对上，例如 `gateway/<模型 id>`；末尾可以带思考强度（`:high`）。页面上没有选择，一个部署一个模型。
- **配得对不对在页面上看得到**：助手服务**不会因为模型没配好而拒绝启动**，而是照常起来，`GET /health` 的 `model.configured` 为 false，`reason` 写明缺的是哪一项（模型文件不在或读不了、不是合法的 JSON、有不支持的写法、`SFLY_ASSISTANT_MODEL` 没设或不在文件里、选中的提供方引用的环境变量没有值）：只写变量名和文件路径，不写任何值（变量名只在像常见的环境变量名——大写字母、数字、下划线——时才写；名字不像的，多半是把密钥本身写在了 `$` 后面，这时只写它在文件里的位置并提示）。引用 `SFLY_ASSISTANT_` 开头的变量（助手服务自己的配置）也算没配好：启动 pi 时不会交给它，换个名字。页面「助手」顶上的就绪状态写「没有配置模型：<缺什么>」，「开始」不可用；改好文件之后不用重启（环境变量要重启容器）。共享密钥太短（少于 32 个字符）仍然拒绝启动。
- **试连**：助手服务启动时和之后每 5 分钟（上一次连不上时每 30 秒，连上了再回到 5 分钟）对模型端点（`baseUrl` 的主机和端口）建一次连接，https 含 TLS 握手，**只建连接，不发请求、不调模型、不花钱**；`/health` 报连得上还是连不上、上次检查的时间和端点的主机端口（不带路径和参数）。连不上时就绪状态写「连不上模型端点 主机:端口：<原因>（上次检查：N 分钟前）」，新的一轮开始之前被拒绝（503 `model_unavailable`）。证书照默认规则验（pi 调模型时也一样）：验不过时试连失败，原因写「证书验不过」。
- **模型出故障时**：一轮里模型报错，pi 自己重试（时间线写「模型暂时不可用（429 被限流），正在第 2/3 次重试，4 秒后」），重试用尽或不该重试的错误（密钥被拒绝、额度不足）这一轮以「模型不可用」结束，原因写类别和状态码（上游的错误原文不进事件，只进助手服务的日志，打过码），已经做的步骤和工作区的改动还在。
- **断线续传的缓冲**：控制面和助手服务断线时，助手服务在内存里留着断线期间的持久事件，好在重连后补给控制面（#545）：最多 1 万条、合计不超过 64 MiB（按序列化后的字节算），超过就从最早的丢，丢到补不全时重连的 `hello.gap` 为真、控制面在做的会话记一条「事件缺失」的提示。容器的内存怎么留（和 pi 进程的数目、回收）见上面「助手容器的内存」。
