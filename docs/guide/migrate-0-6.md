# 从 v0.5.0 升级到 0.6.0 测试版

这一页写给已经在运行 v0.5.0 的部署和维护者：把控制面、Agent、命令行和自建页面升到 **0.6.0 测试版**（版本号 `0.6.0+beta.1`，来自 `dev` 分支）要做哪些事、按什么顺序做、哪些数据会被改写。第一次安装见 [部署控制面](deploy.md) 和 [安装 Agent](install-agent.md)。

> **测试版不要用于生产环境。** 0.6.0 测试版包含 `dev` 上的全部改动，正式的 0.6.0 以之后发布的 `v0.6.0` 为准；测试版和正式版之间的差异不会再单独写迁移指南。部署在 v0.5.0 上的生产环境，看到正式版 `v0.6.0` 的 Release 后再升级。

## 先看结论

- **顺序是：备份 → 停旧控制面 → 起新控制面（自动迁移）→ 建第一个平台管理员 → 给每台旧 Agent 签发凭据 → 改各台 Agent 的 `agent.env` 并重启。**
  v0.5.0 没有用户、项目经理、Agent 凭据的概念，也没有签发凭据的命令；按台凭据只能由新版控制面签发，所以「先签发再升级控制面」对这次升级不成立（[部署控制面](deploy.md)「升级」和 `README.md` 里那句话是给已经在用按台凭据的版本的）。
- **升级不能回退到 v0.5.0 的程序，只能还原升级前的备份**：数据库迁移只向前、没有回滚脚本，而且启动时会把预设和场景版本里的 secret 值、飞书 Webhook 明文搬到加密存放并改写原字段，旧版程序不认这些新字段。升级前同时备份数据库和数据目录（含 `secrets.key`），两者要成套还原。
- **所有调用都要凭据**（#494）：不带凭据、只带共享令牌的 HTTP 请求一律 401；`SFLY_AGENT_TOKEN` 不再支持，非空时控制面拒绝启动（#848）。
- **控制面和 Agent 升到同一个版本**（含 `+beta.N`）。v0.5.0 的 Agent 用旧名字签发凭据后可以带 `sfly_agt_` 凭据连上新控制面，认证通过后因版本不一致自动更新到 `0.6.0+beta.1`，不用先手动换二进制；低于 `0.5.0` 的 Agent 会被拒绝，要到机器上手动重跑安装命令（#963、#436）。
- 最大的行为变化在「破坏性变更」一节：场景里移除的节点（`feishu_notify`、`timer`、`sleep`）、便签、运行通知的「总是」、secret 参数改成项目密钥引用、HTTP 路径搬到 `/projects/:project/…`、命令行 `--project` 选项改名等。

## 一、数据库迁移

### 怎么执行

数据库迁移由新版控制面**启动时自动执行**（`apps/server/src/control-plane.ts` 启动第一步调用 `database.migrate()`），没有单独的命令，也没有「只跑迁移不启动」的开关。迁移目录默认是内置的 `drizzle/`，可用 `SFLY_MIGRATIONS_DIR` 指定别的目录。

- 全部迁移在**一个事务**里顺序执行：任何一条语句失败，这次启动的迁移全部回滚，控制面不监听端口、以退出码 1 结束，日志第一行是 `sfly: 控制面没有启动：…`。
- 每条迁移是否执行，由 drizzle 比较 `_journal.json` 里该条的 `when` 和库里 `drizzle.__drizzle_migrations` 最大的 `created_at` 决定：只执行 `when` 更大的，不看文件名和编号。

### v0.5.0 的库会执行哪些

v0.5.0 的迁移文件是 `0000`–`0026`，然后是 `0028_log_issues.sql`、`0029_action_details.sql`（没有 0027）。`dev` 把编号重新排成了连续的 `0000`–`0061`（#1253）：原来的 `0028_log_issues`、`0029_action_details` 改名为 `0027_log_issues`、`0028_action_details`，**内容不变、`when` 不变**（分别是 1794762074626、1794780213100）。

所以从 v0.5.0 升级时（v0.5.0 库里最后执行的迁移 `created_at` 是 1794780213100）：

- `0000`–`0026` 跳过；
- `0027_log_issues`、`0028_action_details` 的 `when` 不大于，也**跳过**，不会重跑（内容和 v0.5.0 已执行的完全相同）；库里的 `drizzle.__drizzle_migrations` 里这两条保留原来的 `created_at`；
- `0029`–`0061` 的 `when` 都更大，**全部执行**。

以上用 drizzle-orm 0.45.4 对一份空库先跑 v0.5.0 的迁移、再跑 `dev` 的迁移实测过（升级后 `drizzle.__drizzle_migrations` 62 行，`0027`/`0028` 的 `created_at` 不变）。如果这个库的 `drizzle.__drizzle_migrations` 被手工改过或缺行，行为会不同：升级前可以先用数据库副本试跑一次，或者在升级后看日志确认没有报错。

### 逐条：改了什么，对已有数据的影响

迁移来源的 PR/提交号见每条末尾；`0027`、`0028` 已经执行过，写在这里只为对上编号。

