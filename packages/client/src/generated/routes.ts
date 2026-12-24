// 由 HTTP 契约（packages/schema/src/http）生成，不要手改：pnpm gen。

import type { Download, Endpoint, RouteTable, Stream } from "../route.js";
import type {
	ActionChunk,
	ActionPage,
	ActionPageQuery,
	ActionSummaryView,
	AgentNameText,
	AgentView,
	ArtifactView,
	ChainParamsView,
	CheckedWarningView,
	CopiedOrchestrationView,
	DashboardView,
	DocumentDiffView,
	EditOperations,
	FeishuBotScenario,
	FeishuBotView,
	FeishuSignatureSecret,
	FeishuTestResult,
	FeishuWebhookUrl,
	FocusEditView,
	FocusItemInput,
	FocusItemView,
	ImportedAgentCredential,
	ListOrchestrationsQuery,
	LogChunk,
	LogPage,
	LogPageQuery,
	MetricIncrement,
	MetricSeries,
	MetricSeriesQuery,
	NewFeishuBotName,
	NodeName,
	NodeTypeView,
	OrchestrationDocument,
	OrchestrationHeadView,
	OrchestrationSummary,
	OrchestrationVersionView,
	OrchestrationView,
	PackageName,
	PackageSummary,
	PackageVersionView,
	ParamDeclView,
	PlatformMetrics,
	PlatformMetricsQuery,
	PreflightAgent,
	PreflightProblem,
	PresetChanges,
	PresetDescription,
	PresetName,
	PresetParamInput,
	PresetView,
	ProgressEvent,
	ProjectIdText,
	ProjectParams,
	RejectedAgentView,
	RunActionSummaries,
	RunFocus,
	RunFocusQuery,
	RunListItem,
	RunListQuery,
	RunLogChunk,
	RunLogFileProblemsEvent,
	RunLogNodesParam,
	RunLogPage,
	RunLogPageQuery,
	RunLogScopeQuery,
	RunMetricCatalog,
	RunMetricSummary,
	RunNotificationChanges,
	RunNotificationSettings,
	RunReport,
	RunSummary,
	RunView,
	RunningTaskView,
	SavedVersionView,
	SecretView,
	StoredOrchestrationDocument,
	TaskIoView,
	TaskLogFileProblemEvent,
	Timestamp,
	VersionCheckView,
	VersionSummaryView,
} from "./types.js";

