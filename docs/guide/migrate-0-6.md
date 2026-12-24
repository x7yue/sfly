# 从 v0.5.0 升级到 0.6.0 测试版

这一页写给已经在运行 v0.5.0 的部署维护者、运维、自建页面开发者和节点包作者：把控制面、sfly Agent、命令行、API 客户端和节点包升到 **0.6.0 测试版**（当前版本 `{{SFLY_VERSION}}`，通过 `.github/workflows/release-beta.yml` 在构建期注入 `0.6.0+beta.N` 发布，镜像标签 `0.6.0-beta.N`）要按什么顺序做、怎么用最短中断完成 Agent 批量切换、API 客户端与 HTTP 接口怎么改、节点包与 `sfly-std` 怎么升级。第一次安装见 [部署控制面](deploy.md) 和 [安装 Agent](install-agent.md)。

> **测试版不要用于生产环境。** 0.6.0 测试版包含 `dev` 分支上的全部改动，正式版以之后从 `main` 发布的 `v0.6.0` 为准；生产环境请等正式版 `v0.6.0` 发布后再升级。

## 先看结论

- **升级顺序（推荐零 SSH 方案）**：`备份（数据库 + 数据目录） → 切控制面前 1–2 分钟在 v0.5.0 跑场景让在线 Agent 本机预生成凭据并原子写入 agent.env（不重启，仅收集名称/前缀/SHA-256） → 停旧控制面 → 起新控制面（自动迁移） → 建第一个平台管理员 → 一条命令批量导入凭据哈希（sfly agent credentials import --project default --from-file hashes.txt） → 在跑 v0.5.0 Agent 自动退出、systemd 拉起读新凭据并静默热更新到 0.6.0 → 离线/无 systemd/<0.5.0 机器走 SSH 兜底 → 验收并通知页面与节点作者升级`。
- **明文不出机、无需逐台 SSH**：v0.5.0 虽没有按台签发凭据的命令，但 0.6.0 提供了官方凭据哈希导入接口与 `sfly agent credentials import` CLI（绝不接收明文）。在线且由 systemd 托管的 v0.5.0 Agent 可直接借 v0.5.0 自身 `shell` 节点在本机生成凭据并写入 `agent.env`，全程明文不经网络、不进日志、不落库；不满足自动切流条件的机器再用方案 B 经 SSH 兜底。
- **无法只回退程序，只能成套还原备份**：数据库迁移只向前，且启动迁移会把运行预设和场景版本里的 secret 值、飞书 Webhook 明文搬到加密存放并改写原字段。升级前必须同时备份 PostgreSQL 与数据目录（含 `secrets.key`），回退时成套还原。
- **所有调用都要凭据**（#494）：不带凭据或只带共享令牌的 HTTP 请求一律 401；控制面设了非空 `SFLY_AGENT_TOKEN` 直接拒绝启动（#848）。
- **Agent 自动更新边界**：`>=0.5.0` 的 Agent 拿到新 `sfly_agt_` 凭据后即可连上新控制面，认证通过后保持连接、不接新任务、后台下载新版二进制，等手上任务确认完平滑替换并 `execve` 重启；`<0.5.0` 的 Agent 会被版本过低拒绝，必须重跑 `install.sh` 手动升级（#963、#436）。

---

## 一、数据库与控制面升级

### 1.1 数据库自动迁移（`0027`–`0063` 完整对照）

新版控制面启动第一步在 `apps/server/src/control-plane.ts` 自动调用 `database.migrate()`（默认目录 `drizzle/`，可用 `SFLY_MIGRATIONS_DIR` 覆盖），没有单独迁移命令，也没有「只迁移不启动」开关。全部待执行迁移在**单个事务**内顺序执行：任意语句失败则整批回滚，进程以退出码 1 退出，日志首行写 `sfly: 控制面没有启动：…`。drizzle 只比较 `_journal.json` 的 `when` 与库里 `drizzle.__drizzle_migrations` 最大的 `created_at`，不看文件名和编号。

v0.5.0 的迁移是 `0000`–`0026` 加 `0028_log_issues`、`0029_action_details`（无 0027）。`dev` 重排为连续的 `0000`–`0063`（#1253、#1448、#1424）：原 `0028`/`0029` 改名为 `0027_log_issues`/`0028_action_details`，内容和 `when`（`1794762074626`、`1794780213100`）不变。从 v0.5.0 升级时，`0000`–`0028` 全部跳过，**实际执行 `0029`–`0063`**（共 35 条）。

| 迁移 | 改了什么 | 对已有数据的影响 | 来源 |
|---|---|---|---|
| `0027_log_issues` | `tasks` 加可空列 `log_issues jsonb`（v0.5.0 已作为 0028 执行） | 已有行 NULL；跳过 | — |
| `0028_action_details` | 建 `task_action_names`、`task_actions`；`task_action_summaries.summary` 转 json；`tasks` 加动作列（v0.5.0 已作为 0029 执行） | 已有表已完成；跳过 | — |
| `0029_remove_task_wake_at` | 删索引 `tasks_waiting` 与 `tasks.wake_at` | **`wake_at` 永久丢失**；等待中的定时/Sleep 任务无法按时间唤醒 | #509 |
| `0030_error_location` | `tasks` 加可空列 `error_location text` | 已有行 NULL；只改目录 | — |
| `0031_users_and_projects` | 建 `users`、`projects`、`project_members`、`logins`、`api_tokens`、`agent_credentials`；插入 `default` 和 `public` 项目；5 张根资源表加 `project_id NOT NULL DEFAULT 'default'` 后 `DROP DEFAULT`；已有 `sfly-std` 归入 `public`；加审计列、外键、CHECK；`runs` 重建索引 | **已有场景、运行、Agent、节点包、飞书机器人全部归到 `default` 项目**；`runs` 全表校验外键并重建索引，大表持锁耗时明显 | #512 |
| `0032_platform_admin_actions` | 建 `platform_admin_actions` 表和索引 | 空表 | — |
| `0033_run_notify_always_to_failed_or_cancelled` | `run_notify_trigger='always'` 改为 `failed_or_cancelled`；加 CHECK | **改写已有场景设置**：原「总是」通知改为仅失败和取消 | #533 |
| `0034_api_tokens_issued_by` | `api_tokens` 加 `issued_by_user_id` 和外键 | 空表 | — |
| `0035_task_credential_agent_credential` | `api_tokens` 加 `agent_credential_id`（级联删除）和 CHECK | 不回填；任务凭据随租约失效 | #638 |
| `0036_run_vaults` | 建 `run_vaults`、`vault_key` 表 | 空表；`vault_key` 启动时核对 `secrets.key` 写入 | #842 |
| `0037_std_package_into_public` | `sfly-std` 的 `node_packages` 行 `project_id` 改为 `public` | 标准包统一归入公共项目 | #856 |
| `0038_package_version_conflicts` | 建 `package_version_conflicts` 表 | 空表 | #869 |
| `0039_masked_on_write` | `runs` 加 `masked_on_write`、`secrets_oversize`（默认 false） | 已有运行标为待迁移，由后台任务分批打码 | #854 |
| `0040_attempt_released` | `runs` 加 `vault_deleted_at`、`late_reports_dropped`；`tasks` 加 `abandoned_at`、`released_at` 与部分索引 | 回填一批 `tasks.released_at`（随后 `0051` 撤回） | #862 |
| `0041_preset_secret_marks` | `run_presets` 加 `secret_params text[]` 并扫描场景版本回填 | 改写存量运行预设；版本多时子查询解析 JSON 有耗时 | #894 |
| `0042_peer_ticket_keys` | 建 `peer_ticket_keys` 表 | 空表；首次启动自动生成签名钥匙 | #903 |
| `0043_project_secrets` | 建 `project_secrets` 表（加密存放项目密钥） | 空表 | #902 |
| `0044_run_secret_refs` | `runs` 加 `secret_refs jsonb`（默认 `{}`） | 只改目录 | #908 |
| `0045_preset_secret_refs` | `run_presets` 加可空 `secret_refs jsonb`（新行默认 `{}`） | **存量行 NULL 表示未搬迁**，启动时由 `movePresetSecrets` 迁成项目密钥引用 | #910 |
| `0046_packages_per_project` | `node_packages` 主键改为 `(project_id, name, version)` | 重建主键索引；归档文件由启动迁移搬至按项目目录 | #920 |
| `0047_task_project` | `tasks` 加 `project_id`、按 `runs` 回填、`SET NOT NULL`；加组合外键并重建 2 个索引 | **最耗时迁移之一**：全表回填与校验 `tasks`，全程持锁 | #924 |
| `0048_feishu_bots_per_project` | `feishu_bots` 主键改为 `(project_id, name)`；`feishu_messages` 回填 `project_id` 并重建索引 | `feishu_messages` 大表回填较慢 | #922 |
| `0049_agents_per_project` | `agents` 主键由 `(name)` 改为 `(project_id, name)` | 旧记录均在 `default` 项目，名字不变；重建主键 | #928 |
| `0050_feishu_webhook_sealed` | `feishu_bots.webhook_url` 可空，加 `webhook_sealed bytea` 和二选一 CHECK | 已有行不改写；明文加密由启动时 `sealWebhookUrls` 完成 | #925 |
| `0051_history_releases` | 未迁移运行上已有尝试的 `released_at` 清回 NULL | 交由重连、Ack 与后台任务重新处理 | #927 |
| `0052_subflow_names` | 缺少 `name` 的子流程入口节点回填 `name = 节点 id` | **改写存量场景版本文档**（幂等，只补一个字段） | #1000 |
| `0053_admin_action_done` | `platform_admin_actions` 加可空 `done jsonb` | 已有行 NULL；只改目录 | #1105 |
| `0054_run_quotas` | 建 `run_quotas` 表，为 running 运行算输入字节数初值 | 只写新表 | #1171 |
| `0055_run_outputs_bytes` | `run_quotas` 加 `outputs_bytes`，为 running 运行补算输出字节数 | 只写新表 | #1209 |
| `0056_package_published_order` | 建索引 `node_packages_published` | 阻塞 `node_packages` 写入（表很小） | #1210 |
| `0057_run_purge_started_at` | `runs` 加可空 `purge_started_at` | 已有行 NULL；只改目录 | — |
| `0058_task_run_id` | 建索引 `tasks_run_inputs`、`tasks_run` | 非并发建索引，持锁耗时与 `tasks` 行数成正比 | — |
| `0059_feishu_signature_sealed` | `feishu_bots` 加可空 `signature_sealed bytea` | 已有行 NULL（未开签名校验）；只改目录 | #1289 |
| `0060_talented_virginia_dare` | `agents` 加 `host_snapshot jsonb`、`host_measured_at` | 已有行 NULL；只改目录 | #1354 |
| `0061_task_metric_agent_seq` | `tasks` 加可空 `metric_agent_seq bigint` | 已有行 NULL；只改目录 | #1364 |
| `0062_run_preset_overridden_params` | `runs` 加可空 `preset_overridden_params jsonb` | 已有行 NULL（接口读出为空数组）；支持触发时临时覆盖运行预设参数 | #1448 |
| `0063_user_preferences` | `users` 加 `preferences jsonb`（默认 `{}`，`NOT NULL`） | 已有行默认 `{}`（接口读出 `{ theme: "zinc" }`）；只改目录 | #1424 |