| 迁移 | 改了什么 | 对已有数据的影响 | 来源 |
|---|---|---|---|
| `0027_log_issues` | `tasks` 加可空列 `log_issues jsonb`（v0.5.0 已作为 0028 执行） | 已有行为 NULL；只改目录 | — |
| `0028_action_details` | 建 `task_action_names`、`task_actions`；`task_action_summaries.summary` 由 text 改 json；`tasks` 加 `action_details`、`action_rev`、`action_capped`；加外键和 4 个索引（v0.5.0 已作为 0029 执行） | 已有 summary 文本按 JSON 改类型（会重写该表）；`tasks` 新列带常量默认值，只改目录 | — |
| `0029_remove_task_wake_at` | 删索引 `tasks_waiting`，删 `tasks.wake_at` | **已有行的 `wake_at` 永久丢失**；等待中的定时/Sleep 任务以后无法按时间唤醒（节点已移除，见第四节） | #509 |
| `0030_error_location` | `tasks` 加可空列 `error_location text` | 已有行 NULL；只改目录 | — |
| `0031_users_and_projects` | 建 `users`、`projects`、`project_members`、`logins`、`api_tokens`、`agent_credentials` 6 张表；插入 `default`（默认项目）和 `public`（公共项目）；`agents`、`feishu_bots`、`node_packages`、`orchestrations`、`runs` 各加 `project_id NOT NULL DEFAULT 'default'` 后 `DROP DEFAULT`；已有 `sfly-std` 包版本改为 `public`；加若干审计列（`disabled_at`、`last_auth_kind`、`published_by`、`author_user_id`、`triggered_by_user_id`、`cancel_requested_by_user_id` 等，可空）；加外键、CHECK；`runs` 换组合外键并重建索引 | **已有根资源行（场景、运行、Agent、节点包、飞书机器人）都归到 `default` 项目**；之后的写入必须显式带 `project_id`（默认值已去掉）。`runs` 加外键要校验全表、重建索引，期间锁表；表大时耗时明显 | #512 |
| `0032_platform_admin_actions` | 建 `platform_admin_actions` 表和索引 | 空表 | — |
| `0033_run_notify_always_to_failed_or_cancelled` | `run_notify_trigger='always'` 的场景改为 `failed_or_cancelled`；加 CHECK 只允许 `failed`、`failed_or_cancelled` | **改写已有场景设置**：原来「总是」通知的成功运行不再发通知，旧值不回填 | #533 |
| `0034_api_tokens_issued_by` | `api_tokens` 加 `issued_by_user_id` 和外键 | 空表（升级后的新表） | — |
| `0035_task_credential_agent_credential` | `api_tokens` 加 `agent_credential_id`（外键级联删除）和 CHECK | 不回填；任务凭据短命，随租约失效 | #638 |
| `0036_run_vaults` | 建 `run_vaults`、`vault_key` 表 | 空表；`vault_key` 由启动时核对 `secrets.key` 写入 | #842 |
| `0037_std_package_into_public` | `sfly-std` 的 `node_packages` 行 `project_id` 改为 `public` | 改写已有行：升级前发布在别的项目里的标准包版本统一归到公共项目 | #856 |
| `0038_package_version_conflicts` | 建 `package_version_conflicts` 表 | 空表 | #869 |
| `0039_masked_on_write` | `runs` 加 `masked_on_write`、`secrets_oversize`（默认 false） | 已有运行标记为「尚未迁移」，由后台任务改写（见下面「后台改写」） | #854 |
| `0040_attempt_released` | `runs` 加 `vault_deleted_at`、`late_reports_dropped`；`tasks` 加 `abandoned_at`、`released_at`；对已有尝试回填 `released_at`；加部分索引 `tasks_unreleased` | 更新一批已有 `tasks` 行（`lease_expires_at IS NOT NULL` 且所在运行未迁移的）；随后 `0051` 撤回这一批的 `released_at` | #862 |
| `0041_preset_secret_marks` | `run_presets` 加 `secret_params text[]`；扫描各场景版本，把哪些预设参数名是 secret（或未声明过）记下来 | **改写所有有值的存量运行预设**；预设或版本多时，每条子查询解析 JSON 有耗时 | #894 |
| `0042_peer_ticket_keys` | 建 `peer_ticket_keys` 表 | 空表；首次启动自动生成一把签名钥匙（私钥用 `secrets.key` 加密） | #903 |
| `0043_project_secrets` | 建 `project_secrets` 表（项目密钥，值加密存放） | 空表 | #902 |
| `0044_run_secret_refs` | `runs` 加 `secret_refs jsonb`（默认 `{}`） | 已有运行得默认值；只改目录 | #908 |
| `0045_preset_secret_refs` | `run_presets` 加可空 `secret_refs jsonb`（新行默认 `{}`） | **存量预设行是 NULL，表示还没搬**：启动时由 `movePresetSecrets` 逐个搬成项目密钥引用（见下面「启动时的数据迁移」） | #910 |
| `0046_packages_per_project` | `node_packages` 主键由 `(name, version)` 改为 `(project_id, name, version)` | 重建主键索引；归档文件搬到 `packages/<项目>/…` 由启动时 `moveArchivesToProjectLayout` 做 | #920 |
| `0047_task_project` | `tasks` 加 `project_id` → 按 `runs.project_id` 回填 → `SET NOT NULL`；`runs` 加 `UNIQUE(id, project_id)` 和组合外键；重建两个 `tasks` 索引 | **全表回填并校验 `tasks`**，建索引和加外键；大表时是这次升级最耗时的几条之一，全程持锁 | #924 |
| `0048_feishu_bots_per_project` | `feishu_bots` 主键改为 `(project_id, name)`；`feishu_messages` 加 `project_id` 并回填（按运行、按同名机器人、其余 `default`）后 `SET NOT NULL`；重建索引 | `feishu_messages` 队列表可能很大，回填较慢；已有行被写入 `project_id` | #922 |
| `0049_agents_per_project` | `agents` 主键由 `(name)` 改为 `(project_id, name)` | 已有 Agent 行的 `project_id` 是 `default`（0031 加的），名字不变；重建主键索引 | #928 |
| `0050_feishu_webhook_sealed` | `feishu_bots.webhook_url` 改为可空，加 `webhook_sealed bytea` 和 CHECK（两列恰好一列有值） | 已有行满足 CHECK，不改写；明文加密并置空由启动时 `sealWebhookUrls` 做 | #925 |
| `0051_history_releases` | 把未迁移运行上已有尝试的 `released_at` 清回 NULL | 更新一批已有 `tasks` 行；之后按 Agent 重连和 Ack 重新标记，交给后台任务处理 | #927 |
| `0052_subflow_names` | 给缺少 `name` 的子流程入口节点回填 `name = 节点 id`（只改这类版本） | **改写存量场景版本文档**（只加一个字段，其他内容不动；幂等，再执行没有待改行） | #1000 |
| `0053_admin_action_done` | `platform_admin_actions` 加可空 `done jsonb` | 已有行 NULL；只改目录 | #1105 |
| `0054_run_quotas` | 建 `run_quotas` 表，并为当前 running 的运行算节点输入字节数初值 | 聚合 running 运行的 tasks 和子流程实例；不碰主表 | #1171 |
| `0055_run_outputs_bytes` | `run_quotas` 加 `outputs_bytes`，为 running 运行补算输出字节数 | 只写新表 | #1209 |
| `0056_package_published_order` | 建索引 `node_packages_published` | 建索引期间阻塞 `node_packages` 写入（包数量少） | #1210 |
| `0057_run_purge_started_at` | `runs` 加可空 `purge_started_at` | 已有行 NULL；只改目录 | — |
| `0058_task_run_id` | 建索引 `tasks_run_inputs`、`tasks_run` | 非并发建索引，期间阻塞 `tasks` 写入；耗时与 `tasks` 行数成正比 | — |
| `0059_feishu_signature_sealed` | `feishu_bots` 加可空 `signature_sealed bytea` | 已有行 NULL（未开签名校验）；只改目录 | #1289 |
| `0060_talented_virginia_dare` | `agents` 加 `host_snapshot jsonb`、`host_measured_at` | 已有行 NULL；只改目录（自动生成的迁移名） | #1354 |
| `0061_task_metric_agent_seq` | `tasks` 加可空 `metric_agent_seq bigint` | 已有行 NULL；只改目录 | #1364 |
| `0062_run_preset_overridden_params` | `runs` 加可空 `preset_overridden_params jsonb` | 已有行 NULL（读出为空数组）；只改目录 | #1448 |

迁移里没有 `CREATE INDEX CONCURRENTLY`：`0031`、`0046`–`0049`、`0056`、`0058` 的建索引，以及 `0047`、`0048` 的全表回填和外键校验，都在同一个事务里对相关表持锁。数据量大（`tasks`、`runs`、`feishu_messages` 行数多）时停机时间会长，升级前先在数据库副本上估算一次。