export interface Api {
	actions: {
		/**
		 * `GET /tasks/:id/actions/summary`
		 *
		 * 一个任务（一次尝试）的动作摘要；没有记录过动作的任务返回各项为空的摘要，任务不存在时 404。
		 */
		summary: Endpoint<
			{
				params: {
					id: string;
				};
			},
			ActionSummaryView
		>;
		/**
		 * `GET /runs/:id/actions/summary`
		 *
		 * 一次运行里各任务的动作摘要，一次读出（查询次数与任务数无关），`sfly run actions` 用它代替逐个任务的
		 * `GET /tasks/:id/actions/summary`。只列记录过动作的任务；名称、字段和失败原因按这次运行此刻的 secret 值打码
		 * （和运行摘要的 `failed_actions` 同一个函数）。运行不存在时 404。
		 */
		runSummary: Endpoint<
			{
				params: {
					id: string;
				};
			},
			RunActionSummaries
		>;
		/**
		 * `GET /tasks/:id/actions`
		 *
		 * 一个任务（一次尝试）的明细，按开始时间从新到旧分页，可以按名称、只看失败筛选；返回落在这一页范围里的只计数的段。
		 * 任务不存在时 404，游标不是之前返回的 `before` 时 400。
		 */
		page: Endpoint<
			{
				params: {
					id: string;
				};
				query?: ActionPageQuery;
			},
			ActionPage
		>;
		/**
		 * `GET /tasks/:id/actions/events`
		 *
		 * 摘要和明细的实时推送（SSE）。`after` 用分页返回的 `rev`；断线重连时按 `Last-Event-ID` 请求头接上
		 * （与 `after` 取较大者，API 客户端的订阅自动带上），不重复也不遗漏。
		 *
		 * - `summary`：连上时先发一份，之后每存下一份新的摘要发一份；任务结束时再发一份（正在做的动作为空）。
		 * - `actions`：`after` 之后写入或结束的明细，之后每写入一批推送一批；任务结束时推送记为未结束的那些。
		 *
		 * 事件 ID 是推送到的修订号。运行已过保留期时只发摘要。任务不存在时 404。
		 */
		events: Stream<
			{
				params: {
					id: string;
				};
				query?: {
					/** 已经读到的修订号（明细分页响应里的 `rev`）：只推送它之后的写入。 */
					after?: number;
				};
			},
			{
				summary: ActionSummaryView;
				actions: ActionChunk;
			}
		>;
	};
	agents: {
		/**
		 * `GET /projects/:project/agents`
		 *
		 * 全部注册过的 Agent，按名称排序。
		 */
		list: Endpoint<
			{
				params: ProjectParams;
			},
			{
				agents: AgentView[];
				/** 控制面版本，也就是 Agent 的目标版本。 */
				control_plane_version: string;
				/** 控制面最低支持的 Agent 版本（上一个 Release，#436）：更旧的 Agent 握手时被拒绝。 */
				min_agent_version: string;
				/** 版本太旧、握手被拒绝的 Agent，按名称排序。 */
				rejected_agents: RejectedAgentView[];
			}
		>;
		/**
		 * `GET /projects/:project/agents/:name`
		 *
		 * 一台 Agent 的详情：和列表里的一项相同，含最近一次主机快照（#287）。
		 * 没有这台 Agent 404 `not_found`。
		 */
		get: Endpoint<
			{
				params: {
					project: string;
					/** Agent 名称。 */
					name: string;
				};
			},
			AgentView
		>;
		/**
		 * `POST /projects/:project/agents/:name/update-now`
		 *
		 * 立即更新（ADR 0014）：让正在更新（下载中或等待任务结束）的在线 Agent 不再等手上的任务跑完。这些任务立即以 agent_lost 失败、按重试配置重新排队
		 * （Agent 更新后重新连上再派发），Agent 按取消流程终止它们后立即替换自己。返回被终止的任务。
		 * Agent 不存在 404 `not_found`；不在线 409 `agent_offline`；版本一致 409 `version_matches`；
		 * 上报了需要手动升级 409 `manual_upgrade_required`（它不会自更新，终止任务没有意义）；
		 * 不在更新流程中（更新失败、正在替换、没有上报更新状态的旧 Agent）409 `not_updating`。
		 */
		updateNow: Endpoint<
			{
				params: {
					project: string;
					/** Agent 名称。 */
					name: string;
				};
			},
			{
				/** 被终止的任务：它们以 agent_lost 失败，按重试配置重新排队。 */
				terminated_tasks: RunningTaskView[];
			}
		>;
		/**
		 * `POST /projects/:project/agents/:name/credentials/import`
		 *
		 * 为「项目 + Agent 名字」导入预生成的 Agent 凭据哈希（只接收 `prefix` 与 `token_hash`，绝不接收明文 `token`）。
		 * 要「管理」范围（项目管理员）。
		 * - `token_hash` 尚未存在：写入新凭据，返回 201 `{ credential, created: true }`。
		 * - `token_hash` 已存在且属于同一项目、同一 Agent、`kind === "agent"`、`prefix` 一致且未吊销：
		 *   幂等返回 200 `{ credential, created: false }`。
		 * - `token_hash` 属于其他项目或 Agent、`prefix` 不一致、不是 `agent` 凭据或已被吊销：
		 *   返回 409 `credential_conflict`（绝不复活已吊销凭据或跨 Agent / 项目抢占）。
		 */
		importCredential: Endpoint<
			{
				params: {
					project: string;
					/** Agent 名称。 */
					name: AgentNameText;
				};
				body: {
					/** 展示用前缀（`sfly_agt_` 加原值随机段前 4 位小写十六进制，共 13 字符）。 */
					prefix: string;
					/** 凭据原值的 SHA-256 十六进制哈希（64 位小写，绝不接收明文）。 */
					token_hash: string;
				};
			},
			ImportedAgentCredential
		>;
	};
	artifacts: {
		/**
		 * `GET /tasks/:id/artifacts`
		 *
		 * 一个任务的产物；运行已超过保留期被清理时 expired 为 true、列表为空。
		 */
		list: Endpoint<
			{
				params: {
					id: string;
				};
			},
			{
				task_id: string;
				artifacts: ArtifactView[];
				/** 已过保留期：数据已被清理。 */
				expired: boolean;
			}
		>;
		/**
		 * `GET /tasks/:id/artifacts/*`
		 *
		 * 下载一个产物（attachment）；运行已过保留期被清理时 410 `expired`。
		 */
		download: Download<
			{
				params: {
					/** 任务 id。 */
					id: string;
					/** 产物的名称（上传时的路径，可以带 `/` 分隔的目录）。 */
					"*": string;
				};
			}
		>;
		/**
		 * `GET /tasks/:id/artifact-preview/*`
		 *
		 * 预览一个产物（inline）：按**内容**认类型（扩展名只是提示），只返回 `ARTIFACT_PREVIEW_CONTENT_TYPES`
		 * 里的几种；文本超过上限时在服务端截断到完整的字符（`ARTIFACT_SIZE_HEADER` 是完整大小，
		 * `ARTIFACT_TRUNCATED_HEADER` 说明是否截断）。不可预览的（其他二进制、超过上限的图片、
		 * 超过文本上限的 HTML）415 `not_previewable`，提示下载；运行已过保留期被清理时 410 `expired`。
		 *
		 * `text/html` 只在这个端点上、只以内联的方式给出，响应带沙箱 CSP（`sandbox allow-scripts`，
		 * 不给 `allow-same-origin`）和 `nosniff`：节点生成的页面不可信，不能借打开它的人的登录态调平台接口。
		 * 超过文本上限的 HTML 不截断（截一半的页面没有意义），直接 415 提示下载。
		 */
		preview: Download<
			{
				params: {
					/** 任务 id。 */
					id: string;
					/** 产物的名称（上传时的路径，可以带 `/` 分隔的目录）。 */
					"*": string;
				};
			}
		>;
	};
	dashboard: {
		/**
		 * `GET /projects/:project/dashboard`
		 *
		 * 控制台统计（最近 24 小时）。
		 */
		get: Endpoint<
			{
				params: ProjectParams;
			},
			DashboardView
		>;
	};
	feishuBots: {
		/**
		 * `GET /projects/:project/feishu-bots`
		 *
		 * 项目里的全部飞书机器人，按名称排序。
		 */
		list: Endpoint<
			{
				params: ProjectParams;
			},
			{
				bots: FeishuBotView[];
			}
		>;
		/**
		 * `POST /projects/:project/feishu-bots`
		 *
		 * 登记一个飞书机器人（201）。这个项目里已有同名的机器人时 409 `name_taken`（别的项目里有同名的不影响）。
		 */
		create: Endpoint<
			{
				params: ProjectParams;
				body: {
					/** 机器人名称：在项目内唯一（别的项目里可以有同名的），创建后不能改。 */
					name: NewFeishuBotName;
					/** 飞书自定义机器人的 Webhook 地址（相当于一个凭据，响应里是打码的）。 */
					webhook_url: FeishuWebhookUrl;
					/**
					 * 机器人开了「签名校验」时登记的签名密钥（相当于一个凭据，响应里只返回有没有设置过）。
					 * 不填就是不开启：发请求时不带时间戳和签名。
					 */
					signature_secret?: FeishuSignatureSecret;
				};
			},
			FeishuBotView
		>;
		/**
		 * `PATCH /projects/:project/feishu-bots/:name`
		 *
		 * 修改机器人的凭据：替换 Webhook 地址、换成新的签名密钥，至少给一项；没给的沿用原值（只改签名密钥时不用重填看不到的地址）。
		 * 名称创建后不能修改：请求里带 `name` 返回 400 `name_immutable`。机器人不存在 404 `not_found`。
		 */
		update: Endpoint<
			{
				params: {
					project: string;
					/** 机器人名称（登记时起的，创建后不能改）。 */
					name: string;
				};
				body: {
					/** 新的 Webhook 地址（相当于一个凭据，响应里是打码的）；不填沿用原值。 */
					webhook_url?: FeishuWebhookUrl;
					/** 新的签名密钥（相当于一个凭据，响应里只返回有没有设置过）；不填沿用原值。 */
					signature_secret?: FeishuSignatureSecret;
				};
			},
			FeishuBotView
		>;
		/**
		 * `GET /projects/:project/feishu-bots/:name/references`
		 *
		 * 引用这个机器人的场景（删除之前列出，删除不受它影响）：最新场景版本里「飞书机器人」类型的输入的常量值，
		 * 以及场景设置里的运行通知，按场景名排序；已归档的场景不列。
		 * 机器人不存在 404 `not_found`。
		 */
		references: Endpoint<
			{
				params: {
					project: string;
					/** 机器人名称（登记时起的，创建后不能改）。 */
					name: string;
				};
			},
			{
				/** 引用这个机器人的场景（最新版本里的飞书通知节点、「飞书机器人」类型的输入，以及运行通知设置），按场景名排序。 */
				scenarios: FeishuBotScenario[];
			}
		>;
		/**
		 * `DELETE /projects/:project/feishu-bots/:name`
		 *
		 * 删除（204）。机器人不存在 404 `not_found`。
		 */
		remove: Endpoint<
			{
				params: {
					project: string;
					/** 机器人名称（登记时起的，创建后不能改）。 */
					name: string;
				};
			},
			void
		>;
		/**
		 * `POST /projects/:project/feishu-bots/:name/test`
		 *
		 * 发送测试消息：不经过发送队列，直接同步向 Webhook 地址发一条固定文本（单次超时 10 秒），
		 * 把飞书的结果翻译成中文返回。机器人不存在 404 `not_found`。
		 */
		test: Endpoint<
			{
				params: {
					project: string;
					/** 机器人名称（登记时起的，创建后不能改）。 */
					name: string;
				};
			},
			FeishuTestResult
		>;
	};
	logs: {
		/**
		 * `GET /tasks/:id/logs`
		 *
		 * 按字节偏移分页读取一个任务的日志（服务端按级别、来源筛选）。
		 */
		page: Endpoint<
			{
				params: {
					id: string;
				};
				query?: LogPageQuery;
			},
			LogPage
		>;
		/**
		 * `GET /tasks/:id/logs/events`
		 *
		 * 日志的实时推送（SSE）：事件 `logs` 是新写入的一批行，`after_seq` 是已经读到的最大序号
		 * （从分页的 last_seq 接上，断线重连时按 `Last-Event-ID` 请求头续传）。连上时如果这个任务的日志文件有问题
		 * （`LogFileProblem`），先发一条事件 `file_problem`（内容同分页的字段），之后不再发（连着期间文件才出问题的不报）；
		 * 不认识这个事件的客户端忽略它即可（#721）。
		 */
		events: Stream<
			{
				params: {
					id: string;
				};
				query?: {
					/** 已经读到的最大序号（分页响应的 `last_seq`）：只推送它之后写入的行。 */
					after_seq?: string;
				};
			},
			{
				logs: LogChunk;
				file_problem: TaskLogFileProblemEvent;
			}
		>;
		/**
		 * `GET /tasks/:id/logs/download`
		 *
		 * 下载原始日志（JSONL，只含请求时已写入的内容）；运行已过保留期时 410 `expired`（说明是「保留期清理」）；有行写入过的任务日志文件
		 * 不见了或者比数据库记的短（被删除、截短，主机掉电，数据库和数据目录分开恢复）时同样 410 `expired`，错误的 `details` 是
		 * `{ tasks: [{ task_id, node_id, attempt, reason: "missing" | "short" }], total }`（#669）；下载进行中文件被截短时响应已经开始，
		 * 连接被断开：直连或者代理用 HTTP/1.1 时客户端看得出没下完，代理用 HTTP/1.0 连控制面时传输层看不出来（见用户文档「部署控制面」的「反向代理」），
		 * 所以 200 的响应带头 `LOG_EXPECT_HEADER`，客户端读完核对。
		 */
		download: Download<
			{
				params: {
					id: string;
				};
			}
		>;
		/**
		 * `GET /runs/:id/logs`
		 *
		 * 一次运行全部任务的日志合并分页读取（最新一页，或用游标往前翻、往后接续）；运行不存在时 404。
		 */
		runPage: Endpoint<
			{
				params: {
					id: string;
				};
				query?: RunLogPageQuery;
			},
			RunLogPage
		>;
		/**
		 * `GET /runs/:id/logs/download`
		 *
		 * 下载一次运行（范围内）合并后的日志：JSONL，每行是 `RunLogDownloadRow`，顺序与合并视图相同，
		 * 只含请求时已写入的内容，不受级别筛选影响；运行已过保留期时 410 `expired`（说明是「保留期清理」），运行不存在时 404；范围内有任务的
		 * 日志文件不见了或者比数据库记的短时同样 410 `expired`，错误的 `details` 同上（列出是哪几个任务）；下载进行中出现这种情况时响应
		 * 已经开始，连接被断开（#669；看不看得出没下完同上）。
		 */
		runDownload: Download<
			{
				params: {
					id: string;
				};
				query?: RunLogScopeQuery;
			}
		>;
		/**
		 * `GET /runs/:id/logs/events`
		 *
		 * 按运行的实时推送（SSE，#225）：范围（`nodes`）内全部任务新写入的行，包括订阅之后才开始的任务和尝试，
		 * 只推送 `level` 里的级别；范围和级别要与读历史时相同。`after` 用最新一页的 `live_after`。
		 *
		 * - `logs`：一批新行；事件 ID 是推送到的位置（不透明），断线重连时经 `Last-Event-ID` 请求头带回
		 *   （API 客户端的订阅自动带上），控制面只补发之后的行，不重复也不遗漏。
		 * - `reload`：要补发的行太多（超过浏览器保留的 5000 行），不逐行补发：从最新一页重新读，再用新的 `live_after` 连接。
		 *
		 * 连上时如果范围内有任务的日志文件有问题（`LogFileProblem`），先发一条事件 `file_problems`（内容同分页的字段），之后不再发；
		 * 不认识这个事件的客户端忽略它即可（#721）。
		 *
		 * 运行不存在时 404，`after` 不是 `live_after` 或事件 ID 时 400。
		 */
		runEvents: Stream<
			{
				params: {
					id: string;
				};
				query?: {
					/** 实时流的起点：最新一页的 `live_after`，断线重连时是上一个事件的 ID。 */
					after?: string;
					/** 只看这些节点的日志，写法 `链路实例 ID:节点 ID,节点 ID;…`；不给是全部节点，给空字符串是没有节点。 */
					nodes?: RunLogNodesParam;
					/** 只要这些级别的日志，逗号分隔（例如 `warn,error`）；不给是全部级别。 */
					level?: string;
				};
			},
			{
				logs: RunLogChunk;
				reload: Record<string, never>;
				file_problems: RunLogFileProblemsEvent;
			}
		>;
	};
	metrics: {
		/**
		 * `GET /runs/:id/metrics/summary`
		 *
		 * 运行的指标摘要：每个有指标数据的任务（每次尝试）每个指标的点数、最小、最大、平均、最新值、首尾时间，
		 * 以及截断标记。只包含已经写库的点（当前段约每 10 秒写一次，任务结束时立即写入）。
		 */
		summary: Endpoint<
			{
				params: {
					id: string;
				};
			},
			RunMetricSummary
		>;
		/**
		 * `GET /runs/:id/metrics`
		 *
		 * 运行的指标目录：每个包节点的指标声明、图表定义（含默认图表）、主指标，以及每次尝试的摘要和截断标记。
		 */
		catalog: Endpoint<
			{
				params: {
					id: string;
				};
			},
			RunMetricCatalog
		>;
		/**
		 * `GET /runs/:id/metrics/series`
		 *
		 * 一个节点（默认最新一次尝试）的指标按目标点数降采样，含尚未写库的点。节点不存在时 404。
		 * 实时增量在运行事件流上（`metrics` 事件，`MetricIncrement`）。
		 */
		series: Endpoint<
			{
				params: {
					id: string;
				};
				query: MetricSeriesQuery;
			},
			MetricSeries
		>;
		/**
		 * `GET /runs/:id/metrics/platform`
		 *
		 * 平台自带图表，由任务记录推导。
		 */
		platform: Endpoint<
			{
				params: {
					id: string;
				};
				query?: PlatformMetricsQuery;
			},
			PlatformMetrics
		>;
	};
	orchestrations: {
		/**
		 * `GET /projects/:project/orchestrations`
		 *
		 * 场景列表，按新建时间从新到旧；archived_count 是已归档场景的总数（不受其他筛选影响）。
		 */
		list: Endpoint<
			{
				params: ProjectParams;
				query?: ListOrchestrationsQuery;
			},
			{
				orchestrations: OrchestrationSummary[];
				/** 已归档场景的总数（不受其他筛选影响）。 */
				archived_count: number;
			}
		>;
		/**
		 * `GET /orchestrations/:id`
		 *
		 * 单个场景（名称、说明、最新版本号、归档时间、运行通知设置、关注项）。
		 */
		get: Endpoint<
			{
				params: {
					id: string;
				};
			},
			OrchestrationView
		>;
		/**
		 * `GET /orchestrations/:id/head`
		 *
		 * 编辑起点：最新版本的内容（secret 参数的默认值是 `secret_ref`，读取不打码，见文件开头）。
		 */
		head: Endpoint<
			{
				params: {
					id: string;
				};
			},
			OrchestrationHeadView
		>;
		/**
		 * `POST /orchestrations/:id/versions`
		 *
		 * 保存（追加）一个版本，返回 201。base_version 是编辑起点的版本号，
		 * 不是最新版本时返回 409 `version_conflict`（details 见 VersionConflictDetails）。
		 * 请求体不符合契约时用更具体的错误码：缺 base_version 返回 400 `base_version_required`，
		 * 其余（文档不合法、base_version 不是非负整数）返回 400 `invalid_document`；文档里有已移除种类的节点（ADR 0028）时，
		 * 错误信息写明哪些节点、怎么替换。场景文档有大小上限，超过时 400 `invalid_document`。
		 *
		 * **名字过名字的那张表**（#714）：节点的显示名称、子流程的名称、注释框的标题，这次新写的或改了的（和上一个版本里同一个节点、注释框的
		 * 同一项不一样的）不能有控制字符、双向文字的控制字符和零宽空格这类看不见的字符，不合格时 400 `invalid_document`，写明是哪一项、第几个
		 * 字符；和上一个版本一样的旧名字照样带过去。检查（`check`）和局部编辑（`edit`）同样。恢复旧版本、复制场景不查。
		 *
		 * **secret 参数不能写 `default`**（#503，ADR 0034）：默认值只能引用项目密钥（`secret_ref`）。secret 参数写了 `default`、普通参数写了
		 * `secret_ref`、密钥名不合规则时返回 400 `secret_param_default`，什么都不保存，details 是 SecretDefaultProblem 的列表。
		 * 先检查 base_version：编辑起点过期时照常返回 409。
		 *
		 * 响应里的 `warnings` 只提示，不阻止保存。除了文档本身的静态检查，原来可用、对照新版本会失效的运行预设
		 * （GLOSSARY「失效的运行预设」）各有一条，`code` 是 `preset_invalidated`，没有 `node_id`，`message` 写明预设名和原因；
		 * 原来就已失效的预设不重复警告。另有 `secret_ref_unknown`：secret 参数的默认值引用了项目里没有的密钥（触发前的预检里是阻断项）。
		 *
		 * **`invalid_document` 的 details**：zod issue 的格式，`path` 从请求的根算起（`body.document.nodes.0.params.0.name`），请求校验和保存时
		 * 的检查（名字、参数名 `__proto__`）都是这样。局部编辑、恢复、复制里文档是控制面得出的，`path` 从 `document` 起算（#921）。
		 *
		 * **几种问题同时有时先报哪个**（和检查相同，#921）：请求不符合契约的 400 最先；然后依次是 409 `version_conflict`、
		 * 400 `secret_param_default`、400 `invalid_document`（名字、参数名 `__proto__`），最后才是 strict 时的 400 `strict_warnings`。
		 */
		saveVersion: Endpoint<
			{
				params: {
					id: string;
				};
				body: {
					/** 场景文档：入口、节点、连线、锁定的节点包版本等（格式见 sfly-platform skill 和 orchestration-document 的 JSON Schema）。 */
					document: OrchestrationDocument;
					/** 编辑起点的版本号（0 是还没有版本）；不是最新版本时 409 `version_conflict`。 */
					base_version: number;
					/**
					 * true：这次改动新带进来了警告（改动之前就有的不算，见 CheckedWarningView）时不保存，返回 400 `strict_warnings`，
					 * details 是 VersionCheckView（和检查的响应一样）。在保存的同一个事务里判断。不写时和以前一样，警告不阻止保存。
					 */
					strict?: boolean;
				};
			},
			SavedVersionView
		>;
		/**
		 * `POST /orchestrations/:id/check`
		 *
		 * 检查一份场景文档，不保存（#424）：返回的错误和警告与用同样的请求体保存时完全一样（同一段校验），
		 * 外加保存之后相对最新版本会改变什么（`diff`）。不产生版本，什么都不写。
		 *
		 * - 错误和保存相同：文档不合法 400 `invalid_document`；secret 参数的写法不对 400 `secret_param_default`；
		 *   给了 `base_version` 而它不是最新版本时 409 `version_conflict`。没有给 `base_version` 时对照最新版本检查，不报冲突。
		 *   几种同时有时先报哪个、`invalid_document` 的 `path` 从哪里算起，也和保存相同（见 saveVersion）。
		 * - 200 时 `warnings` 和保存的响应里的 `warnings` 相同（静态检查、会失效的运行预设、引用了不存在的项目密钥），
		 *   每条多一个 `existing`：改动之前就有（见 CheckedWarningView）。
		 * - `diff` 是最新版本（还没有版本时是初始文档）到「保存之后的文档」（补好坐标）的差异。
		 *
		 * 用 POST 是因为请求体是一整份文档；它是只读的。
		 */
		check: Endpoint<
			{
				params: {
					id: string;
				};
				body: {
					/** 要检查的场景文档，和保存时一样。 */
					document: OrchestrationDocument;
					/** 编辑起点的版本号；给了且不是最新版本时 409 `version_conflict`，不给时对照最新版本。 */
					base_version?: number;
				};
			},
			VersionCheckView
		>;
		/**
		 * `GET /orchestrations/:id/versions/:a/diff/:b`
		 *
		 * 对比一个场景的两个版本（#424）：从版本 a 到版本 b 的差异，结构见 DocumentDiffView。a、b 可以相同（空差异），
		 * 也可以 a 比 b 新（差异反过来）。版本不存在或不是整数时 404。
		 */
		versionDiff: Endpoint<
			{
				params: {
					/** 场景 id。 */
					id: string;
					/** 对比的起点版本号。 */
					a: string;
					/** 对比的终点版本号。 */
					b: string;
				};
			},
			{
				diff: DocumentDiffView;
			}
		>;
		/**
		 * `POST /orchestrations/:id/edits`
		 *
		 * 对场景做一组局部编辑（#470），存成一个新版本，返回 201：和保存相同的响应，再加上这组操作造成的差异（`diff`，相对 base_version）。
		 * 操作见
		 */
		edit: Endpoint<
			{
				params: {
					id: string;
				};
				body: {
					/** 编辑起点的版本号；不是最新版本时 409 `version_conflict`。 */
					base_version: number;
					/** 按顺序作用的操作，1 到 EDIT_OPERATIONS_MAX 个。 */
					operations: EditOperations;
				};
			},
			{
				id: string;
				orchestration_id: string;
				number: number;
				/** 保存这个版本的人的名字。 */
				author: string;
				author_via: string | null;
				created_at: Timestamp;
				document: StoredOrchestrationDocument;
				/** 和保存时相同的警告，每条带 `existing`：改动之前（base_version 里）就有（见 CheckedWarningView）。 */
				warnings: CheckedWarningView[];
				/** 这组操作造成的差异：从 base_version 到新版本。 */
				diff: DocumentDiffView;
				/** true：这组操作没有改动，没有存出新版本，返回的是当前版本（状态码 200）；存出了新版本时没有这个字段。 */
				unchanged?: true;
			}
		>;
		/**
		 * `POST /orchestrations/:id/edits/check`
		 *
		 * 检查一组局部编辑，不保存（#470）：和 edit 走同一段代码，返回同样的错误；200 时是 VersionCheckView：
		 * `warnings` 和真正保存时一样（每条带 `existing`），`diff` 是这组操作会造成的差异。不产生版本，什么都不写。
		 * 没有给 base_version 时对照最新版本，不报冲突。
		 */
		checkEdits: Endpoint<
			{
				params: {
					id: string;
				};
				body: {
					/** 编辑起点的版本号；给了且不是最新版本时 409 `version_conflict`，不给时对照最新版本。 */
					base_version?: number;
					/** 按顺序作用的操作，1 到 EDIT_OPERATIONS_MAX 个。 */
					operations: EditOperations;
				};
			},
			VersionCheckView
		>;
		/**
		 * `GET /orchestrations/:id/versions`
		 *
		 * 版本历史：按版本号从新到旧列出版本号、作者和时间。
		 */
		versions: Endpoint<
			{
				params: {
					id: string;
				};
			},
			{
				/** 全部版本（不含文档），按版本号从新到旧。 */
				versions: VersionSummaryView[];
			}
		>;
		/**
		 * `GET /orchestrations/:id/versions/:number`
		 *
		 * 某个版本的完整内容（版本不可变；secret 参数的默认值是 `secret_ref`，读取不打码，见文件开头）。
		 */
		version: Endpoint<
			{
				params: {
					/** 场景 id。 */
					id: string;
					/** 版本号，从 1 开始。 */
					number: string;
				};
			},
			OrchestrationVersionView
		>;
		/**
		 * `POST /orchestrations/:id/versions/:number/restore`
		 *
		 * 恢复历史版本：用它的内容追加一个新版本（不改写历史），返回 201 与保存相同的响应。
		 * 恢复不检查编辑起点：恢复后其他人基于旧版本的保存会得到 409。
		 * 恢复也不过保存时的检查：升级前保存的版本里超限的超时、排队超时、重试次数照样恢复（#576），响应的 `warnings` 里每个这样的字段一条
		 * （`timeout_out_of_range`、`queue_timeout_out_of_range`、`retries_out_of_range`）；要保存任何改动之前先把它们改成合格的值。
		 * 例外是入口参数叫 `__proto__` 的版本（升级前保存的）：新版本不允许这个名字，不恢复，400 `invalid_document`。
		 * 场景文档有大小上限，超过时 400 `invalid_document`。版本冲突时 409 `version_conflict`（没有 details）。
		 */
		restoreVersion: Endpoint<
			{
				params: {
					/** 场景 id。 */
					id: string;
					/** 版本号，从 1 开始。 */
					number: string;
				};
			},
			SavedVersionView
		>;
		/**
		 * `POST /projects/:project/orchestrations`
		 *
		 * 新建场景（自带入口节点：还没有版本时编辑起点是只含入口节点的初始文档）。
		 * 名称要过名字的那张表（#714，和令牌的名称同一个判断：不能有控制字符、双向文字的控制字符和零宽空格这类看不见的字符）：
		 * 不合格时 400 `invalid_request`，写明第几个字符、哪个码位。
		 */
		create: Endpoint<
			{
				params: ProjectParams;
				body: {
					/** 场景名称。 */
					name: string;
					/** 场景说明（可以是空的）。 */
					description?: string;
				};
			},
			OrchestrationView
		>;
		/**
		 * `PATCH /orchestrations/:id`
		 *
		 * 修改名称、说明、运行通知设置和关注项；不产生新的场景版本，立即生效。
		 *
		 * `focus_items` 是整份替换：给了就用它代替现在的列表（空数组即清空），按列表顺序保存；同时修改时后写的生效，
		 * 不做乐观锁。不合格时返回 400，列表不变：
		 *
		 * - `focus_items_limit`：超过 `FOCUS_ITEMS_MAX` 项。已经失效的项也算在内。
		 * - `focus_item_duplicate`：同一个 `(node_id, chart)` 出现了不止一次。
		 * - `focus_item_unknown_chart`：新加入的项引用了最新版本里没有的节点，或者这个节点锁定的节点包版本没有这张图表。
		 *   已经在列表里、后来失效的项允许原样保留（排序、改名都可以）；移除之后再加回去算新加入的。例外是撤销：
		 *   写回上一次修改之前的列表（界面上的「撤销」就是这样做的）算撤销，整份不再检查，所以移除一个已经失效的项之后
		 *   也能撤销回去。撤销之后没有可以再撤销的列表。
		 *
		 * 控制面比较新旧列表，记下最后一次修改（响应里的 `focus_edit`）；写入和现在一样的列表不算修改。
		 *
		 * 新名称和新建时一样过名字的那张表（#714），只在改了名字时查：带着和现在一样的旧名字照样能改别的项。不合格时 400 `invalid_request`。
		 */
		update: Endpoint<
			{
				params: {
					id: string;
				};
				body: {
					/** 新名称。 */
					name?: string;
					/** 新说明。 */
					description?: string;
					/** 运行通知设置，只写要改的项。 */
					run_notification?: RunNotificationChanges;
					/** 关注项：整份替换（空数组即清空）。 */
					focus_items?: FocusItemInput[];
				};
			},
			{
				id: string;
				name: string;
				description: string;
				/** 最新版本号；0 表示还没有保存过版本。 */
				head_version: number;
				created_at: Timestamp;
				/** 归档时间；没有归档时为 null。 */
				archived_at: Timestamp | null;
				/** 运行结束时发给飞书机器人的通知设置（`bot` 为 null 即关闭）。 */
				run_notification: RunNotificationSettings;
				/**
				 * 场景所在的项目（标识，#499）：按场景 ID 打开的页面（编排画布、版本历史）据此知道它属于哪个项目，旧地址据此跳到它的项目。
				 * 场景列表不带这个字段（列表本来就在项目下）。
				 */
				project: string;
				/** 关注项，按作者设定的顺序；每项带它在最新版本里的状态。场景列表不带这个字段。 */
				focus_items: FocusItemView[];
				/** 关注项最后一次修改；从没改过（也没有复制过关注项）时为 null。 */
				focus_edit: FocusEditView | null;
				/**
				 * 修改以后的运行通知设置的问题，只提示、不阻止保存（#501）：要发给的机器人不是这个项目里登记的时，
				 * 一条 `run_notification_bot_not_registered`。触发前的预检在 `warnings` 里给同一条，不阻断触发。
				 */
				warnings: {
					code: string;
					message: string;
				}[];
			}
		>;
		/**
		 * `POST /orchestrations/:id/copy`
		 *
		 * 复制场景并取新名字：说明、运行通知设置、运行预设（值和对项目密钥的引用）和关注项（包括已经失效的）一起复制，
		 * 源场景最新版本的内容作为第 1 版。有关注项时，副本的关注项最后修改记为复制的人，说明写「复制自「源场景名」」。
		 * 联调副本也走这个接口。第 1 版是原样复制，不过保存时的检查（升级前保存的版本里超限的超时、排队超时照样复制，#576），
		 * 响应的 `warnings` 是第 1 版的警告，和保存、恢复版本的响应同一套。
		 * 运行预设引用的项目密钥在复制的同时被删掉时整个不复制：409 `secret_not_found`，details 是 `{ secrets }`（密钥名），重新复制即可。
		 * 源场景的最新版本里有叫 `__proto__` 的入口参数（升级前保存的）时不复制：400 `invalid_document`（新版本不允许这个名字）。
		 * 新名字和新建时一样过名字的那张表（#714），不合格时 400 `invalid_request`；第 1 版里的节点名字原样带过去，不查。
		 * 场景文档有大小上限，超过时 400 `invalid_document`。版本冲突时 409 `version_conflict`（没有 details）。
		 * `project` 是复制到哪个项目（#930），不写时是源场景所在的项目。权限：调用方要在源项目里能读（访问检查按源场景所在的
		 * 项目检查），在目标项目里有「编辑」。目标项目看不到（不存在、不是成员、凭据限定在别的项目里；公共项目也一样，没有成员
		 * 关系就看不到）一律 404；看得到但没有「编辑」是 403（公共项目只有平台管理员写得进去）。复制到别的项目时，目标项目里
		 * 已经有同名场景（含已归档的）返回 409 `name_taken`（同一个项目里复制
		 * 不查重，和新建一样）。`warnings` 按目标项目的 Agent、节点包、飞书机器人和项目密钥算；项目密钥只复制名字引用，目标项目
		 * 里没有时照常在预检和触发时阻断。
		 */
		copy: Endpoint<
			{
				params: {
					id: string;
				};
				body: {
					name: string;
					project?: ProjectIdText;
				};
			},
			CopiedOrchestrationView
		>;
		/**
		 * `POST /orchestrations/:id/archive`
		 *
		 * 归档；有运行中的运行时返回 409 run_in_progress。
		 */
		archive: Endpoint<
			{
				params: {
					id: string;
				};
			},
			OrchestrationView
		>;
		/**
		 * `POST /orchestrations/:id/unarchive`
		 *
		 * 恢复已归档的场景。
		 */
		unarchive: Endpoint<
			{
				params: {
					id: string;
				};
			},
			OrchestrationView
		>;
	};
	packages: {
		/**
		 * `GET /projects/:project/packages`
		 *
		 * 包列表（含各版本与节点类型摘要），按包名排序。
		 */
		list: Endpoint<
			{
				params: ProjectParams;
			},
			{
				packages: PackageSummary[];
			}
		>;
		/**
		 * `GET /projects/:project/packages/:name`
		 *
		 * 单个包的版本列表。
		 */
		get: Endpoint<
			{
				params: {
					project: string;
					name: PackageName;
				};
			},
			PackageSummary
		>;
		/**
		 * `GET /projects/:project/packages/:name/versions/:version`
		 *
		 * 版本详情（含完整元信息）。
		 */
		version: Endpoint<
			{
				params: {
					project: string;
					/** 节点包名。 */
					name: PackageName;
					/** 版本号。 */
					version: string;
				};
			},
			PackageVersionView
		>;
		/**
		 * `GET /projects/:project/packages/:name/versions/:version/nodes/:node`
		 *
		 * 某个版本里的一个节点类型。
		 */
		nodeType: Endpoint<
			{
				params: {
					project: string;
					/** 节点包名。 */
					name: PackageName;
					/** 版本号。 */
					version: string;
					/** 节点类型名。 */
					node: NodeName;
				};
			},
			NodeTypeView
		>;
	};
	presets: {
		/**
		 * `GET /orchestrations/:id/presets`
		 *
		 * 场景的运行预设，按名称排序。每个预设的 `status` 和 `problems` 对照场景最新版本入口节点的参数声明：
		 * 预设参数已不存在或保存的值不符合现在的类型时是失效的运行预设。`warnings` 是保存时就能看见的、用它触发会被拒绝的提示
		 * （#702，见 `PresetWarningView`），不阻止使用。场景不存在时 404 `not_found`。
		 */
		list: Endpoint<
			{
				params: {
					id: string;
				};
			},
			{
				presets: PresetView[];
			}
		>;
		/**
		 * `POST /orchestrations/:id/presets`
		 *
		 * 新建运行预设（201，写操作的身份记为最后修改人）。`params` 是预设参数的完整清单，
		 * 对照最新版本检查：参数已声明、值符合类型（不做类型转换，`json` 接受任何值）、字符串不为空，
		 * 至少一个参数，不能重复；secret 参数只能引用项目密钥（`PresetParamInput`），引用的密钥要存在。
		 * 不通过时 400 `invalid_preset`，details 是 zod 格式的问题清单（`path` 指出字段，`message` 写明原因）；
		 * 入口节点没有声明参数（包括场景还没有版本）时同样是 `invalid_preset`。
		 * 名称要过名字的那张表（#714，和令牌的名称同一个判断），不合格时同样是 `invalid_preset`，问题指着 `name`、写明第几个字符；复制时的新名称
		 * 同样，修改时只在改了名字时查（带着和现在一样的旧名字照样能改别的项）。
		 * 名称在场景内已被占用时 409 `preset_name_taken`。场景不存在时 404 `not_found`。
		 * 响应里的 `warnings` 同 `list`（#702）：用它触发会被拒绝时保存也能看见，但保存本身照旧成功。
		 */
		create: Endpoint<
			{
				params: {
					id: string;
				};
				body: {
					name: PresetName;
					description?: PresetDescription;
					params: PresetParamInput[];
				};
			},
			PresetView
		>;
		/**
		 * `PATCH /orchestrations/:id/presets/:presetId`
		 *
		 * 修改运行预设（写操作的身份和时间记为最后修改人）：立即生效，不产生新的场景版本；
		 * 两个人同时改时后保存的覆盖先保存的，不做冲突检测。请求体见 `PresetChanges`：没有 `params` 时只改名称和说明；
		 * 给了 `params` 时 400 `invalid_preset` 的规则同新建（引用照原样写回去就是沿用）。
		 * 请求体不符合要求（含没有任何要修改的字段）同样是 400 `invalid_preset`。
		 * 新名称被场景里别的预设占用时 409 `preset_name_taken`。预设不存在或不属于这个场景时 404 `preset_not_found`。
		 * 场景归档期间也能修改。
		 */
		update: Endpoint<
			{
				params: {
					/** 场景 id。 */
					id: string;
					/** 运行预设的 id。 */
					presetId: string;
				};
				body: PresetChanges;
			},
			PresetView
		>;
		/**
		 * `POST /orchestrations/:id/presets/:presetId/copy`
		 *
		 * 复制运行预设（201）：在控制面复制，说明和预设参数（值和对项目密钥的引用）不变，新的 ID，
		 * 请求体里是新名称（规则同新建），最后修改人记为复制的人。新名称已被占用时 409 `preset_name_taken`，
		 * 预设不存在或不属于这个场景时 404 `preset_not_found`。场景归档期间也能复制。引用的项目密钥在复制的同时被删掉时不复制，
		 * 400 `invalid_preset`，写明是哪个密钥。
		 */
		copy: Endpoint<
			{
				params: {
					/** 场景 id。 */
					id: string;
					/** 运行预设的 id。 */
					presetId: string;
				};
				body: {
					name: PresetName;
				};
			},
			PresetView
		>;
		/**
		 * `DELETE /orchestrations/:id/presets/:presetId`
		 *
		 * 删除运行预设（204）。已有运行上记下的预设 ID、名称和预设参数的名单不受影响。
		 * 预设不存在或不属于这个场景时 404 `preset_not_found`。场景归档期间也能删除。
		 */
		remove: Endpoint<
			{
				params: {
					/** 场景 id。 */
					id: string;
					/** 运行预设的 id。 */
					presetId: string;
				};
			},
			void
		>;
	};
	runs: {
		/**
		 * `GET /projects/:project/runs`
		 *
		 * 所有场景的运行，按开始时间从新到旧（最多 limit 条）。counts 是按场景、关键字筛选后
		 * （不按状态）各状态的运行数，用于状态筛选上的计数。
		 */
		list: Endpoint<
			{
				params: ProjectParams;
				query?: RunListQuery;
			},
			{
				runs: RunListItem[];
				counts: {
					running: number;
					success: number;
					failed: number;
					cancelled: number;
				};
			}
		>;
		/**
		 * `GET /runs/:id/focus`
		 *
		 * 一次运行的全部关注项：只返回节点在这次运行的版本里的那些项，取节点最新一次尝试的任务，图表的定义取这次运行
		 * 锁定的节点包版本（那个版本里没有这张图表时 `unavailable` 为 `chart_missing`）。节点在这次运行绑定的版本里、
		 * 但还没有开始（包括所在的子流程还没触发）时照样返回，`source.started_at` 为 null，没有数据。场景没设关注项时 `mode` 是
		 * `primary`，返回准备中、执行中节点的主指标。每一项带上异常（`anomaly`，规则见 `FocusAnomalyKind`），
		 * 有异常的排在前面；来源节点的 WARN / ERROR 和重试按节点单独一组（`node_anomalies`）。运行不存在时 404。
		 */
		focus: Endpoint<
			{
				params: {
					id: string;
				};
				query?: RunFocusQuery;
			},
			RunFocus
		>;
		/**
		 * `GET /runs/:id/summary`
		 *
		 * 一次运行的摘要：状态、耗时、最终失败的节点、每个失败的任务的错误（类型、失败原因一行、完整信息）和日志尾部、
		 * 失败的动作、有异常的关注项。判断一次运行「成功且结果对」先读它。读取走运行的统一读取（`readRuns`），
		 * 错误信息、参数里 secret 参数的值都已打码。运行不存在时 404。
		 */
		summary: Endpoint<
			{
				params: {
					/** 运行 id。 */
					id: string;
				};
			},
			RunReport
		>;
		/**
		 * `GET /orchestrations/:id/preflight`
		 *
		 * 触发前预检：最新版本号、入口参数声明、不能触发的原因（空表示可以触发）、
		 * 不阻断触发但值得留意的警告，
		 * 以及触发表单的检查清单要列出的锁定包版本与引用的 Agent（不在线、在准备环境都不阻止触发，任务会排队），
		 * 和场景的运行预设。
		 */
		preflight: Endpoint<
			{
				params: {
					id: string;
				};
			},
			{
				/** 0 表示还没有版本。 */
				version: number;
				/** 入口参数的声明（名称、类型、默认值、是否必填），触发表单按它生成。 */
				params: ParamDeclView[];
				/** 不能触发的原因；空数组表示可以触发。 */
				problems: PreflightProblem[];
				/**
				 * 不阻断触发、但值得留意的配置（例如异步任务节点没有给子流程的参数传值，而子流程里有节点用到了它；场景同时要在一台 Agent 上
				 * 执行的任务数的上界比它的槽位多，`agent_slots_short`）；没有版本、已归档时为空。
				 */
				warnings: PreflightProblem[];
				/** 最新版本锁定的节点包版本（包名 → 版本）；没有版本时为空。 */
				packages: Record<string, string>;
				/** 最新版本引用的 Agent、在线状态与是否在准备环境，默认 Agent 在前；没有版本时为空。 */
				agents: PreflightAgent[];
				/** 场景的运行预设，按名称排序（与 presetsApi.list 相同），`status` 对照这次检查用的最新版本。 */
				presets: PresetView[];
			}
		>;
		/**
		 * `GET /orchestrations/:id/runs`
		 *
		 * 一个场景的运行，按开始时间从新到旧（最多 200 条）。
		 */
		listForOrchestration: Endpoint<
			{
				params: {
					id: string;
				};
			},
			{
				runs: RunSummary[];
			}
		>;
		/**
		 * `POST /orchestrations/:id/runs`
		 *
		 * 触发场景的最新版本（201）。预检不通过时 400 `invalid_orchestration`（details 是原因列表），
		 * 参数不对时 400 `invalid_params`（details 是问题列表）。由请求里的参数驱动的 400 拒绝
		 * （参数检查、引用不存在的密钥时的 secret_not_found，以及参数缺失、类型不对、secret 参数传了打码值等
		 * invalid_params）的 message 和 details 只列前 10 条，message 末尾写明总数和未列出的条数（#1232）；
		 * invalid_orchestration 和参数检查返回的问题列表来自场景文档，已经有各自的条数上限，原样返回。
		 *
		 * 带上 `preset`（运行预设的 ID）时，未在请求里给出的预设参数沿用预设保存的值；通过 `params` 或 `secret_refs`
		 * 给预设参数传入新值或项目密钥引用时，视为本次运行临时覆盖（仅本次运行生效，不改动保存的预设），运行详情的
		 * `preset.overridden_params` 记下被临时修改的预设参数（普通参数传与预设相同的值、引用密钥的参数传与预设相同的密钥名
		 * 都不算覆盖；引用密钥的预设参数传临时值或不同的密钥名计为已覆盖，不与原密钥值比对）。预设在触发的事务里读取，
		 * 之后修改预设不影响这次运行。预设不存在或不属于这个场景时 404 `preset_not_found`；预设已失效（对照最新版本，见 PresetView 的 `status`）
		 * 时 409 `preset_invalid`（details 是问题清单，每项 `{ param, reason }`），不产生运行。
		 */
		trigger: Endpoint<
			{
				params: {
					id: string;
				};
				body?: {
					params?: Record<string, unknown>;
					/** 运行预设的 ID；不给就是不用预设。 */
					preset?: string;
					/**
					 * 入口参数引用的项目密钥（#503）：参数名 → 密钥名（`/projects/:project/secrets` 里的名字，按场景所在的项目找）。这次运行用密钥
					 * 的值，运行里只记引用，派发时取当时的值。同一个参数不能同时出现在 `params` 里；给运行预设参数指定密钥会覆盖该参数在本次运行中的预设值；
					 * 没有这个密钥 400 `secret_not_found`。
					 */
					secret_refs?: Record<string, string>;
				};
			},
			RunView
		>;
		/**
		 * `GET /tasks/:id/io`
		 *
		 * 一次尝试的输入和输出的全文（打码之后）：运行视图里被省略的那些在这里取（每一次尝试的，不只是最后一次；节点层被省略的
		 * 输出取最后一次尝试的）。单个输入、输出本来就不超过 1 MiB，响应不超过 2 MiB 多一点。任务不存在、不在自己的项目里是 404。
		 */
		taskIo: Endpoint<
			{
				params: {
					id: string;
				};
			},
			TaskIoView
		>;
		/**
		 * `GET /runs/:id/chains/:chain/params`
		 *
		 * 一个链实例的参数全文（打码之后）：运行视图里被省略的大参数在这里取。响应是一个链实例的参数，本来就没有单个参数的上限（整份参数
		 * 由场景和触发的人决定，运行视图里只给大小）。链实例不存在、不在这个运行里是 404。
		 */
		chainParams: Endpoint<
			{
				params: {
					id: string;
					chain: string;
				};
			},
			ChainParamsView
		>;
		/**
		 * `GET /runs/:id`
		 *
		 * 运行视图；实时更新见 `runs.events`。
		 */
		get: Endpoint<
			{
				params: {
					id: string;
				};
			},
			RunView
		>;
		/**
		 * `POST /runs/:id/cancel`
		 *
		 * 取消整个运行（所有链）；清理期间再次调用即强制取消。返回取消后的运行视图；
		 * 已结束时 409 `run_not_running`。
		 */
		cancel: Endpoint<
			{
				params: {
					id: string;
				};
			},
			RunView
		>;
		/**
		 * `GET /runs/:id/events`
		 *
		 * 运行的实时推送（SSE）：连上时和运行或任何节点的状态变化时推送完整的运行视图（`run`），
		 * 任务进度更新时推送 `progress`（只含这一个任务的最新进度），执行中的任务新上报的指标点推送 `metrics`
		 * （每个任务每秒最多一条；断线期间错过的点用指标序列查询补齐）。
		 */
		events: Stream<
			{
				params: {
					id: string;
				};
			},
			{
				run: RunView;
				progress: ProgressEvent;
				metrics: MetricIncrement;
			}
		>;
	};
	secrets: {
		/**
		 * `GET /projects/:project/secrets`
		 *
		 * 项目里的全部密钥，按名字排序；只有名字和设置的时间、人，不含值。
		 */
		list: Endpoint<
			{
				params: ProjectParams;
			},
			{
				secrets: SecretView[];
			}
		>;
		/**
		 * `PUT /projects/:project/secrets/:name`
		 *
		 * 设置一个密钥：没有就新建（201），有就整个替换（200）。值是一个 JSON 值（字符串、数字、对象都行），JSON 文本不超过
		 * `SECRET_VALUE_MAX_BYTES` 字节，超过 400 `secret_too_large`；名字不合规则 400 `invalid_secret_name`。响应里没有值。
		 */
		set: Endpoint<
			{
				params: {
					project: string;
					/** 密钥名。 */
					name: string;
				};
				body: {
					/** 密钥的值：任何 JSON 值，不能是 null。 */
					value: unknown;
				};
			},
			SecretView
		>;
		/**
		 * `DELETE /projects/:project/secrets/:name`
		 *
		 * 删除一个密钥（204）。没有这个密钥 404 `not_found`。还被运行预设或场景的最新版本引用时 409 `secret_in_use`，details 是引用它的地方
		 * （`SecretUse` 的数组），先改掉这些引用再删。
		 */
		delete: Endpoint<
			{
				params: {
					project: string;
					/** 密钥名。 */
					name: string;
				};
			},
			void
		>;
	};
	system: {
		/**
		 * `GET /health`
		 *
		 * 健康检查：数据库不可用时返回 503，响应体形状相同（status 与 database 为 unavailable）。
		 */
		health: Endpoint<
			{},
			{
				/** 控制面整体：`ok` 或 `unavailable`（数据库不可用时返回 503，响应体形状相同）。 */
				status: "ok" | "unavailable";
				/** 数据库连得上吗。 */
				database: "ok" | "unavailable";
				/** 控制面的当前时间（控制面时间）。 */
				time: Timestamp;
			}
		>;
	};
}