> **为什么必须先停旧控制面再起新版**：`0031` 去掉了 `project_id` 默认值、`0029` 删了 `wake_at`、`0046`/`0049` 改了主键、`0033`/`0050` 加了 CHECK，v0.5.0 代码在迁移后的库上写不进去，且迁移事务里没有 `CONCURRENTLY`（`0031`、`0047`、`0048`、`0058` 持锁明显）。数据量大时建议先在数据库副本上预演一次以估算停机窗口。

### 1.2 启动时自动数据迁移与后台任务

控制面每次启动顺序执行以下 9 步（全部幂等、中断可续；**任一步失败均拒绝启动**，日志首行 `sfly: 控制面没有启动：…`）：

| 顺序 | 步骤 | 正常日志 | 失败处理 |
|---|---|---|---|
| 1 | drizzle SQL 迁移（`0029`–`0063`） | 无固定输出 | 事务已回滚；查脏数据或成套还原备份 |
| 2 | 读取/生成 `secrets.key` 并核对 `vault_key` 指纹 | 无 | 确认库与数据目录成套；权限过宽改 `chmod 600` |
| 3 | `moveArchivesToProjectLayout`：归档从 `packages/<名>/<版本>.sflypkg` 搬到 `packages/<项目>/<名>/<版本>.sflypkg`（先校验 sha256 再改名） | `sfly: 节点包归档搬到按项目分的路径（#502）：搬了 N 个` | 日志列出失败条目（缺失、sha256 不符、目标冲突），修好后重启 |
| 4 | `movePresetSecrets`：存量预设的 secret 值搬成项目密钥（命名 `场景名-预设名-参数`），改写 `secret_refs` | `sfly: 升级时处理了 N 个运行预设，把其中 M 个 secret 值搬成了项目密钥（#503）` | 单预设事务，修好后重启续跑 |
| 5 | `moveVersionSecrets`：场景版本 secret 参数非空 `default` 搬成项目密钥（命名 `场景名-参数`），改为 `secret_ref` | `sfly: 升级时改写了 N 个场景的 M 个版本，把 K 个 secret 默认值搬成了项目密钥（#503）` | 单场景事务，修好后重启续跑 |
| 6 | `sealWebhookUrls`：飞书机器人 `webhook_url` 用 `secrets.key` 加密写入 `webhook_sealed` 并置空明文 | `sfly: 升级时把 N 个飞书机器人的 Webhook 地址改成了加密存放（#503）` | 只处理尚存明文的行，修好后重启 |
| 7 | 只读扫描参数名为 `__proto__` 的场景版本 | 命中打告警 `sfly: 场景「…」第 N 版有叫 __proto__ 的参数…` | 仅告警不阻塞，后续改名保存新版本 |
| 8 | `PeerTickets.open`：无能力端口签名钥匙时自动生成并加密存库 | 无 | 检查 `secrets.key` 与数据库写入权限 |
| 9 | `removeSharedAgentTokens`：删掉 `agent_credentials` 里 `kind='shared'` 的旧记录 | `sfly: 删除了 N 条旧的共享令牌记录（SFLY_AGENT_TOKEN 不再支持）` | 检查数据库连接 |

此外，**历史运行的打码迁移**（`HistoryRuns`）在后台周期执行（默认每 60 秒一批、最多 50 个运行，失败不阻断启动），管理员可通过 `GET /admin/secret-migration` 查看进度。

**启动迁移失败排错速查**：
- **环境变量报错**（如 `SFLY_AGENT_TOKEN` 非空、地址缺协议、数字格式非法）：按首行 `sfly: 控制面没有启动：…` 修改 `.env` 后 `docker compose up -d`。
- **`secrets.key` 缺失、指纹不符或权限过宽**：核对数据库与数据目录来自同一套部署，权限改为 `chmod 600`；原钥匙丢失无法解密旧数据，只能启用新库与新数据目录。
- **归档搬迁失败**：日志逐条给出 `项目/包@版本：原因`（旧文件缺失、sha256 不符、新旧位置同时存在等），修好数据目录或库中 `file_path` 后重启；该步骤在 `0046` 之后运行且幂等。
- **预设、版本或 Webhook 搬迁失败**：多为 `secrets.key` 不可写或事务冲突，修好后重启即可续跑，已完成的事务自动跳过。
- **drizzle SQL 迁移失败**：整个迁移事务已自动回滚，控制面不上线；排查脏数据或按 1.3 成套还原备份，切勿只把程序换回 v0.5.0。

### 1.3 备份、`.env` 检查、切换与管理员初始化

1. **成套备份（升级前必做）**：数据库与数据目录（含 `secrets.key`、`packages/`、`logs/`、`artifacts/`）必须取自同一时间点：

   ```text
   docker compose exec -T <数据库服务名> pg_dump -U <数据库用户> <库名> > sfly-0.5.0-$(date +%Y%m%d).sql
   docker run --rm -v <数据卷名>:/data -v "$PWD":/backup alpine tar czf /backup/sfly-data-0.5.0.tgz -C /data .
   ```

   **成套回退**：停掉新控制面 → 还原上述 SQL 备份 → 还原数据目录（保持 `secrets.key` 权限 `600`）→ 拉起 v0.5.0 镜像。切勿只回退程序或只还原其中一份。