### 为什么必须先停旧控制面再起新版

- **v0.5.0 的代码在迁移后的库上写不进去**：`0031` 给场景、运行、Agent、节点包、飞书机器人加了 `project_id NOT NULL` 并去掉了默认值，旧代码插入时不带这一列会违反非空约束；`0029` 删了 `wake_at`，旧代码查询引用它；`0046`/`0049` 改了主键，旧代码的 `ON CONFLICT (name)` 找不到唯一约束；`0033`、`0050` 的 CHECK 拒绝旧代码写的值。
- 迁移和启动时的数据改写（下一个节）在一个事务或启动流程里改数据、持锁；同时运行的旧版控制面会阻塞或读到不一致的中间状态。
- 控制面是单进程设计，同一个数据库只能运行一个实例。升级时把旧控制面容器停掉后再起新容器，不要让两个版本同时连着同一个库。

### 启动时自动执行的数据迁移和日志

控制面每次启动都会按下面的顺序做（都在 `apps/server/src/control-plane.ts` 的启动流程里），每一步都可以重复执行：中断后再启动，已完成的跳过。**任何一步失败都拒绝启动**（控制面不监听端口，进程退出，日志第一行 `sfly: 控制面没有启动：…`），`restart: unless-stopped` 会让它反复重启；修好后再启动，已完成的步骤不会重做。

| 顺序 | 做什么 | 日志（成功时） | 失败时 |
|---|---|---|---|
| 1 | 执行 drizzle 迁移（上一节） | 无固定输出 | 拒绝启动；整个迁移事务回滚 |
| 2 | 读或生成钥匙文件 `secrets.key`，与库里的 `vault_key` 指纹对照；首次升级时「库里有加密数据而文件缺失、或文件权限包含组/其他用户可读」会拒绝启动 | 无 | 拒绝启动；说明写着文件路径和「从备份放回原来的钥匙文件（它要和数据库分开备份）后再启动」 |
| 3 | `moveArchivesToProjectLayout`：把节点包归档从 `packages/<名>/<版本>.sflypkg` 搬到 `packages/<项目>/<名>/<版本>.sflypkg` 并更新 `node_packages.file_path`（先核对旧文件 sha256 与记录一致再改名，先改文件再改行） | `sfly: 节点包归档搬到按项目分的路径（#502）：搬了 N 个`；删不掉的空目录逐条告警 | **有失败就拒绝启动**：`…搬了 N 个，M 个没搬成，处理好之后重启：<项目/包@版本：原因>…`（原因如 sha256 不一致、旧文件不存在、新位置已存在且旧位置也在、记录路径异常）。提示写明了是哪条记录，修好数据目录或库里的记录后再启动 |
| 4 | `movePresetSecrets`：对 `secret_refs` 为空的运行预设，把 secret 参数的值搬成项目密钥，`values` 里删掉这些值、改成 `secret_refs`（参数名 → 密钥名）。密钥名按「场景名-预设名-参数」生成（不合规字符换掉，重名加 `-2`、`-3`…） | `sfly: 升级时处理了 N 个运行预设，把其中 M 个 secret 值搬成了项目密钥（#503）` | 拒绝启动；每个预设一个事务，已提交的保留，下次启动跳过已搬的 |
| 5 | `moveVersionSecrets`：把场景版本里 secret 参数的非空默认值 `default` 搬成项目密钥（名字「场景名-参数」，同场景同值复用），版本文档里改成 `secret_ref`（只改这两个字段，其余原样） | `sfly: 升级时改写了 N 个场景的 M 个版本，把 K 个 secret 默认值搬成了项目密钥（#503）` | 拒绝启动；每个场景一个事务，中断可续（没搬的仍带 `default`，下次启动再命中） |
| 6 | `sealWebhookUrls`：把飞书机器人明文 `webhook_url` 用 `secrets.key` 加密写进 `webhook_sealed`，再把 `webhook_url` 置 NULL | `sfly: 升级时把 N 个飞书机器人的 Webhook 地址改成了加密存放（#503）` | 拒绝启动；只处理还有明文的行，中断可续 |
| 7 | 只读检查：找出参数名是 `__proto__` 的入口/子流程入口版本（新版本不允许这个名字） | 每个命中一条告警：`sfly: 场景「…」第 N 版有叫 __proto__ 的参数：…请改名后保存新版本` | 查询失败拒绝启动；只告警，不改数据 |
| 8 | `PeerTickets.open`：没有可用的能力端口签名钥匙时生成一把（私钥用 `secrets.key` 加密存库） | 无（钥匙库超过上限时有告警） | 拒绝启动 |
| 9 | `removeSharedAgentTokens`：删掉 `agent_credentials` 里 `kind='shared'` 的旧共享令牌记录 | `sfly: 删除了 N 条旧的共享令牌记录（SFLY_AGENT_TOKEN 不再支持）`（直接从 v0.5.0 升级时表是新建的空表，一般是 0 条） | 拒绝启动 |

其余两条不在启动时同步做：

- **历史运行的打码迁移**（`HistoryRuns`）：对升级前已结束的运行分批（每轮最多 50 个）用原值集合打码写进库，再标 `masked_on_write=true`。它是后台周期任务（默认 60 秒一轮，受 `SFLY_BACKGROUND_MIN_INTERVAL_SECONDS` 限制），**失败不拒绝启动**，单个运行失败记一条日志下轮再试。成功时有 `sfly: 历史运行迁移：这一轮把 N 个运行改成了写入时打码（#503）`，失败有 `sfly: 历史运行 <id> 迁移失败，下一轮再试：…`。进度接口是 `GET /admin/secret-migration`（管理员，ADR 0029、#503）。
- **重建第一个平台管理员**：库里没有任何用户时，按 `SFLY_ADMIN_LOGIN`、`SFLY_ADMIN_PASSWORD` 建（需要一起给），没设时打印一次性初始化码并写到 `<SFLY_DATA_DIR>/setup-code`，在 `/setup` 页建（见下一节）。

### 迁移失败时怎么办

1. 看控制面启动日志（Docker 部署：`docker compose logs sfly`）的第一行 `sfly: 控制面没有启动：…`，按说明处理。
2. 环境变量类失败（`SFLY_AGENT_TOKEN` 非空、`.env` 取值不合法）改 `.env` 后 `docker compose up -d` 再启动，见 [部署控制面](deploy.md)「升级前检查 `.env`」。
3. 钥匙类失败（`secrets.key` 缺失、指纹不符、权限过宽）：确认数据目录和数据库备份来自同一套部署；权限问题按说明 `chmod 600`；找不到原钥匙只能换新库和新数据目录。
4. 归档搬迁失败：日志列出没搬成的记录和原因，按那条记录处理好（常见是数据目录里旧文件不在或被改过、新位置已有同名文件、库里 `file_path` 指向了别处），修好后重新启动；它只在数据库包含按项目主键（`0046`）后才动文件。
5. 预设、版本、Webhook 的搬迁失败：看日志里的错误（多半是 `secrets.key` 不可写或数据库事务失败）；已完成的会跳过，修好后重启接着做。
6. drizzle 迁移本身失败（例如 `0047` 回填时约束冲突）：整个迁移事务已回滚，控制面不上线；问题一般出在库里有不符合约束的脏数据，排查并清理（或恢复备份）后再启动。**这种情况不要只回退程序**：库可能已经执行过一部分前置迁移，直接跑旧版代码会失败，只能同时还原升级前的数据库和数据目录备份（见下一节）。