export const routes = {
	actions: {
		summary: { method: "GET", path: "/tasks/:id/actions/summary", kind: "endpoint" },
		runSummary: { method: "GET", path: "/runs/:id/actions/summary", kind: "endpoint" },
		page: { method: "GET", path: "/tasks/:id/actions", kind: "endpoint" },
		events: { method: "GET", path: "/tasks/:id/actions/events", kind: "stream" },
	},
	agents: {
		list: { method: "GET", path: "/projects/:project/agents", kind: "endpoint" },
		get: { method: "GET", path: "/projects/:project/agents/:name", kind: "endpoint" },
		updateNow: { method: "POST", path: "/projects/:project/agents/:name/update-now", kind: "endpoint" },
		importCredential: { method: "POST", path: "/projects/:project/agents/:name/credentials/import", kind: "endpoint" },
	},
	artifacts: {
		list: { method: "GET", path: "/tasks/:id/artifacts", kind: "endpoint" },
		download: { method: "GET", path: "/tasks/:id/artifacts/*", kind: "download" },
		preview: { method: "GET", path: "/tasks/:id/artifact-preview/*", kind: "download" },
	},
	dashboard: {
		get: { method: "GET", path: "/projects/:project/dashboard", kind: "endpoint" },
	},
	feishuBots: {
		list: { method: "GET", path: "/projects/:project/feishu-bots", kind: "endpoint" },
		create: { method: "POST", path: "/projects/:project/feishu-bots", kind: "endpoint" },
		update: { method: "PATCH", path: "/projects/:project/feishu-bots/:name", kind: "endpoint" },
		references: { method: "GET", path: "/projects/:project/feishu-bots/:name/references", kind: "endpoint" },
		remove: { method: "DELETE", path: "/projects/:project/feishu-bots/:name", kind: "endpoint" },
		test: { method: "POST", path: "/projects/:project/feishu-bots/:name/test", kind: "endpoint" },
	},
	logs: {
		page: { method: "GET", path: "/tasks/:id/logs", kind: "endpoint" },
		events: { method: "GET", path: "/tasks/:id/logs/events", kind: "stream" },
		download: { method: "GET", path: "/tasks/:id/logs/download", kind: "download" },
		runPage: { method: "GET", path: "/runs/:id/logs", kind: "endpoint" },
		runDownload: { method: "GET", path: "/runs/:id/logs/download", kind: "download" },
		runEvents: { method: "GET", path: "/runs/:id/logs/events", kind: "stream" },
	},
	metrics: {
		summary: { method: "GET", path: "/runs/:id/metrics/summary", kind: "endpoint" },
		catalog: { method: "GET", path: "/runs/:id/metrics", kind: "endpoint" },
		series: { method: "GET", path: "/runs/:id/metrics/series", kind: "endpoint" },
		platform: { method: "GET", path: "/runs/:id/metrics/platform", kind: "endpoint" },
	},
	orchestrations: {
		list: { method: "GET", path: "/projects/:project/orchestrations", kind: "endpoint" },
		get: { method: "GET", path: "/orchestrations/:id", kind: "endpoint" },
		head: { method: "GET", path: "/orchestrations/:id/head", kind: "endpoint" },
		saveVersion: { method: "POST", path: "/orchestrations/:id/versions", kind: "endpoint" },
		check: { method: "POST", path: "/orchestrations/:id/check", kind: "endpoint" },
		versionDiff: { method: "GET", path: "/orchestrations/:id/versions/:a/diff/:b", kind: "endpoint" },
		edit: { method: "POST", path: "/orchestrations/:id/edits", kind: "endpoint" },
		checkEdits: { method: "POST", path: "/orchestrations/:id/edits/check", kind: "endpoint" },
		versions: { method: "GET", path: "/orchestrations/:id/versions", kind: "endpoint" },
		version: { method: "GET", path: "/orchestrations/:id/versions/:number", kind: "endpoint" },
		restoreVersion: { method: "POST", path: "/orchestrations/:id/versions/:number/restore", kind: "endpoint" },
		create: { method: "POST", path: "/projects/:project/orchestrations", kind: "endpoint" },
		update: { method: "PATCH", path: "/orchestrations/:id", kind: "endpoint" },
		copy: { method: "POST", path: "/orchestrations/:id/copy", kind: "endpoint" },
		archive: { method: "POST", path: "/orchestrations/:id/archive", kind: "endpoint" },
		unarchive: { method: "POST", path: "/orchestrations/:id/unarchive", kind: "endpoint" },
	},
	packages: {
		list: { method: "GET", path: "/projects/:project/packages", kind: "endpoint" },
		get: { method: "GET", path: "/projects/:project/packages/:name", kind: "endpoint" },
		version: { method: "GET", path: "/projects/:project/packages/:name/versions/:version", kind: "endpoint" },
		nodeType: { method: "GET", path: "/projects/:project/packages/:name/versions/:version/nodes/:node", kind: "endpoint" },
	},
	presets: {
		list: { method: "GET", path: "/orchestrations/:id/presets", kind: "endpoint" },
		create: { method: "POST", path: "/orchestrations/:id/presets", kind: "endpoint" },
		update: { method: "PATCH", path: "/orchestrations/:id/presets/:presetId", kind: "endpoint" },
		copy: { method: "POST", path: "/orchestrations/:id/presets/:presetId/copy", kind: "endpoint" },
		remove: { method: "DELETE", path: "/orchestrations/:id/presets/:presetId", kind: "endpoint" },
	},
	runs: {
		list: { method: "GET", path: "/projects/:project/runs", kind: "endpoint" },
		focus: { method: "GET", path: "/runs/:id/focus", kind: "endpoint" },
		summary: { method: "GET", path: "/runs/:id/summary", kind: "endpoint" },
		preflight: { method: "GET", path: "/orchestrations/:id/preflight", kind: "endpoint" },
		listForOrchestration: { method: "GET", path: "/orchestrations/:id/runs", kind: "endpoint" },
		trigger: { method: "POST", path: "/orchestrations/:id/runs", kind: "endpoint" },
		taskIo: { method: "GET", path: "/tasks/:id/io", kind: "endpoint" },
		chainParams: { method: "GET", path: "/runs/:id/chains/:chain/params", kind: "endpoint" },
		get: { method: "GET", path: "/runs/:id", kind: "endpoint" },
		cancel: { method: "POST", path: "/runs/:id/cancel", kind: "endpoint" },
		events: { method: "GET", path: "/runs/:id/events", kind: "stream" },
	},
	secrets: {
		list: { method: "GET", path: "/projects/:project/secrets", kind: "endpoint" },
		set: { method: "PUT", path: "/projects/:project/secrets/:name", kind: "endpoint" },
		delete: { method: "DELETE", path: "/projects/:project/secrets/:name", kind: "endpoint" },
	},
	system: {
		health: { method: "GET", path: "/health", kind: "endpoint" },
	},
} as const satisfies RouteTable<Api>;