2. **检查 `.env` 与更新 compose**（详见 [部署控制面](deploy.md#升级前检查-env)）：
   - **必须删除 `SFLY_AGENT_TOKEN`**（非空导致控制面拒绝启动）。
   - 用新版 `deploy/docker-compose.yml` 与 `.env.example`：原 compose 未透传的 6 个变量（`SFLY_RETENTION_DAYS`、`SFLY_METRIC_RETENTION_DAYS`、`SFLY_LOG_LIMIT_MB`、`SFLY_ARTIFACT_LIMIT_MB`、`SFLY_METRIC_LIMIT_MB`、`SFLY_LOGIN_IDLE_HOURS`）及 `SFLY_RUN_INPUT_LIMIT_MB`、`SFLY_RUN_OUTPUT_LIMIT_MB`、`SFLY_PUBLIC_GRPC_URL`、`SFLY_TRUST_PROXY`、`SFLY_AGENT_MAX_PREHANDSHAKE`、`SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE`、`SFLY_BACKGROUND_MIN_INTERVAL_SECONDS` 升级后开始透传生效，请核对旧 `.env` 里是否留有意外取值（尤其是保留期，生效后会清理超期数据）。
   - 启动校验变严：数字类不再接受 `Infinity`/`1e400`/`0x1E`；地址类（`SFLY_PUBLIC_URL`、`SFLY_PUBLIC_GRPC_URL`、`SFLY_PYPI_MIRROR`、`SFLY_GITHUB_RELEASE_MIRROR`）必须带协议；`DATABASE_URL` 留空不再回退 `PG*`；`SFLY_DATA_DIR` 默认 `./data`（相对路径合法，只拒绝带 `://` 的地址或 `~` 开头，并在启动时试写检查目录及已有子目录可写）；`SFLY_HTTP_HOST`/`SFLY_GRPC_HOST` 空串只监听 `0.0.0.0`（双栈写 `::`）。
   - 镜像版本 `SFLY_VERSION` 指向目标测试版标签（如 `0.6.0-beta.2`，docker tag 不能含 `+`）；离线部署先 `gunzip -c sfly-server-<镜像标签>-linux-amd64.tar.gz | docker load`。
3. **停旧启新**：

   ```text
   docker compose down
   docker compose pull
   docker compose up -d
   docker compose logs -f sfly
   ```

4. **初始化第一个平台管理员**（同时成为 `default` 项目管理员，二选一）：
   - **环境变量**：在 `docker-compose.override.yml` 同时给 `SFLY_ADMIN_LOGIN`（小写字母/数字/下划线 1–32 字符）和 `SFLY_ADMIN_PASSWORD`（8–128 字符），建好后删掉 override 里的密码。
   - **初始化码**：不设上述变量时，日志打印一次性初始化码（亦写入 `<SFLY_DATA_DIR>/setup-code`），浏览器访问 `<SFLY_PUBLIC_URL>/setup` 完成创建。

### 1.4 平台级破坏性变更速查

- **多项目隔离**（#502、#512）：升级自动建 `default`（全部存量数据归此）和 `public`（存量 `sfly-std` 归此，仅平台管理员可写）。`agents` 主键改为 `(project_id, name)`，一台机器给两个项目用需不同系统用户与 `--listen-port`；`feishu_bots` 主键改为 `(project_id, name)` 并新增签名校验 secret；`node_packages` 主键改为 `(project_id, name, version)` 且归档路径迁至 `packages/<项目>/…`。
- **移除的功能与节点**：移除飞书通知节点 `feishu_notify`（改用 `ctx.notify` 或运行通知）、定时节点 `timer` 与 Sleep 节点 `sleep`（改用节点内等待逻辑，等待中的旧任务升级后报 `config_error`）、便签 `sticky_notes`（升级前请先导出为节点或注释框备注）、在线编辑者 presence、运行通知的 `"always"`（已迁为 `failed_or_cancelled`）。
- **secret 参数改为项目密钥引用**（#902、#910、#913）：场景版本 secret 参数禁止写 `default`（改用 `secret_ref`），运行预设禁止写 `value`/`keep`（改用 `secret_ref`），触发时传 `secret_refs`（CLI 为 `sfly run start --secret 参数=密钥名`）。单个运行的全部 secret 值合计上限 1048576 个 UTF-16 码元；写入时打码，另存加密副本（#505）。
- **名称规则收紧**（#918、#936、#1276）：Agent、飞书机器人、密钥、令牌名称不能是 `.`/`..`、含不可见字符、首尾空白或引号，最多 64 字符；参数名、预设名、节点输入输出名禁用 `__proto__`（#998）。

---

## 二、Agent 快速 / 无感迁移实战

### 2.1 最短中断机制与静默自动更新边界

v0.5.0 控制面没有按台 Agent 凭据，新控制面又拒绝共享令牌（`SFLY_AGENT_TOKEN`）和无凭据连接。要让业务中断压到**数秒级**且免去逐台 SSH，首选 **方案 A（零 SSH 预生成凭据 + 导入哈希无感切流）**；离线、无 systemd 或 `<0.5.0` 的机器再走 **方案 B（SSH 批量签发推送）** 或 **2.4 兜底**：

1. **认证通过即保持连接、不丢手上任务**：v0.5.0 Agent 读入新 `sfly_agt_` 凭据连上新控制面 `default` 项目后，控制面认出版本不一致（`0.5.0` ≠ `{{SFLY_VERSION}}`），**不断开连接，只暂停派发新任务**；若手上仍有排空任务，控制面经过渡通道放行节点包下载与产物上传/下载（`apps/server/src/agents/legacy-agent-access.ts`）。
2. **后台静默下载、校验并平滑替换**：Welcome 下发目标版本、架构二进制 URL 与 sha256。Agent 依次进入「下载中 → 等待任务结束 → 替换中」：下载并校验 sha256、试运行 `--version` → 等手上任务结果被 Ack → 持 `bin/.sfly-agent.lock` 保留旧二进制为 `bin/sfly-agent.prev`、`rename` 覆盖并 `fsync` 目录 → 原参数 `execve`（保留开发包登记，更新后首次启动顺带更新 uv）。
3. **自动回滚保护**：新版本连续 3 次未能完成握手与环境准备（含被控制面拒绝，不含网络不可达）时自动还原 `sfly-agent.prev` 并上报「更新失败」。

**触发静默自动更新必须同时满足 4 个条件**（源码见 `agent/src/update/mod.rs` 的 `SelfUpdate::blocker` 与 `apps/server/src/agents/min-agent-version.ts`）：

| 条件 | 要求 | 不满足时的表现与退路 |
|---|---|---|
| 旧 Agent 版本 | `>= 0.5.0`（`MIN_AGENT_VERSION = "0.5.0"`） | `<0.5.0` 握手直接被拒，不能自动更新 → 走 2.4 批量重跑 `install.sh` |
| 未关闭自动更新 | 未传 `--no-auto-update` 且 `agent.env` 无 `SFLY_NO_AUTO_UPDATE=1/true/yes/y/t/on` | 上报「需要手动升级」→ 删掉该项后重启，或重跑 `install.sh` |
| 二进制位置与权限 | 二进制位于 `$SFLY_HOME/bin` 下且目录对运行用户可写 | 上报「需要手动升级」→ 用对应安装方式重装，或手工替换二进制 |
| 可下载控制面 HTTP | Agent 所在机器能直连 Welcome 下发的控制面 HTTP 二进制地址 | 上报「更新失败」，下次重连重试 → 核对 `SFLY_PUBLIC_URL` 与网络策略 |

### 2.2 方案 A（推荐）：零 SSH，借 v0.5.0 sfly 提前写好 `agent.env` + 无感自动切流

**核心原理**：
1. v0.5.0 Agent 仅在进程启动时读取 `$SFLY_HOME/agent.env`，提前原子改写其中的 `SFLY_TOKEN` **不重启 Agent**，完全不影响正在运行的 v0.5.0 业务；
2. 停旧启新控制面并建好平台管理员后，用 `sfly agent credentials import` 把各台机器上报的 `(agent_name, prefix, token_hash)` 批量导入 0.6.0 控制面；
3. 正在运行的 v0.5.0 Agent 仍持旧令牌向新控制面重连，收到 `Unauthenticated` 后自动以非 0 退出 → systemd（`Restart=on-failure`、`RestartSec=5`）5 秒后自动拉起进程并读入新 `agent.env` → 认证通过 → 自动后台静默热更新到 0.6.0；
4. **明文不出机**：完整 `sfly_agt_…` 明文全程在各 Agent 本机生成并直接写入权限 `600` 的 `agent.env`，**永远不经过网络、不进任务日志、不进控制面数据库、不落运维机磁盘**。

**步骤 1（切控制面前最后 1–2 分钟）：在 v0.5.0 跑场景，每台在线 Agent 执行以下 `shell` 节点脚本**

脚本自动定位 `$SFLY_HOME/agent.env` 与 `SFLY_AGENT_NAME`，顺手把 `SFLY_NO_AUTO_UPDATE`、`$SFLY_HOME/bin` 可写性、systemd unit 是否硬编码 `SFLY_TOKEN`/`--token` 的预警打印到 `stderr`，再用 Python 标准库 `secrets.token_hex(24)` + `hashlib.sha256` 生成凭据、在 `umask 077` 下原子去重写入 `agent.env`（不重启），**仅向 `stdout` 打印唯一一行 `<agent_name> <prefix> <token_hash>`（严禁打印明文）**：

```text
(
umask 077
python3 - <<'PY'
import hashlib, os, re, secrets, subprocess, sys
from pathlib import Path

home = Path(os.environ.get("SFLY_HOME") or Path.home() / ".sfly")
env_file = home / "agent.env"
if not env_file.is_file():
    sys.exit(f"未找到 {env_file}，请先确认 SFLY_HOME")

def unquote(v: str) -> str:
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
        return v[1:-1]
    return v

lines = env_file.read_text(encoding="utf-8").splitlines()
cfg = {}
for ln in lines:
    s = ln.strip()
    if not s or s.startswith("#") or "=" not in s:
        continue
    k, v = s.split("=", 1)
    cfg[k.strip()] = unquote(v)

name = os.environ.get("SFLY_AGENT_NAME") or cfg.get("SFLY_AGENT_NAME") or ""
if not name:
    sys.exit(f"未在 {env_file} 或环境变量中找到 SFLY_AGENT_NAME")

# 顺手巡检：预警仅输出到 stderr，不污染 stdout
no_auto = (os.environ.get("SFLY_NO_AUTO_UPDATE") or cfg.get("SFLY_NO_AUTO_UPDATE") or "").lower()
if no_auto in ("1", "true", "yes", "y", "t", "on"):
    print(f"[WARN] {name}: 已设置 SFLY_NO_AUTO_UPDATE={no_auto}，升级后不会自动更新", file=sys.stderr)
bin_dir = home / "bin"
if not (bin_dir.is_dir() and os.access(bin_dir, os.W_OK)):
    print(f"[WARN] {name}: {bin_dir} 不存在或不可写，升级后需要手动更新二进制", file=sys.stderr)
cmd = ["systemctl", "cat", "sfly-agent"] if os.geteuid() == 0 else ["systemctl", "--user", "cat", "sfly-agent"]
try:
    unit = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
    if unit.returncode == 0 and re.search(r"SFLY_TOKEN|--token", unit.stdout):
        print(f"[WARN] {name}: systemd unit 硬编码了 SFLY_TOKEN 或 --token，会覆盖 agent.env，请先清理", file=sys.stderr)
except OSError:
    pass

# 本机生成凭据并原子去重写入 agent.env（不重启；明文绝不输出）
token = "sfly_agt_" + secrets.token_hex(24)
prefix = token[:13]
token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
kept = [ln for ln in lines if not re.match(r"^\s*SFLY_TOKEN\s*=", ln)]
kept.append("SFLY_TOKEN=" + token)

tmp = env_file.with_name(f".agent.env.tmp.{os.getpid()}")
fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write("\n".join(kept) + "\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, env_file)
except BaseException:
    tmp.unlink(missing_ok=True)
    raise

print(f"{name} {prefix} {token_hash}")
PY
)
```

把各台节点的 `stdout` 汇总保存到运维机的 `hashes.txt`（每行 `<agent_name> <prefix> <token_hash>`，可含空行与 `#` 注释；若 Agent 名称含空格，请改导出为 JSON 数组 `[{"name": "...", "prefix": "...", "token_hash": "..."}]`），同时记下 `stderr` 中出现 `[WARN]` 的机器。

**步骤 2（停旧启新控制面并建好平台管理员后）：一条命令批量导入凭据哈希**

```text
# 升级本机 CLI 并登录管理员账号（默认项目为 default；CI/脚本也可设 SFLY_API_TOKEN）
(read -rs SFLY_API_TOKEN && export SFLY_API_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --dev)
sfly login --server {{SFLY_URL}}

# 批量导入预生成凭据哈希（支持纯文本或 JSON 数组，--from-file - 读 stdin；同哈希同 Agent 幂等跳过）
sfly agent credentials import --project default --from-file hashes.txt
```

- **切勿漏写 `--project default`**：Agent 归属由凭据决定，导入到别的项目会变成新 Agent，`default` 里的旧记录保持离线。
- 导入完成后无需手动重启 Agent：等待约 10–30 秒，在跑的 v0.5.0 Agent 会自动退出、被 systemd 拉起、认证通过并静默热更新到 0.6.0。
- **幂等与冲突保护**：对同一 `(project, name, prefix, token_hash)` 重复执行会幂等跳过（`created: false`）；若某哈希已被其他项目/Agent 占用、`prefix` 不一致或已吊销，接口返回 `409 credential_conflict`（绝不复活已吊销凭据），CLI 逐条报告且返回退出码 `2`。
- **导入后勿重复执行预生成脚本**：每次运行步骤 1 都会生成新凭据覆盖 `agent.env`，已导入的旧哈希仍会留在库里保持有效（成为孤儿凭据）；如不慎重复执行，请用 `sfly agent credentials list <名称> --project default` 查出并 `revoke` 旧凭据，后续轮换统一使用 `sfly agent credentials issue` / `revoke`。

**方案 A 的 4 个适用边界（务必逐条确认）**：
1. **执行时机**：在准备停旧控制面前的**最后 1–2 分钟**运行步骤 1——写入新 `agent.env` 后，若在切控制面前该机器或 Agent 意外重启，v0.5.0 会读入新凭据而连不上旧控制面。
2. **在线与自更新前提**：仅适用于当前在线、`>=0.5.0`、由 systemd 托管（`Restart=on-failure`）、未关闭自动更新且 `$SFLY_HOME/bin` 可写的 Agent。
3. **排查 systemd 环境变量覆盖**：若步骤 1 的 `stderr` 提示 systemd unit 硬编码了 `Environment=SFLY_TOKEN` 或 `--token`（环境变量/命令行参数优先级高于 `agent.env`），需先清理该 unit 并 `daemon-reload`，否则重启仍会沿用旧令牌。
4. **兜底路径**：当前离线、无 systemd（容器/`--no-service`）、`<0.5.0` 老 Agent，或未提前执行方案 A 的机器，改走下方方案 B 或 2.4 兜底。

### 2.3 方案 B：控制面切换后经 SSH 批量签发并推送（无 systemd / 离线 / 未提前执行方案 A）

对不满足方案 A 条件的机器，升级前先从旧库导出旧 Agent 清单并准备主机映射 `agents.hosts`（每行 `SSH目标<空格>旧Agent名称<空格>模式user或root`；版本 `<0.5.0` 的另记入 `agents-legacy.hosts`）：

```text
# 升级前在控制面宿主机导出全部旧 Agent 名称与版本
docker compose exec -T <数据库服务名> psql -U <数据库用户> -d <库名> -Atc \
  "SELECT name || E'\t' || COALESCE(info->>'agent_version','unknown') FROM agents ORDER BY name;" \
  > agents-0.5.0.tsv
```

控制面切完并登录管理员后，逐台在 `default` 项目以原名签发凭据（`--token-only` 仅把原值写到 stdout），经 SSH 标准输入传入目标机，去重旧 `SFLY_TOKEN=` 行、以 `umask 077` 原子替换（权限 `600`）并平滑重启：

```text
# 批量迁移 >=0.5.0 的兜底 Agent（agents.hosts 每行：SSH目标<空格>旧Agent名称<空格>user或root）
while read -r host name mode; do
  [ -z "$host" ] || [ "${host#\#}" != "$host" ] && continue
  echo ">>> 迁移 $name ($host, $mode)"
  sfly agent credentials issue "$name" --project default --token-only | ssh "$host" "
    set -eu
    IFS= read -r tok
    [ -n \"\$tok\" ] || { echo '未收到凭据' >&2; exit 1; }
    update_env() {
      env_file=\$1
      tmp=\"\${env_file}.tmp.\$\$\"
      rm -f \"\$tmp\"
      (
        umask 077
        {
          if [ -f \"\$env_file\" ]; then
            grep -v -E '^[[:space:]]*SFLY_TOKEN[[:space:]]*=' \"\$env_file\" || true
          fi
          printf '%s=%s\n' 'SFLY_TOKEN' \"\$tok\"
        } > \"\$tmp\"
      )
      chmod 600 \"\$tmp\"
      mv -f \"\$tmp\" \"\$env_file\"
    }
    if [ '$mode' = root ]; then
      printf '%s\n' \"\$tok\" | sudo sh -c '
        set -eu
        IFS= read -r t
        env_file=/root/.sfly/agent.env
        tmp=\"\${env_file}.tmp.\$\$\"
        rm -f \"\$tmp\"
        (umask 077; { [ -f \"\$env_file\" ] && grep -v -E \"^[[:space:]]*SFLY_TOKEN[[:space:]]*=\" \"\$env_file\" || true; printf \"%s=%s\\n\" SFLY_TOKEN \"\$t\"; } > \"\$tmp\")
        chmod 600 \"\$tmp\"
        mv -f \"\$tmp\" \"\$env_file\"
        systemctl restart sfly-agent
      '
    else
      update_env \"\$HOME/.sfly/agent.env\"
      systemctl --user restart sfly-agent
    fi
  "
done < agents.hosts
```

- **凭据不进命令行参数与历史**：原值全程只走管道与 stdin，若机器原本未配共享令牌则自动追加 `SFLY_TOKEN=`；重启后 `>=0.5.0` Agent 认证通过即自动热更新。
- **有长任务排空不想干等时**：在控制台 [Agent 管理](/agents) 页点「立即更新」或调用 `POST /projects/:project/agents/:name/update-now`（手上任务记为 `agent_lost` 按重试策略重排，Agent 终止任务后立刻替换）。
- **后续轮换凭据**：先用 `sfly agent credentials issue <名称> --project default` 签新凭据、更新 `agent.env` 并重启验证上线，再执行 `sfly agent credentials revoke <名称> <旧凭据id> --project default` 吊销旧凭据（立即失效）。

### 2.4 分场景兜底策略

- **场景 A：`<0.5.0` 老 Agent（或自动更新不可用）批量重跑 `install.sh`**
  必须显式提供新凭据，**切勿无参重跑**——新版 `install.sh` 在 `--name` 路径没给凭据且控制面地址未变时，会原样沿用 `agent.env` 里旧的 `SFLY_TOKEN`（不查前缀），导致升完仍被拒：

  ```text
  # 单台交互安装（普通用户；系统级把 sh 换成 sudo --preserve-env=SFLY_TOKEN sh）
  (read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name "<旧名称>")
  ```

  批量处理 `<0.5.0` 清单（单台直接用管道交给远程 `read`，多台循环则通过 stdin 传给子 shell，避免凭据进入进程参数）：

  ```text
  # 单台远程重装（普通用户；系统级把 sh 换成 sudo --preserve-env=SFLY_TOKEN sh）
  sfly agent credentials issue worker-1 --project default --token-only | ssh worker-1 \
    'read -r SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name worker-1'

  # 批量重装 <0.5.0 清单（agents-legacy.hosts 每行：SSH目标<空格>旧Agent名称）
  while read -r host name; do
    [ -z "$host" ] || [ "${host#\#}" != "$host" ] && continue
    sfly agent credentials issue "$name" --project default --token-only | ssh "$host" "
      set -eu
      IFS= read -r tok
      curl -fsSL {{SFLY_URL}}/install.sh | (export SFLY_TOKEN=\"\$tok\"; sh -s -- --name '$name')
    "
  done < agents-legacy.hosts
  ```

- **场景 B：`--no-auto-update`、容器或无 systemd 环境**
  - 设了 `SFLY_NO_AUTO_UPDATE=1` 的机器：希望改走自动更新时先删掉 `agent.env` 里该行再重启；希望保持手动控版时用场景 A 重跑 `install.sh`（该设置会被保留）。
  - 容器 / 无 systemd 环境（如 `--no-service`）：替换 `agent.env` 后重启容器或重启前台进程 `~/.sfly/bin/sfly-agent`；若容器镜像内置只读二进制，直接用新版二进制重打镜像并挂载含新 `SFLY_TOKEN` 的 `agent.env`。
- **场景 C：开发机 `--dev` Agent**
  - 新版 `install.sh --dev` 不给 `--name` 时，会用当前登录身份（`sfly login` 或 `SFLY_API_TOKEN`）向控制面注册名为 `dev-<登录名>-<主机>` 的开发 Agent（旧版为 `dev-<系统用户>-<主机>`），且**不沿用**旧共享令牌，也不允许同时存在环境变量 `SFLY_TOKEN`（残留时先 `unset SFLY_TOKEN`）。
  - 如果系统用户名恰好等于登录名导致撞名（`sfly agent register-dev` 返回退出码 6，`install.sh` 捕获后以退出码 1 退出并提示改名）：可加 `--dev-host <新主机段>` 换名；若需保留旧名字以兼容现有联调场景，请管理员签发凭据后用 `--dev --name <旧名称>` 并经 `SFLY_TOKEN` 传入；若是自己已注册的新版开发 Agent，先 `sfly agent revoke-dev <名称>` 再重跑。
- **场景 D：内网离线环境**
  - Agent 二进制与 SDK wheel 已内置在控制面镜像中，**静默自动更新只访问控制面 HTTP 地址，不访问公网**。
  - 首次环境准备或安装节点包依赖时，在控制面 `.env` 统一配置内网 `SFLY_PYPI_MIRROR` 与 `SFLY_GITHUB_RELEASE_MIRROR`（前者支持 `file://` 或绝对路径，后者支持 `file://`，见 [安装 Agent](install-agent.md#镜像)）；单机特殊覆盖用 `SFLY_INDEX_URL`、`SFLY_PYTHON_INSTALL_MIRROR`。务必确保 `SFLY_PUBLIC_URL` 与反向代理正确透传 `/simple/` 且不剥离响应头 `x-sfly-package-index`，否则 Agent 装依赖时以 `env_error` 拒装。

### 2.5 迁移后一键验收

```text
# 1. 列表总览（检查状态均在线、与控制面版本一致；--limit 调大避免默认 50 台截断）
sfly agent list --project default --limit 1000

# 2. 机读验收：逐台核对在线、版本匹配、凭据类型为 agent、无停用（超过 1000 台可继续调大 --limit）
sfly agent list --project default --limit 1000 --json | python3 -c '
import json, sys
agents = json.load(sys.stdin)
bad = []
for a in agents:
    issues = []
    status, ver, auth = a["status"], a["agent_version"], a.get("auth_kind")
    if status != "online": issues.append(f"status={status}")
    if not a["version_matches"]: issues.append(f"ver={ver}")
    if auth != "agent": issues.append(f"auth={auth}")
    if a.get("disabled_at"): issues.append("disabled")
    if issues: bad.append((a["name"], ", ".join(issues)))
print(f"总计 {len(agents)} 台，异常 {len(bad)} 台")
for name, msg in bad: print(f"  - {name}: {msg}")
sys.exit(1 if bad else 0)
'

# 3. 抽检凭据与主机读数（确认无共享令牌残留、主机快照正常上报）
sfly agent credentials list <名称> --project default
sfly agent show <名称> --project default
```

在控制台 [Agent 管理](/agents) 页面同样应确认：无「需要手动升级」「更新失败」「没有凭据」「用共享令牌连接」告警。

---

## 三、API 客户端与 HTTP API 迁移指南

### 3.1 升级 `@sfly/client`

API 客户端在 1.0 之前不保证跨版本兼容，必须从升级后的控制面重新安装（内网不经过 npm 仓库）：

```text
npm install {{SFLY_URL}}/client/{{SFLY_VERSION}}/sfly-client-{{SFLY_VERSION}}.tgz
# 或
pnpm add {{SFLY_URL}}/client/{{SFLY_VERSION}}/sfly-client-{{SFLY_VERSION}}.tgz
```

### 3.2 `createClient` 认证改造（Before / After）

删除 `nickname` 选项与 `Nickname` 类型，改为 `token`（类型 `Token`），`ClientErrorCode` 移除 `nickname_required`。同源页面直接复用控制台登录 Cookie（不传 `token`）；跨域自建页面或脚本必须通过 `token` 携带 `Authorization: Bearer <令牌>`（个人令牌 `sfly_pat_…` 或项目令牌 `sfly_prj_…`，后者不能含「管理」范围，更适合看板与自动化），未带令牌时控制面直接回 401，抛 `ApiError`（`code: "unauthorized"`）。

```ts
// Before (v0.5.0)
import { ApiError, createClient, type Nickname } from "@sfly/client";

const who: Nickname = () => localStorage.getItem("nick");
const client = createClient({ baseUrl: "http://sfly.internal:8080", nickname: who });
try {
	await client.runs.cancel({ params: { id } });
} catch (err) {
	if (err instanceof ApiError && err.code === "nickname_required") { /* 提示填昵称 */ }
}

// After (0.6.0)
import { ApiError, createClient, type Token } from "@sfly/client";

// 跨域页面/Node 脚本用 token（推荐项目令牌 sfly_prj_ 或个人令牌 sfly_pat_）；同源页面可省略 token 走 Cookie
const token: Token = () => localStorage.getItem("sfly-token");
const client = createClient({ baseUrl: "http://sfly.internal:8080", token });
try {
	await client.runs.cancel({ params: { id } });
} catch (err) {
	if (err instanceof ApiError && err.code === "unauthorized") { /* 提示配置或更新令牌 */ }
}
```

### 3.3 16 个搬到 `/projects/:project/…` 的方法对照

以下 16 个 `@sfly/client` 方法全部新增必填 `params.project`（存量数据均在 `"default"`；另新增 `agents.get` 与 `secrets.{list,set,delete}` 同样带 `params.project`）：

| 领域 | 新增必填 `params.project` 的方法 |
|---|---|
| `agents` | `list`、`updateNow`（及新增的 `get`） |
| `packages` | `list`、`get`、`version`、`nodeType` |
| `orchestrations` | `list`、`create` |
| `runs` | `list` |
| `dashboard` | `get` |
| `feishuBots` | `list`、`create`、`update`（原 `replaceWebhook`）、`references`、`remove`、`test` |

```ts
// Before (v0.5.0)
const { agents } = await client.agents.list();
const { runs } = await client.runs.list({ query: { status: "failed" } });
const { orchestrations } = await client.orchestrations.list({ query: { q: "回归" } });
const pkg = await client.packages.version({ params: { name: "demo", version: "1.0.0" } });
const dash = await client.dashboard.get();

// After (0.6.0)
const project = "default";
const { agents } = await client.agents.list({ params: { project } });
const { runs } = await client.runs.list({ params: { project }, query: { status: "failed" } });
const { orchestrations } = await client.orchestrations.list({ params: { project }, query: { q: "回归" } });
const pkg = await client.packages.version({ params: { project, name: "demo", version: "1.0.0" } });
const dash = await client.dashboard.get({ params: { project } });
```

### 3.4 关键破坏性类型与契约变更（Before / After）

**1. 飞书机器人更新接口改名并支持签名密钥（#1289）**

```ts
// Before (v0.5.0)
await client.feishuBots.replaceWebhook({
	params: { name: "ops" },
	body: { webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/..." },
});

// After (0.6.0)
await client.feishuBots.update({
	params: { project: "default", name: "ops" },
	body: { webhook_url: "https://open.feishu.cn/open-apis/bot/v2/hook/...", signature_secret: "可选签名密钥" },
});
```

**2. 场景文档类型分离、过滤 `RemovedNode`、`SubflowEntryNode.name` 必填（#483、#509、#523、#1000）**
- 响应文档类型改名为 `StoredOrchestrationDocument`（`nodes: StoredNode[]`，可能含已移除的 `feishu_notify`/`timer`/`sleep` 节点 `RemovedNode`）；保存请求类型 `OrchestrationDocument` 不接受它们，也不接受非空 `sticky_notes`。
- `SubflowEntryNode.name`（及 `SubflowEntryNodeInput.name`）由可选变为必填。

```ts
// Before (v0.5.0)
const head = await client.orchestrations.head({ params: { id } });
await client.orchestrations.saveVersion({
	params: { id },
	body: { base_version: head.number, document: head.document },
});

// After (0.6.0)：用显式类型谓词过滤已移除节点，并确保子流程入口都有 name
import type { OrchestrationNode, StoredNode } from "@sfly/client";

const REMOVED_KINDS = new Set(["feishu_notify", "timer", "sleep"]);
const isCurrent = (n: StoredNode): n is OrchestrationNode => !REMOVED_KINDS.has(n.kind);

const head = await client.orchestrations.head({ params: { id } });
const nodes = head.document.nodes.filter(isCurrent).map((n) =>
	n.kind === "subflow_entry" ? { ...n, name: n.name || n.id } : n,
);
await client.orchestrations.saveVersion({
	params: { id },
	body: { base_version: head.number, document: { ...head.document, nodes } },
});
```

**3. 运行通知移除 `"always"`（#533）**

```ts
// Before (v0.5.0)
await client.orchestrations.update({ params: { id }, body: { run_notification: { trigger: "always" } } });

// After (0.6.0)：仅剩 "failed" | "failed_or_cancelled"；成功通知改由场景末尾节点调 ctx.notify
await client.orchestrations.update({ params: { id }, body: { run_notification: { trigger: "failed_or_cancelled" } } });
```

**4. 运行预设与 secret 改造 + 触发时支持临时覆盖预设参数（#910、#913、#1448）**
- `PresetParamInput` 删除 `keep`，新增 `secret_ref`；`PresetParamView` 变为联合类型（引用密钥时是 `{ name, secret: true, secret_ref }`，无 `value`）；`PresetProblemView.reason` 新增 `"secret_value"`；场景版本 secret 参数写 `default` 返回 400 `secret_param_default`。
- **#1448 起取消 `preset_param_locked`**：按预设触发时允许在 `params` 或 `secret_refs` 中临时覆盖预设参数（仅本次运行生效，不改保存的预设），运行视图 `preset.overridden_params` 记录本次修改的预设参数名（传相同值或相同密钥名不计入；对 secret 参数传占位符 `"******"` 仍报 400 `invalid_params`）。

```ts
// Before (v0.5.0)：更新预设靠 keep 保留 secret，触发时修改预设参数会报 preset_param_locked
await client.presets.update({
	params: { id, presetId },
	body: { params: [{ name: "host", value: "b.test" }, { name: "api_token", keep: true }] },
});

// After (0.6.0)：预设里 secret 参数写 secret_ref；渲染视图按联合类型区分；触发时允许临时覆盖
import type { PresetParamView } from "@sfly/client";

function formatPresetParam(p: PresetParamView): string {
	if ("secret_ref" in p) return `${p.name} -> 项目密钥 ${p.secret_ref}`;
	return `${p.name} = ${p.secret ? "******（需改为 secret_ref）" : JSON.stringify(p.value)}`;
}

await client.presets.update({
	params: { id, presetId },
	body: { params: [{ name: "host", value: "b.test" }, { name: "api_token", secret_ref: "ci-token" }] },
});
const run = await client.runs.trigger({
	params: { id },
	body: {
		preset: presetId,
		params: { host: "canary.test" },          // 临时覆盖预设中的普通参数
		secret_refs: { api_token: "staging-tok" }, // 临时换用另一个项目密钥
	},
});
console.log(run.preset?.overridden_params); // ["host", "api_token"]
```

**5. 关注项、可空字段与删掉的响应字段**
- **关注项**（#1041）：`FocusAnomalyKind` 收窄为 `"stale" | "failed"`，`FocusAnomaly` 删掉 `level` 和 `count`；节点的日志告警与重试异常迁到 `focus.node_anomalies`（`kind: "log" | "retry"`）。
- **可空与删字段**：`AgentView.dev_packages` 改为 `DevPackageView[] | null`（`null` 表示旧 Agent 未上报，新增 `dev_packages_reported_at`，#1351）；`MetricSummary.first_time`/`last_time`、`MetricBucket.time`、`LogLineView.time`、`TaskProgressView.time` 去掉 `null`（#1369、#1377、#1378）；删除 `AttemptView.wake_at`、`RunListActiveNode.wake_at`、`PlatformMetrics.nodes[].wait_ms`（#509）与 `RunLogLine.task_started_at`（#1377）。类型别名调整：`DashboardRunningRun.active_nodes` 改为 `DashboardActiveNode[]`，`DashboardRunFailure.error` 改为 `ErrorView`。

```ts
// Before (v0.5.0)
for (const a of agents) console.log(a.dev_packages.length);
const retryWarn = focus.items.filter((i) => i.anomaly?.kind === "retry");

// After (0.6.0)
for (const a of agents) console.log(a.dev_packages === null ? "未知" : a.dev_packages.length);
const retryWarn = focus.node_anomalies.filter((n) => n.kind === "retry");
```

### 3.5 直接调 HTTP API（curl / Python / 外部脚本）改造

1. **18 条搬移到 `/projects/:project/…` 的旧路径**（直接访问旧路径返回 404，错误码 `route_moved`，消息内给出新路径模板与 `default` 示例）：
   - `/agents`（GET）、`/agents/:name/update-now`（POST）、`/runs`（GET）、`/dashboard`（GET）
   - `/packages`（GET、POST）、`/packages/:name`（GET）、`/packages/:name/versions/:version`（GET）、`/packages/:name/versions/:version/nodes/:node`（GET）、`/packages/:name/versions/:version/archive`（GET）
   - `/orchestrations`（GET、POST）
   - `/feishu-bots`（GET、POST）、`/feishu-bots/:name`（PATCH、DELETE）、`/feishu-bots/:name/references`（GET）、`/feishu-bots/:name/test`（POST）
2. **认证与删除的接口**：删除请求头 `x-sfly-nickname`（跨域 CORS 允许头中也已移除），改带 `Authorization: Bearer <令牌>`；删除 3 条在线编辑者接口 `/orchestrations/:id/presence`（POST）、`/orchestrations/:id/presence/leave`（POST）、`/orchestrations/:id/presence/events`（GET），直接删除调用即可。
3. **curl 与 Python 脚本 Before / After**：

```text
# Before (v0.5.0)
curl -fsS -H 'x-sfly-nickname: ops' '{{SFLY_URL}}/runs?status=failed'

# After (0.6.0)
curl -fsS -H "Authorization: Bearer $SFLY_API_TOKEN" '{{SFLY_URL}}/projects/default/runs?status=failed'
```

```python
# Before (v0.5.0)
import httpx
r = httpx.post(f"{url}/orchestrations/{oid}/runs", headers={"x-sfly-nickname": "ci"}, json={"params": {"env": "qa"}})

# After (0.6.0)：带 Bearer 令牌；项目级路径加 /projects/default；secret 参数改传 secret_refs
import os, httpx
headers = {"Authorization": f"Bearer {os.environ['SFLY_API_TOKEN']}"}
runs = httpx.get(f"{url}/projects/default/runs", headers=headers, params={"status": "failed"}).json()
r = httpx.post(
    f"{url}/orchestrations/{oid}/runs",
    headers=headers,
    json={"params": {"env": "qa"}, "secret_refs": {"api_key": "qa-api-key"}},
)
```

4. **常见新错误码与状态码速查**（外部脚本做错误处理时对照）：

| HTTP 状态 | `error.code` | 触发场景与应对 |
|---|---|---|
| `401` | `unauthorized` | 未带凭据、个人/项目令牌过期或被吊销 → 检查 `Authorization: Bearer` 头 |
| `403` | `forbidden` | 令牌范围不足（如项目令牌尝试管理操作、非平台管理员发布到 `public`）→ 换足权限令牌 |
| `404` | `route_moved` | 访问了上述 18 条旧路径 → 改为 `/projects/<项目>/…`（响应 `details` 带 `{ method, path }`） |
| `400` | `secret_param_default` | 保存场景版本时 secret 参数写了 `default` 或普通参数写了 `secret_ref` → 改用 `secret_ref` |
| `409` | `preset_invalid` | 触发用了失效预设（含原普通参数改 secret 导致的 `secret_value`）→ 更新预设参数 |
| `409` | `secret_in_use` | 删除仍被最新版本或预设引用的项目密钥 → 先解除引用再删除 |

5. **随时自查契约**：使用新版 CLI 的 `sfly api --list` 查看全部路由，用 `sfly api --describe GET /projects/:project/runs` 查看任一接口的说明、请求和响应字段。

---

## 四、节点开发与 `sfly-std` 迁移指南

### 4.1 升级 Python SDK 0.6.0 与 `requires-sdk` 规则

1. **升级开发依赖**（在节点包项目目录运行；开发机重新运行 `install.sh --dev` 也会同步更新全局 `sfly` CLI）：

   ```text
   uv add --dev "sfly[cli]=={{SFLY_VERSION}}"
   ```

2. **`pyproject.toml` 与 `requires-sdk` 规则**（切勿将 `sfly` 写进 `[project].dependencies`，由 Agent 共享 venv 提供运行时）：

   ```toml
   [tool.sfly]
   requires-sdk = ">=0.6.0"    # 用到 timeout / limit_bytes / RunState 等 0.6.0 特性时至少写 >=0.6.0
   requires-agent = ">=0.2.0"  # 节点用 ctx.agent() 跨 Agent 读写文件时声明
   ```

   - 未显式写 `requires-sdk` 时，`sfly build` 自动写入 `>=<构建时 SDK 版本>`（测试版如 `>=0.6.0+beta.2`）。版本比较只看 `+` 之前的基础版本 `0.6.0`，所以在 0.6.0 系列测试版和正式版控制面上均满足。
   - **必须先升级控制面再发布带新元信息的包**：`@node(timeout=...)` 和函数文档字符串（写入 `description`）是节点类型元信息新增字段，旧版控制面严格校验元信息会拒收。

### 4.2 `@node` 元信息与运行时约束变化

- **节点类型默认超时 `@node(timeout=秒)`**（SDK 0.6.0 新增）：正整数（1–4294967295 秒）。生效顺序：**场景节点覆盖 > `@node(timeout=...)` > 平台默认 1 小时**。因平台默认 1 小时超时的任务会在报错中提示补设超时。
- **函数文档字符串 → `description`**：去掉缩进后写入元信息（上限 4000 个 Unicode 字符，超限 `sfly build` 报错），纯文本展示在「添加节点」菜单与检查器「说明与指标」页。
- **未声明输入调用前即报 `config_error`**（#426）：场景或 `sfly debug` 传入函数签名中未声明的参数名时，在进入节点函数前直接失败。
- **名称与容量收紧**：参数名与输入输出键禁用 `__proto__`（#998）；节点输出上限 1 MiB，运行总输入/输出字节数受 `SFLY_RUN_INPUT_LIMIT_MB`/`SFLY_RUN_OUTPUT_LIMIT_MB` 限制，深嵌套 JSON 请求返回 400（#1171、#1200）。
- **非有限数（`NaN` / `Infinity` / `-Infinity`）严格拒收**（#481）：返回值中出现任意非有限数（含嵌套字段，报错标出如 `stats["items"][2]`）直接以 `node_error` 失败，请改返回 `None` 或字符串；在 `ctx.progress`、`ctx.metric`、`ctx.notify` 原始消息中出现则丢弃本次上报并写 warn 日志。
- **日志行与产物预览**：单条日志超过 64 KiB 自动拆分为多行（#1385）；产物 HTML 预览改为 `sandbox="allow-scripts"` iframe，无同源权限（#460）。

### 4.3 `Context`（`ctx`）与 SDK API 迁移示例（Before / After）

**1. `ctx.notify` + `sfly.feishu.card` 替代移除的飞书通知节点（#483）**
参数注解为 `FeishuBot`（控制面派发时校验名单；发送失败只写任务日志，不改变节点与运行状态）：

```python
from typing import Annotated
import sfly
from sfly import Context, Doc, FeishuBot, node

@node(title="发送压测结果通知")
def send_report(
    ctx: Context,
    bot: Annotated[FeishuBot, Doc("飞书机器人")],
    qps: float,
    passed: bool,
) -> None:
    """将压测摘要以飞书卡片发到群里。"""
    color = "green" if passed else "red"
    card = sfly.feishu.card("压测完成", f"**QPS**: {qps:.1f}\n**结论**: {'通过' if passed else '失败'}", color)
    ctx.notify(bot, message=card)           # Markdown 卡片（超 20 KB 扣 79B 签名余量自动截断正文）
    # 纯文本可用：ctx.notify(bot, f"QPS={qps:.1f}", at_all=not passed)
```

**2. 节点内等待逻辑替代移除的定时 / Sleep 节点（#509）**
需要等某个条件用 `sfly_std.waiting`（见 4.4）；只需等待固定时长或到指定时刻时，在节点内短步长睡眠并检查 `ctx.cancelled()`，确保收到取消/停止信号能及时退出：

```python
import time
from sfly import Cancelled, Context, node

@node(title="等待冷却", timeout=3600)
def wait_cooldown(ctx: Context, seconds: int = 30) -> None:
    """等待指定秒数，期间响应取消信号。"""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if ctx.cancelled():
            raise Cancelled("等待冷却被取消")
        time.sleep(min(0.5, max(0.0, deadline - time.monotonic())))
```

**3. `raise sfly.Cancelled(...)` 替代已弃用的 `sfly.context.cancelled_error(...)`**
主线程处于 `except Cancelled` 或因它进入的 `finally` 清理阶段时，后续送达的 SIGTERM 不再二次打断清理代码：

```python
# Before (v0.5.0)：sfly.context.cancelled_error 已弃用（会打 sdk warn 日志）
import sfly.context
if ctx.cancelled():
    raise sfly.context.cancelled_error("收到取消信号")

# After (0.6.0)
import sfly
if ctx.cancelled():
    raise sfly.Cancelled("收到取消信号")
```

**4. `ctx.artifacts.limit_bytes` 与 `ArtifactLimitExceeded`**
在保存大文件前可主动读取任务总产物上限（本地调试为 `None`），或捕获 `ArtifactLimitExceeded` 改为只输出本机路径：

```python
from pathlib import Path
from sfly import ArtifactLimitExceeded, Context, node

@node(title="收集大报告")
def save_dump(ctx: Context, file_path: str) -> dict[str, str | None]:
    """优先上传产物，超过任务上限时退回保留本机路径。"""
    p = Path(file_path)
    if ctx.artifacts.limit_bytes is not None and p.stat().st_size > ctx.artifacts.limit_bytes:
        ctx.log.warn("文件超出产物上限，保留在本机：%s", p)
        return {"artifact": None, "local_path": str(p)}
    try:
        ref = ctx.artifacts.save("dump.bin", p)
        return {"artifact": ref, "local_path": None}
    except ArtifactLimitExceeded:
        return {"artifact": None, "local_path": str(p)}
```

**5. `${{ run.state }}` 与 `RunState`、`ctx.action`、`ctx.agent()`、secret 参数与 `sfly.testing`**
- **读取运行状态**（适合场景末尾 always 汇总/通知节点）：参数注解为 `RunState`，场景输入填 `${{ run.state }}`；注意 `run["status"]` 在节点执行时恒为 `"running"`，判断结果看 `run["result_so_far"]`（`"success" | "failed" | "cancelled"`），失败节点列表按先后排在 `run["failures"]`。
- **动作与标记**：用 `with ctx.action("下单", 订单="1001") as act:`、`act.note(...)`、`act.fail(...)`、`ctx.mark("首笔成交")` 记录节点内部阶段，控制台与 `sfly run actions` 自动展示。
- **跨 Agent 文件操作**：参数注解 `AgentName`，节点内调用 `ctx.agent(source).files.{list,stat,read,download,write,delete,watch}`，在 `pyproject.toml` 声明 `requires-agent = ">=0.2.0"`；注意不要在节点超时/取消的 `finally` 里发新的 `ctx.agent()` 调用或 `ctx.artifacts.download()`（会直接抛 `Cancelled`），跨机取证请放到独立的 always 节点。
- **secret 参数**：节点函数签名照常接收普通 `str`/`dict` 等参数，无需感知项目密钥名——控制面在派发前已按 `secret_refs` 解析出当时密钥值并完成日志/错误/产物写入打码。
- **单元测试 `sfly.testing`**：新增 `run_state(nodes=..., self_node=...)` 快捷构造 `RunState` 夹具；`run_node` 支持 `signal_delay`（模拟取消标记先于 SIGTERM 到达）、`downloads`（本地模拟上游产物引用）、`agents`（本地目录映射模拟跨 Agent 能力）。

```python
from pathlib import Path
from typing import Annotated
from sfly import AgentName, Context, Doc, RunState, node
from sfly.testing import run_node, run_state

@node(title="汇总运行结果")
def summarize(ctx: Context, run: RunState) -> dict[str, object]:
    """根据运行状态返回最终结论与首个失败原因。"""
    with ctx.action("分析失败节点"):
        nodes = {n["node_id"]: n for c in run["chains"] for n in c["nodes"]}
        first = run["failures"][0] if run["failures"] else None
        headline = nodes[first]["error"]["headline"] if first and nodes[first]["error"] else None
    return {"result": run["result_so_far"], "first_error": headline}

@node(title="跨 Agent 拉取最新日志")
def pull_latest(
    ctx: Context,
    source: Annotated[AgentName, Doc("日志所在的 Agent")],
    remote_dir: str = "/var/log/app",
) -> dict[str, str]:
    """从另一台 Agent 下载最新 app.log 并保存为产物（两台 Agent 直连，不经控制面）。"""
    info = ctx.agent(source).files.download(f"{remote_dir}/app.log", "app.log", timeout=60)
    return {"artifact": ctx.artifacts.save("app.log", Path("app.log")), "size": str(info.size)}

def test_nodes(tmp_path: Path) -> None:
    state = run_state(nodes={"step1": ("failed", "ValueError: 超时"), "summary": "running"}, self_node="summary")
    res = run_node(summarize, {"run": state})
    assert res.status == "success" and res.outputs == {"result": "failed", "first_error": "ValueError: 超时"}

    # 用本地目录映射模拟另一台 Agent（无需真实网络与控制面）
    remote = tmp_path / "remote"
    (remote / "var/log/app").mkdir(parents=True)
    (remote / "var/log/app/app.log").write_text("ok\n", encoding="utf-8")
    pulled = run_node(pull_latest, {"source": "app-1"}, work_dir=tmp_path / "work", agents={"app-1": remote})
    assert pulled.status == "success" and pulled.outputs["size"] == "3"
```

### 4.4 `sfly-std` 0.3.0 → 0.4.0 迁移指南

`sfly-std` 0.4.0（ADR 0030）从「17 个独立画布节点」调整为**「3 个保留节点 + 节点代码里直接调用的辅助函数」**：
- **保留的 3 个节点**：`shell`（Shell 命令）、`start_process`（启动后台进程）、`stop_process`（停止后台进程），行为与 0.3.0 一致。
- **删除的 14 个节点改为 `sfly_std` 辅助函数**（旧节点英文裸名逐项对照表见 [标准节点](standard-nodes.md#从-030-升级)）：

| 原 0.3.0 节点功能 | 0.4.0 替换为（在自己的业务节点里调用） | 需在 `@node` 声明的指标 / 要点 |
|---|---|---|
| 系统资源监控 | `sfly_std.resources.monitor_system` | `metrics=SYSTEM_METRICS, charts=SYSTEM_CHARTS` |
| 进程资源监控 | `sfly_std.resources.monitor_processes` | `metrics=PROCESS_METRICS, charts=PROCESS_CHARTS`；支持 `refind_within` 追踪重启进程，`appear_within` 等进程出现，明细引用在结果 `csv_ref` |
| 等待端口就绪 | `sfly_std.waiting.wait_for_port` | 返回 `PortReady`，时间单位均为秒 |
| 等待文件就绪 | `sfly_std.waiting.wait_for_file` | 支持 `stable` 判断文件不再续写 |
| 等待日志出现匹配行 | `sfly_std.logs.wait_for_log_line` | `read_from="start"` 或 `"end"` |
| 持续跟随日志 | `sfly_std.logs.follow_log_file`（底层 `LogFile`） | `metrics=FOLLOW_METRICS`，自动处理轮转与截断 |
| 收集文件为产物 | `ctx.artifacts.save(名称, Path(文件))` | 传 `Path` 复制文件，传 `str` 会把路径当正文 |
| 跨 Agent 拉取/监听文件 | `sfly_std.agent_files.pull_files_from_agent`、`watch_agent_files` | `directory`、`local_dir` 仅限关键字传参；监听声明 `metrics=WATCH_METRICS` |
| 发起 HTTP 请求 | 自行依赖 `httpx`，重试配合 `sfly_std.waiting.poll_until` | **0.4.0 已剥离 `httpx` 依赖**（只依赖 `psutil`），用到需写进自己包的 `dependencies` |
| 通用断言、文件/进程/端口断言 | 业务节点内直接判断不满足即抛异常；查进程用 `sfly_std.processes.find_processes(..., include_children=False)`，查端口用 `socket.create_connection` | `find_processes` 的 `pid`/`name`/`match` 为「任一满足」，需同时满足时先按其一查询再捕获 `psutil.Error` 过滤（示例见 [标准节点](standard-nodes.md#从-030-升级)） |
| 命令执行与后台进程管理 | `sfly_std.commands.run_command`、`sfly_std.processes.{start,stop}_background_process`、`background_exit_status` | 同一节点内可多次调用，自动区分产物/日志名 |

在自己节点包引入 `sfly-std` 辅助函数示例（`pyproject.toml` 写 `dependencies = ["sfly-std>=0.4", "httpx>=0.27"]`，`sfly-std` 由控制面 `{{SFLY_URL}}/simple/` 自动提供，无需放进内网 PyPI）：

```python
import httpx
from sfly import Context, node
from sfly_std.logs import wait_for_log_line
from sfly_std.processes import start_background_process, stop_background_process
from sfly_std.resources import PROCESS_CHARTS, PROCESS_METRICS, monitor_processes
from sfly_std.waiting import poll_until, wait_for_port

@node(title="服务启动与冒烟", metrics=PROCESS_METRICS, charts=PROCESS_CHARTS, primary_metric="cpu_percent")
def smoke_service(ctx: Context, cmd: str, port: int) -> dict[str, object]:
    """启动服务，等待端口与健康检查就绪，采样 10 秒后停止并保存日志。"""
    proc = start_background_process(ctx, cmd)
    try:
        wait_for_log_line(ctx, proc.log_path, r"listening", read_from="start", wait=30)
        wait_for_port(ctx, port, wait=10)
        def health_ok() -> int | None:
            try:
                r = httpx.get(f"http://127.0.0.1:{port}/health", timeout=2)
                return r.status_code if r.status_code == 200 else None
            except httpx.HTTPError:
                return None

        poll_until(health_ok, what="健康检查返回 200", wait=15, poll=1)
        mon = monitor_processes(ctx, pid=proc.pid, duration=10)
    finally:
        stop_background_process(ctx, proc.pid)
        log_ref = ctx.artifacts.save("service.log", proc.log_path)
    return {"samples": mon.samples, "log": log_ref}
```

**同机共享 venv 冲突与分批滚动切换策略（极重要）**：
- 一台 Agent 上全部节点包共用同一个 venv，**`sfly-std` 0.3.0 与 0.4.0 绝对不能在同一台 Agent 上共存**。
- 如果某台 Agent 已经执行过依赖 `sfly-std>=0.4` 的节点包，再派发锁定 `sfly-std@0.3.0` 的旧场景会直接以 `env_error` 失败（uv 报 `No solution found when resolving dependencies`，Agent 会追加「依赖冲突：…」标明冲突双方）；反之先跑 0.3.0 再跑依赖 `>=0.4` 的包，0.3.0 会被升级掉导致旧场景下次失败。
- **推荐滚动切换步骤**：
  1. 先由平台管理员上传 `sfly-std` 0.4.0 到**公共项目**（`sfly publish sfly-std-0.4.0.sflypkg --project public`，见 [标准节点](standard-nodes.md#上传-sfly-std)）；
  2. 按 Agent 分组迁移：挑选一批测试机，先把**所有会派发到这批 Agent 的场景**都改用业务节点（配合 `sfly_std` 辅助函数）并把锁定的 `sfly-std` 升到 `0.4.0`；
  3. 确认这批 Agent 上不再有锁定 0.3.0 的场景后，再向它们派发依赖 `sfly-std>=0.4` 的新版节点包；
  4. 尚未改造的 0.3.0 场景留在另一组独立 Agent 上继续运行，直到全部迁完。

### 4.5 节点开发与发布 CLI 变更

- **身份与项目选择**：不再接受旧的昵称参数或昵称环境变量，先 `sfly login`（存 `~/.sfly/credentials.json` 权限 `0600`）或在脚本/CI 设 `SFLY_API_TOKEN`（注意命令行不读 `SFLY_TOKEN`）。平台命令统一支持 `--project`（优先级：`--project` > `SFLY_PROJECT` > `sfly project use` 记下的项目 > `default`）。
- **节点包目录选项改名**（#940）：`sfly debug` 与 `sfly skill update` 指定节点包目录的选项改为 `--package-dir`（传旧名 `--project` 会报退出码 2 并提示改名）；`sfly build`、`sfly dev` 的位置参数为 `<package_dir>`（可省略）。
- **常用新旧命令对照**：

| 场景 | 0.6.0 推荐命令 | 说明 |
|---|---|---|
| 登录与切项目 | `sfly login --server {{SFLY_URL}}` / `sfly project use <项目>` | 凭据与默认项目分离存储，`sfly project list` 查看当前项目 |
| 更新 AI 编程助手 skill | `uv run sfly skill update --package-dir .` | 按哈希检测是否改过，强制覆盖加 `--force` |
| 本地调试与构建 | `uv run sfly debug <节点> --package-dir . --params '{...}'` / `uv run sfly build` | 旧写法 `sfly run <节点>` 报错退出码 2 |
| 联调与发布 | `uv run sfly dev` / `uv run sfly publish --project <项目>` | 发布要「发布」范围；发布公共包 `sfly-std` 写 `--project public`（需平台管理员个人令牌） |
| 场景检查与严格保存 | `sfly scenario check <文件>` / `sfly scenario push <文件> --strict` | 仅本次改动带进**新警告**且无错误时退出码为 **`4`**（`push --strict` 不保存）；按「非 0 即失败」的 CI 脚本需单独处理退出码 `4` |
| 其余新增退出码 | `sfly agent register-dev` | 未登录退出码 **`5`**，名字被占用退出码 **`6`** |

---

## 五、测试版与正式版的差异

- **测试版构建与命名**：测试版由 `.github/workflows/release-beta.yml` 在构建期动态注入版本号 `0.6.0+beta.N`（无需在 `dev` 提交改版本号的 PR，全部构建与推送成功后才原子打不可变 tag `v0.6.0+beta.N` 并发布为 Pre-release，不占 Latest）。Docker 镜像标签写成 `0.6.0-beta.N`（docker tag 不能含 `+`，且不打 `0.6` / `latest` 浮动标签）；Agent 压缩包、SDK wheel 与 `@sfly/client` 安装包文件名均保留 `+`（如 `sfly-0.6.0+beta.2-py3-none-any.whl`、`sfly-agent-0.6.0+beta.2-x86_64-unknown-linux-musl.tar.gz`）。
- **测试版升到正式版 `v0.6.0`**：正式版从 `main` 发布，变更清单从 `v0.5.0` 起算，可能包含测试版之后的修复或新增迁移。从 `0.6.0+beta.N` 升到 `v0.6.0` 时，已执行过的 SQL 迁移按时间戳跳过、启动迁移幂等，已启用按台凭据的 Agent 直接走版本不一致 → 静默自动更新，无需重新签发凭据。