### 备份与回退

升级前按顺序做两件事，缺一不可（数据库和 `secrets.key` 要是同一套部署的）：

```text
# 停旧控制面之前（或停掉之后、起新控制面之前）做，具体工具按你们的部署来
docker compose exec -T <数据库服务名> pg_dump -U <数据库用户> <库名> > sfly-0.5.0-$(date +%Y%m%d).sql   # 数据库备份
docker run --rm -v <数据卷名>:/data -v "$PWD":/backup alpine tar czf /backup/sfly-data-0.5.0.tgz -C /data .   # 数据目录备份：含 secrets.key、packages/、logs/、artifacts/
```

（上面的数据库服务名、用户、库名和数据卷名按你的部署填，它们来自 `.env` 里的 `DATABASE_URL`；Docker 部署默认数据卷是 `sfly-data`。也可以用镜像快照或 `cp -a` 备份数据目录，只要 `secrets.key` 一起备份好、权限保持 `600`。）

**回退到 v0.5.0 只能成套还原备份**：停掉新控制面，把数据库还原到升级前的备份，把数据目录换回升级前的那份（含 `secrets.key`），再起 v0.5.0 的镜像。不要只还原数据库或只还原数据目录，也不要只把程序换回 v0.5.0：升级后的 schema 和改写过的数据（secret 已搬成项目密钥、Webhook 已加密、`wake_at` 已删）旧版程序处理不了。

## 二、升级顺序与凭据

### 升级前（控制面还是 v0.5.0）

1. **记录现状**：每台 Agent 的名称（控制台或 `agents` 表里的 `name`，也写在各机器的 `agent.env` 的 `SFLY_AGENT_NAME`）、安装方式（普通用户是 `~/.sfly`，`sudo` 装的是 `/root/.sfly`）、有没有 `--no-auto-update`、二进制是不是在 `$SFLY_HOME/bin` 下且可写，以及 systemd 单元里有没有另外设置 `SFLY_TOKEN`。旧 Agent 的记录在升级后都会归到 `default` 项目、名字不变，后面要用原来的名字签发凭据。
2. **让手上的任务尽量跑完**（推荐）：控制面停机的这段时间，正在执行的任务由控制面在租约到期后按 `agent_lost` 失败并重试。等运行结束或接受重试后再停。
3. **检查 `.env`**：见 [部署控制面](deploy.md)「升级前检查 `.env`」。特别要注意：
   - **删掉 `SFLY_AGENT_TOKEN`**（非空会让新控制面拒绝启动）；新版 `deploy/docker-compose.yml` 和 `.env.example` 已经没有它。
   - 以前 compose 没传进容器、升级后开始生效的六个变量（`SFLY_RETENTION_DAYS`、`SFLY_METRIC_RETENTION_DAYS`、`SFLY_LOG_LIMIT_MB`、`SFLY_ARTIFACT_LIMIT_MB`、`SFLY_METRIC_LIMIT_MB`、`SFLY_LOGIN_IDLE_HOURS`）：值是不是你现在想要的（尤其是保留期，生效后会清理超期的日志和产物）。
   - 地址类变量要带协议（`SFLY_PUBLIC_URL`、`SFLY_PUBLIC_GRPC_URL`、`SFLY_PYPI_MIRROR`、`SFLY_GITHUB_RELEASE_MIRROR`）；`DATABASE_URL` 不能靠空串退回 `PG*`；`SFLY_DATA_DIR` 写绝对路径。
4. **备份数据库和数据目录**（上一节末尾）。
5. **准备新版部署文件**：用 `dev` 分支的 `deploy/docker-compose.yml` 和 `.env.example`（新版 compose 去掉了 `SFLY_AGENT_TOKEN`，并新增了一批传进容器的变量），把 `SFLY_VERSION` 指向 `0.6.0-beta.1`（镜像标签不能含 `+`，见「测试版和正式版」）；离线部署先 `gunzip -c sfly-server-0.6.0-beta.1-linux-amd64.tar.gz | docker load`。数据库和数据目录的卷保持原来的。
6. **决定第一个管理员怎么建**（二选一）：
   - 设 `SFLY_ADMIN_LOGIN` 和 `SFLY_ADMIN_PASSWORD`（必须一起给；登录名只能是小写字母、数字、下划线，1–32 个字符；密码 8–128 个字符）。新版 compose 有意不传这两个变量，要放在 `docker-compose.override.yml` 的 `environment` 里；建好后可以把覆盖里的密码去掉。
   - 不设，启动后看日志或 `docker compose exec sfly` 后面接 `cat /data/setup-code` 里的初始化码，在 `<SFLY_PUBLIC_URL>/setup` 页填初始化码、登录名、显示名、密码。初始化码是一次性的，重启后会换新的，直到有了用户。

### 切换控制面：停旧 → 启新

```text
# 在部署目录（内有 .env、docker-compose.yml、override）
docker compose down
docker compose pull
docker compose up -d
docker compose logs -f sfly
```

启动时自动执行迁移和上一节的启动迁移（日志里有 `sfly: 升级时处理了…`、`sfly: 节点包归档搬到按项目分的路径…` 这些行）。等日志出现 `sfly: 已按 SFLY_ADMIN_LOGIN 建好第一个平台管理员 <登录名>`，或者「还没有任何用户。用下面的初始化码…」即启动完成。启动失败（`sfly: 控制面没有启动：…`）按上一节处理。

**这时旧 Agent 连不上是预期的**：它们的 `agent.env` 里还是旧的共享令牌（或没有令牌），连上来会收到 `invalid agent token: 不是有效的 Agent 凭据；…`。v0.5.0 的 Agent 遇到 `Unauthenticated` 会退出，systemd 每 5 秒重新拉起，所以日志里会反复出现这条消息，直到换好凭据。

### 建第一个管理员并登录命令行

- 用初始化码：浏览器打开 `<SFLY_PUBLIC_URL>/setup`，填初始化码、登录名、显示名、密码。建好的管理员同时是 `default` 项目的项目管理员。
- 用环境变量：直接登录即可。
- 在管理员能运行 `sfly` 的机器上装**新的** `sfly` 命令行。v0.5.0 的 `sfly` 不认识新接口（旧路径会返回 404 `route_moved`，而且没有登录和凭据命令）。开发机上重新运行 `install.sh --dev` 会顺带把 `sfly` 升到控制面的版本：

  ```text
  (read -rs SFLY_API_TOKEN && export SFLY_API_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --dev)
  ```

  个人令牌在控制台账号菜单的「个人令牌」页签发（或者先 `sfly login`）。然后在管理员机器上登录：

  ```text
  sfly login --server {{SFLY_URL}}
  ```

  输入登录名和密码（不回显）。不登录时也可以在命令行用 `SFLY_API_TOKEN` 环境变量给个人令牌。之后命令行记住的项目默认是 `default`，需要切换用 `sfly project use <项目>` 或 `--project`。

### 给每台旧 Agent 签发凭据

对每台旧 Agent，用**原来的名字**（大小写一致）在 `default` 项目签发：

```text
sfly agent credentials issue "<旧名称>" --project default --token-only
```

- `--project default` 不能省错：Agent 的归属由凭据决定。在别的项目签发会是一台新 Agent，`default` 里的旧记录仍然是离线状态，场景里引用旧名字的节点会找不到它。
- `--token-only` 只把原值 `sfly_agt_…` 写一行到标准输出，方便经管道交给那台机器；原值只出现这一次，库里只有哈希。
- 也可以在控制台 [Agent 管理](/agents) 页面，在对应 Agent 的面板上点「凭据」签发（原值只显示一次）。
- 每台机器的凭据互不相同；同一台可以重复签发（轮换时先签新的、换好后吊销旧的）。

### 每台 Agent 机器上换凭据并升到 0.6.0

**做法一：只改 `agent.env`，靠自动更新升级二进制**（前提是没有设 `SFLY_NO_AUTO_UPDATE`、二进制在 `$SFLY_HOME/bin` 下且目录可写）。

1. 编辑那台机器的 `agent.env`（普通用户 `~/.sfly/agent.env`，`sudo` 安装的是 `/root/.sfly/agent.env`），把 `SFLY_TOKEN=` 那一行改成新凭据；没有这一行就加在末尾。文件里只留一行 `SFLY_TOKEN`，别让旧值留在后面覆盖新值（后出现的行生效）。如果 systemd 单元里另外设了 `SFLY_TOKEN` 环境变量，一起改掉（命令行参数 > 环境变量 > `agent.env`）。
2. 重启：

   ```text
   systemctl --user restart sfly-agent
   ```

   系统级（`sudo` 安装的）用 `sudo systemctl restart sfly-agent`。没有 systemd 的（容器、部分 WSL）停掉前台进程后重新运行 `~/.sfly/bin/sfly-agent`。
3. v0.5.0 的 Agent 连上新控制面，认证通过后因版本不一致保持连接、不接新任务，并自动下载 `0.6.0+beta.1` 的二进制、校验、等手上的任务确认完、替换并重启（旧版本留 `bin/sfly-agent.prev`）。新版用同一个 `SFLY_TOKEN` 重连后恢复接任务。在 Agent 页可以看到版本变成 `0.6.0+beta.1`。

**做法二：重新运行新版安装脚本，同时换凭据和二进制**（任何情况都适用，包括手动装的、设了 `--no-auto-update` 的）：

```text
(read -rs SFLY_TOKEN && export SFLY_TOKEN && curl -fsSL {{SFLY_URL}}/install.sh | sh -s -- --name "<旧名称>")
```

系统级加 `sudo --preserve-env=SFLY_TOKEN`。**一定要显式给出新凭据**：新版 `install.sh` 在没给 `--token`/`SFLY_TOKEN` 时，只要控制面地址相同就会原样沿用 `agent.env` 里已有的 `SFLY_TOKEN`（不检查前缀），旧共享令牌会被写回去，Agent 升到新版后仍被拒绝。

- **低于 0.5.0 的 Agent 连不上也不能自动更新**：被控制面以版本过低拒绝（提示「低于控制面支持的最低版本 0.5.0」）。这类机器直接按做法二手动重跑安装命令。
- 如果 v0.5.0 安装时没有配置 `SFLY_AGENT_TOKEN`（没有共享令牌），旧 Agent 的 `agent.env` 里可能没有 `SFLY_TOKEN` 这一行，做法一里加在末尾即可。
- 旧版用 `--dev` 装、自己用的开发机（名字是 `dev-<系统用户>-<主机>`）：重新运行 `--dev` 会注册新的开发 Agent（名字 `dev-<登录名>-<主机>`），旧共享令牌不沿用；要保留旧名字就按上面的步骤签发并写进 `agent.env`，用 `--dev --name <旧名字>`，见 [安装 Agent](install-agent.md)「开发机」。

### 收尾检查

- 控制台 [Agent 管理](/agents) 或 `sfly agent list`：每台 Agent 都在线、版本是 `0.6.0+beta.1`、最近连接方式是 Agent 凭据；没有「需要手动升级」「没有凭据」的条目。
- `sfly agent credentials list <名称>`：每台恰好一个在用的凭据（共享令牌记录已被启动清理删掉）。
- 脚本和 CI 原来靠昵称的，改成在请求里带令牌：环境变量 `SFLY_API_TOKEN` 给个人令牌，自建项目用项目令牌（`sfly_prj_`）。
- 启用了 `SFLY_TRUST_PROXY`、`SFLY_PUBLIC_GRPC_URL` 的，确认升级后行为符合预期（见 [部署控制面](deploy.md)「升级前检查 `.env`」）。

## 三、破坏性变更

每条写着「要改什么」。区分两类读者：**用控制台和命令行的人**只需要看 CLI、移除的功能、Agent 和项目隔离；**自建页面、脚本、直接调接口的人**还要看 HTTP API 和 API 客户端两小节。

### HTTP API

1. **18 个接口搬到 `/projects/:project/…` 下**（#488、#834、#838、#841、#911）。旧路径仍然注册，但只返回 404、错误码 `route_moved`，消息里写新路径：
   旧路径（方法写在路径后面，表示搬到 `/projects/:project` 之前的位置）：
   - `/agents`（GET）、`/agents/:name/update-now`（POST）、`/runs`（GET）、`/dashboard`（GET）
   - `/packages`（GET、POST）、`/packages/:name`（GET）、`/packages/:name/versions/:version`（GET）、`/packages/:name/versions/:version/nodes/:node`（GET）、`/packages/:name/versions/:version/archive`（GET）
   - `/orchestrations`（GET、POST）
   - `/feishu-bots`（GET、POST）、`/feishu-bots/:name`（PATCH、DELETE）、`/feishu-bots/:name/references`（GET）、`/feishu-bots/:name/test`（POST）

   **要改**：脚本和自建页面把路径加上 `/projects/<项目>/`（已有数据在 `default` 项目）；命令行升级即可。
2. **所有接口都要凭据**（#494、#861、#867）：不带凭据的请求一律 401。公开例外只有系统类只读接口（`/health`、`/sdk/python`、`/simple/`、`/install.sh`、`/client`、`/docs`、`/llms.txt` 等）和账号类的状态、初始化、登录、登出。原来靠写操作带请求头 `x-sfly-nickname`（或请求里填昵称）的做法不再生效：跨域允许的请求头里删掉了它（#1391），改成 `Authorization: Bearer <令牌>`（个人令牌 `sfly_pat_`、项目令牌 `sfly_prj_`、Agent 凭据 `sfly_agt_`）。

   **要改**：自建页面创建客户端时给 `token`（同源页面靠登录 Cookie）；脚本和 CI 设 `SFLY_API_TOKEN`；跨域页面只能用请求头里的令牌，带不了登录 Cookie。
3. **在线编辑者（presence）三条接口删除**（#527）：`/orchestrations/:id/presence`（POST）、`/orchestrations/:id/presence/leave`（POST）、`/orchestrations/:id/presence/events`（GET），没有替代，旧客户端删掉这些调用。
4. **同路径但契约有变**：
   - `PATCH /projects/:project/feishu-bots/:name` 的接口在 API 客户端里改名（见下一小节 #1289）。
   - `RunNotificationTrigger` 去掉 `"always"`（#533）；写 `"always"` 回 400 `invalid_request`，存量「总是」已被迁移改成 `failed_or_cancelled`。
   - `AgentView.dev_packages` 可以为 `null`（未知，旧 Agent 没上报；`[]` 表示确实没有），新增 `dev_packages_reported_at`（#1351、#1355）。
   - 场景文档里 `subflow_entry` 的 `name` 必填（#1000）；保存不带 `name` 回 400 `invalid_document`。存量缺名称的版本已由迁移填成节点 id。
   - 保存含已移除节点（`feishu_notify`、`timer`、`sleep`）或非空 `sticky_notes` 的文档回 400 `invalid_document`（#483、#509、#523）；读出来的历史文档里这些节点仍在（类型 `RemovedNode`），原样存回去之前要先去掉（见 [用 API 客户端做自己的页面](api-client.md)「查询场景和运行」）。
   - 场景版本里 secret 参数写 `default`、普通参数写 `secret_ref` 回 400 `secret_param_default`（#913）；运行预设里 secret 参数只收 `secret_ref`（或 `value`），写 `keep` 回 400 `invalid_preset`（#910）；引用不存在的密钥是警告 `secret_ref_unknown`，被最新版本引用的密钥删除回 409 `secret_in_use`（#902）。
   - 参数名、预设名不能用 `__proto__`（ADR 0034），节点输入输出名不能用 `__proto__`（#998）。
   - `tasks` 的 `error_location`、`runs` 的 `secret_refs`、`late_reports_dropped` 等新字段只增不减；`MetricSummary.first_time`、`last_time`、`MetricBucket.time`、`LogLineView.time`、`TaskProgressView.time` 不再可空，`RunLogLine.task_started_at` 删除，节点异常和重试从关注项的 `anomaly` 挪到按节点的 `node_anomalies`（`FocusAnomalyKind` 只剩 `stale`、`failed`）（#1041、#1369、#1377、#1378）。
   - `/simple/` 包索引只提供公共项目里的 `sfly` 和 `sfly-std`；原来按项目名访问索引的 `SFLY_INDEX_URL` 要去掉或改成控制面下发的值（#856）。
   - 新接口（只增）：账号、用户、项目、项目成员、项目密钥、项目令牌、`/projects/:project/agents/:name/credentials` 等，见 [部署控制面](deploy.md) 和 [用 API 客户端做自己的页面](api-client.md)。
5. **开发包清单不再在 Hello 里上报**（#1215、#1351、#1355，ADR 0038）：这是 Agent 与网关之间的协议，API 客户端只需把 `dev_packages` 当可空处理。

### API 客户端 `@sfly/client`

按「1.0 之前不保证跨版本兼容」的约定，下面是不兼容的变化（客户端包版本是 `0.6.0+beta.1`；从控制面重新安装，见 [用 API 客户端做自己的页面](api-client.md)「安装」）：

1. **`nickname` 选项删除，换成 `token`**（#572、#867）：`createClient({ baseUrl, token })`；不再导出 `Nickname` 类型，改导出 `Token`；`ClientErrorCode` 去掉 `nickname_required`（没有令牌时请求照发、控制面回 401，抛 `ApiError`，`code` 是 `unauthorized`）。旧客户端从跨域页面连新控制面不可用（不发 `Authorization`，请求头 `x-sfly-nickname` 也不在 CORS 允许列表里）。
2. **16 个方法加了必填 `params.project`，路径带 `/projects/:project`**（#834、#838、#841）：`agents.list`、`agents.updateNow`、`packages.list`、`packages.get`、`packages.version`、`packages.nodeType`、`orchestrations.list`、`orchestrations.create`、`runs.list`、`dashboard.get`、`feishuBots.list`、`feishuBots.create`、`feishuBots.references`、`feishuBots.remove`、`feishuBots.test`、`feishuBots.update`。例如 `client.runs.list({ params: { project: "default" }, query: { status: "failed" } })`。
3. **`feishuBots.replaceWebhook` 改名为 `feishuBots.update`**（#1289，请求体 `webhook_url?`、`signature_secret?`）。
4. **场景文档类型**（#483、#509、#523）：删除 `FeishuNotifyNode`、`FeishuNotifyNodeInput`、`FeishuMessageFormat`、`FeishuCardColor`、`TimerNode`、`TimerNodeInput`、`SleepNode`、`SleepNodeInput`、`StickyNote`；`OrchestrationDocumentInput` 改名为 `OrchestrationDocument`（保存用，不含已移除种类），响应类型 `OrchestrationDocument` 改名为 `StoredOrchestrationDocument`（`nodes: StoredNode[]`，含 `RemovedNode`）；响应字段 `document` 的类型跟着变；`OrchestrationDocument.nodes` 变 `OrchestrationNodeInput[]`、`annotations` 变 `AnnotationInput[]`。读到的文档原样存回去前先过滤掉 `RemovedNode`（写法见 [用 API 客户端做自己的页面](api-client.md)「查询场景和运行」）。
5. **删掉的响应字段**：`AttemptView.wake_at`、`RunListActiveNode.wake_at`、`PlatformMetrics.nodes[].wait_ms`（#509）；`RunLogLine.task_started_at`（#1377）。
6. **运行通知枚举**：`RunNotificationTrigger` 去掉 `"always"`（#533）。
7. **子流程入口**：`SubflowEntryNode.name`、`SubflowEntryNodeInput.name` 由可选变必填（#1000）。
8. **预设和 secret**（#910、#913）：`PresetParamInput.keep` 删除，新增 `secret_ref?`；`PresetParamView` 变联合类型（引用参数是 `{ name, secret: true, secret_ref }`，没有 `value`）；`PresetProblemView.reason` 增加 `"secret_value"`；`ParamDeclaration`、`ParamDeclarationInput`、`ParamDeclView` 新增 `secret_ref?`，保存时 secret 参数写 `default` 回 400 `secret_param_default`。
9. **关注项**（#1041）：`FocusAnomalyKind` 只剩 `"stale" | "failed"`，`FocusAnomaly` 删除 `level`、`count`；新增 `RunFocus.node_anomalies`（`NodeAnomaly[]`，`kind` 为 `"log" | "retry"`）。
10. **字段可空或收紧**：`AgentView.dev_packages` 变 `DevPackageView[] | null`（#1351）；`MetricSummary.first_time`、`last_time`、`MetricBucket.time`、`LogLineView.time`、`TaskProgressView.time` 去掉 `null`（#1369、#1377、#1378）。
11. **边界情况**（结构兼容，但类型引用名变了，列出来备查）：`DashboardRunningRun.active_nodes` 的类型名从 `RunListActiveNode[]` 变为 `DashboardActiveNode[]`（多了 `queue_wait`、`queued_at`，#602）；`DashboardRunFailure.error` 由内联对象变为 `ErrorView`（多了 `location`，#513）；`OrchestrationView.project`、`RunView.project` 等只增字段。

### 命令行 `sfly`

1. **身份只由令牌决定**：脚本里 `--nickname` 删除，原来用来传昵称的环境变量也不再读取。交互使用先 `sfly login`（令牌存 `~/.sfly/credentials.json`），脚本和 CI 设 `SFLY_API_TOKEN`；命令行不读 `SFLY_TOKEN`（那是 Agent 凭据）。
2. **`--project` 成为平台命令的公共选项**（#940、#499）：按 `--project` > 环境变量 `SFLY_PROJECT` > 登录时记下的项目 > `default` 取项目。`sfly debug`、`sfly skill update` 原来的节点包目录选项 `--project` 改名为 `--package-dir`；再传 `--project <目录>` 会报错（退出码 2）并提示改名。`sfly build`、`sfly dev` 的位置参数改名 `<package_dir>`（照旧可不传）。
3. **退出码**：新增 `4`（`scenario check`、`scenario push --strict`、`scenario edit --dry-run` 有警告但跑通时）、`5`（`agent register-dev` 未登录）、`6`（`register-dev` 名字已被占用）。按「非 0 即失败」判断警告的脚本要单独判断 `4`。
4. **新增命令**：`sfly login`、`sfly logout`、`sfly project list` 和 `sfly project use`、`sfly secret list`、`sfly secret set` 和 `sfly secret delete`、`sfly agent show` 和 `sfly agent deregister`、`sfly agent credentials issue`、`list` 和 `revoke`、`sfly agent register-dev` 和 `sfly agent revoke-dev`、`sfly scenario check`、`diff` 和 `edit`、`sfly run actions` 和 `sfly run metrics`；`sfly run start --secret <参数=密钥名>`；`sfly api` 加 `--project`、`--describe`。`sfly run show --outputs` 遇到特别大的输出时只给大小和 `outputs_omitted_bytes`（要和命令行一起升级）。
5. **`install.sh`**：`--token` 只应给 Agent 凭据（`sfly_agt_` 开头；脚本本身不检查前缀，是控制面只接受 Agent 凭据，给别的值会在 Agent 连接时被拒）；`--dev` 不给 `--name` 时用登录状态注册开发 Agent（名字 `dev-<登录名>-<主机>`），这时不能同时给 `--token`/`SFLY_TOKEN`；`--dev` 重新运行时只沿用 `agent.env` 里控制面地址相同、名字是 `dev-*` 的 `sfly_agt_` 凭据（旧共享令牌不沿用；通用的 `--name` 路径见「二、升级顺序与凭据」的做法二，会沿用任何已存的 `SFLY_TOKEN`，要显式给新凭据）。
6. **`sfly debug`/`cli` 的本地节点计划**：不再接受已移除的节点和顶层 `sticky_notes`、含 `__proto__` 的参数名，本地校验报错。

### 环境变量和启动检查

1. **删除 / 不再支持**：`SFLY_AGENT_TOKEN`（非空直接拒绝启动；启动时删掉库里 `kind='shared'` 的旧共享令牌记录，#848）；命令行/SDK 的昵称环境变量删除（#494）。
2. **新增（控制面）**：`SFLY_ADMIN_LOGIN`、`SFLY_ADMIN_PASSWORD`、`SFLY_ADMIN_DISPLAY_NAME`、`SFLY_TRUST_PROXY`、`SFLY_LOGIN_IDLE_HOURS`、`SFLY_BACKGROUND_MIN_INTERVAL_SECONDS`、`SFLY_RUN_INPUT_LIMIT_MB`、`SFLY_RUN_OUTPUT_LIMIT_MB`、`SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE`、`SFLY_AGENT_MAX_PREHANDSHAKE`、`SFLY_DEV_ORIGINS`、`SFLY_PERF_EVENT_LOOP_PORT`（后两个生产勿设）。SDK/命令行新增 `SFLY_API_TOKEN`、`SFLY_PROJECT`、`SFLY_TOKEN`、`SFLY_TASK_TOKEN` 等。
3. **compose 开始传进容器的变量**：除了上面「升级前检查 `.env`」提到的六个，还有 `SFLY_PUBLIC_GRPC_URL`、`SFLY_TRUST_PROXY`、`SFLY_AGENT_MAX_PREHANDSHAKE`、`SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE`、`SFLY_BACKGROUND_MIN_INTERVAL_SECONDS`。`.env` 里写着的值升级后开始生效，写错会让控制面启动失败。
4. **启动时校验变严**：数字类写 `Infinity`、`1e400`、`0x1E` 等现在启动失败；地址类必须带协议；`DATABASE_URL` 空串不再读 `PG*`；`SFLY_DATA_DIR` 要绝对路径且启动时试写；`SFLY_HTTP_HOST`、`SFLY_GRPC_HOST` 空串只监听 IPv4 `0.0.0.0`（要双栈写 `::`）；端口空串用默认端口。详见 [部署控制面](deploy.md)「升级前检查 `.env`」。
5. **`secrets.key`**：新版第一次启动生成并登记指纹；之后库里有加密数据而钥匙文件丢失、被换或权限过宽时拒绝启动。要和数据库分开备份（#505）。

### 移除的功能和节点

1. **飞书通知节点 `feishu_notify` 移除**（#483，ADR 0028）：改成在节点代码里调用 `ctx.notify(...)`，或场景设置里的「运行通知」。场景里用到这个节点的要在升级前改掉；升级后保存会 400 `invalid_document`，历史版本和运行仍可读（显示「已移除的节点类型」）。
2. **定时节点 `timer`、Sleep 节点 `sleep` 移除**（#509，ADR 0028）：用节点代码等待到那个时刻，或拆成两次运行。升级时处于等待中的这类任务启动后以 `config_error` 失败；升级前开始、还没走到它的运行走到时也 `config_error`。
3. **便签 `sticky_notes` 移除**（#523）：升级前把要留的内容导出（`sfly scenario pull --version`，或接口读版本），写进节点备注或注释框备注。读取时丢掉，保存有内容的数组被拒。
4. **在线编辑者（presence）移除**（#527）：控制台不再显示谁在线编辑；自建客户端删掉三条接口调用。
5. **运行通知的「总是」移除**（#533）：触发条件只剩 `failed`、`failed_or_cancelled`；成功运行想通知，在场景末尾用 `ctx.notify`。存量的「总是」已被迁移改写，成功通知不再发。
6. **标准节点包 `sfly-std` 0.4.0 只剩三个节点**（#575，ADR 0030）：v0.5.0 带的 0.3.0 有 17 个节点，0.4.0 只保留 `shell`、`start_process`、`stop_process`，其余十四个节点（系统监控、进程监控、等待端口或文件或日志、跟踪日志、收集产物、拉取文件、监视文件、HTTP 请求，以及四种断言）全部删掉，完整清单和替换办法见 [标准节点](standard-nodes.md)「从 0.3.0 升级」。用到被删节点的场景要先改用对应的 `sfly_std` 辅助函数（如 `resources.monitor_system`、`waiting.wait_for_port`、`logs.wait_for_log_line`）。同一个 Agent 的共享 venv 只能有一个 sfly-std 版本，0.3.0 和 0.4.0 不能共存：依赖 sfly-std 的节点包要把 `requires` 调到 `>=0.4.0` 并改代码。
7. **节点包的其他变化**：未声明的节点输入在调用前就报 `config_error`（#426）；产物预览改为 sandbox iframe（#460）；容量和上限变严（节点输入总量、场景文档大小、深嵌套请求体 400、日志行超过 64 KiB 拆分等，#1171、#1200、#1385）。

### secret 参数改成项目密钥引用

- **项目密钥**（#902）：在项目里加密存放（用数据目录的 `secrets.key`），值只写不读；命令 `sfly secret list`、`sfly secret set`、`sfly secret delete`，控制台项目设置里的「密钥」页。
- **场景版本**（#913）：secret 参数不能写 `default`，默认值写 `secret_ref: <密钥名>`；引用不存在的密钥是警告 `secret_ref_unknown`。升级时启动迁移把存量版本里的 secret 默认值搬成了项目密钥（名字「场景名-参数」，见第一节），可以用 `sfly secret set` 或密钥页改名、合并。
- **运行预设**（#910）：secret 参数只存 `secret_refs`（参数名 → 密钥名），视图里只给密钥名、不给值；去掉了 `keep`。升级时启动迁移把存量预设里的 secret 值搬成了项目密钥（名字「场景名-预设名-参数」），自动起的名字可以在密钥页改。原来填普通值、后来参数改成 secret 的预设会失效，要重填成密钥引用（见 [运行场景](run-scenario.md)「失效的运行预设」）。
- **触发**：用 `secret_refs`（命令行 `sfly run start --secret <参数=密钥名>`）代替在请求里传 secret 的值；运行只记引用，重试和子流程重新解析当时的密钥值。secret 值的大小上限是 1048576 个 UTF-16 码元；写入时打码，另存加密副本（#505）。
- **升级前的历史运行**：由后台任务分批打码改写（第一节），进度看 `GET /admin/secret-migration`。

### Agent、节点包、飞书机器人和项目的隔离

1. **按项目隔离，所有已有数据都在 `default` 项目**（#502、#512）：升级时 `default` 和 `public` 两个项目自动建好；场景、运行、Agent、飞书机器人、节点包记录都归 `default`，标准包 `sfly-std` 归 `public`（#856）。公共项目只有平台管理员能写。
2. **节点包归档路径改变**（#920）：从 `packages/<名>/<版本>.sflypkg` 变为 `packages/<项目>/<名>/<版本>.sflypkg`，启动时自动搬（失败拒绝启动，见第一节）。备份、同步脚本要按新路径改；按 `(name, version)` 直接写 `node_packages` 的脚本要加 `project_id`。
3. **Agent 按项目唯一**（#928）：一台 Agent 只属于一个项目（由凭据决定）；一台机器要给两个项目用，要装两台 Agent（不同系统用户和 `--listen-port`，见 [安装 Agent](install-agent.md)「一台机器给两个项目用」）。`agents` 主键变成 `(project_id, name)`。
4. **飞书机器人按项目隔离**（#922、#925、#1289）：主键变成 `(project_id, name)`，Webhook 地址加密存放（启动迁移，见第一节）；新增签名校验 secret。`feishu_messages` 按运行、同名机器人、`default` 的顺序回填 `project_id`。
5. **名称规则**（#918、#936、#1276）：项目内的 Agent、机器人、密钥、令牌名称不能是 `.`、`..`、含不可见字符、首尾空白或引号，最多 64 个字符。升级前已有的不合规名字（Agent 等）读得出来，新签发时按新规则校验。
6. **节点包发布**：`sfly publish` 要「发布」范围；发布到公共项目用 `--project public`，要平台管理员本人凭据。按名字取包先找本项目再找公共项目，普通项目之间可以同名。

### SDK 0.6.0（节点包开发）

- 节点类型可以设 `timeout` 默认超时（[SDK 参考](sdk-reference.md) 的 `timeout`）；用到它的节点包 `requires-sdk >=0.6.0`，旧控制面严格检查元信息时会拒收，要先升控制面。
- `ctx.artifacts.limit_bytes` 和 `ArtifactLimitExceeded`；`${{ run.state }}` 和 `RunState`；`sfly.context.cancelled_error(消息)` 改为 `raise sfly.Cancelled(消息)`；`node_type` 的 `description` 元信息旧控制面会拒收。
- `requires_sdk` 默认 `>=<构建它的 SDK 版本>`（[发布](publish.md)）；测试版构建出来的是 `>=0.6.0+beta.1`，比较时只看 `+` 之前的基础版本 `0.6.0`，在 0.6.0 系列的控制面上都满足。

## 四、测试版和正式版的差异

- **测试版是 `dev` 分支上的全部改动**，以 `X.Y.Z+beta.N` 为版本号（这次是 `0.6.0+beta.1`，tag `v0.6.0+beta.1`）：控制面镜像标签写成 `0.6.0-beta.1`（docker tag 不能含 `+`），只有这一个标签、没有 `X.Y` 浮动标签；Agent、SDK wheel、API 客户端安装包的文件名和 URL 里保留 `+`（如 `sfly-0.6.0+beta.1-py3-none-any.whl`、`sfly-agent-0.6.0+beta.1-x86_64-unknown-linux-musl.tar.gz`）。GitHub Release 标为 prerelease，不占 Latest。
- **正式版以之后发布的 `v0.6.0` 为准**：Release 说明从上一个稳定版 `v0.5.0` 起算，正式版可能再包含测试版之后的新改动，也可能修掉测试版里的问题；正式版的变更以 `v0.6.0` 的 Release 说明为准。从测试版升到正式版时，同一份迁移不会重跑（已执行过的按时间戳跳过），启动迁移和日志与这次相同。
- 测试版的控制面、Agent、SDK 仍必须用同一个版本号（含 `+beta.N`）：控制面只给版本相同的 Agent 派任务，SDK 运行时按版本精确匹配。从测试版换到正式版时，Agent 会走同样的版本不一致→自动更新流程。
- 正式版只从 `main` 发布；测试版从 `dev` 发布，发布步骤见仓库的 `docs/agents/branching-and-release.md`「测试版发布」。
