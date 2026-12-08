// Agent、Agent 凭据和节点包（db/schema.ts 汇总所有表）。
import type { AgentUpdateState, PackageMetadata } from "@sfly/schema";
import { sql } from "drizzle-orm";
import {
	bigint,
	check,
	foreignKey,
	index,
	jsonb,
	pgTable,
	primaryKey,
	text,
	unique,
	uuid,
} from "drizzle-orm/pg-core";
import type { ProjectId } from "../projects/project-id.js";

import { timestamptz } from "./columns.js";
import { projects, users } from "./identity-schema.js";
import { sessions } from "./session-schema.js";

/** Agent 上报的信息（Hello）。 */
export interface AgentInfo {
	agent_version: string;
	os: string;
	arch: string;
	slots: number;
	/**
	 * 共享 venv 中已安装的节点包；由 Agent 在 Hello 中上报（#5）。
	 * 早于 #5 注册的记录没有这个字段，读取时按空列表处理。
	 */
	installed_packages?: InstalledPackage[];
	/** 最近一次 InstallStatus 上报的安装状态（#6）；每次连接（Hello）时清空。 */
	install?: InstallProgress;
	/** 以开发模式（sfly dev）加载在这个 Agent 上的节点包（#19）；Hello 和 InstallStatus 中上报。 */
	dev_packages?: DevPackageInfo[];
	/** 最近一次 Heartbeat 上报的更新状态（ADR 0014）；每次连接（Hello）时清空。 */
	update?: AgentUpdateInfo;
	/** Hello 上报的 Agent 能力及版本（ADR 0019）；最近一次连接的版本低于最低支持版本（#436）的记录没有。 */
	capabilities?: CapabilityInfo[];
	/** Hello 上报的、供其它 Agent 连接的端口（ADR 0019）；最近一次连接的版本低于最低支持版本（#436）的记录没有。 */
	peer?: PeerEndpointInfo;
	/** 控制面看到的这次连接的来源地址（ADR 0019）；早于 #196 注册的记录没有。 */
	source_address?: string;
}

/** 连接上记着的 Agent 信息：不含节点包清单。 */
export type ConnectionInfo = Omit<AgentInfo, "installed_packages" | "dev_packages">;

/** 一项 Agent 能力（@sfly/schema 的 CapabilityView）。 */
export interface CapabilityInfo {
	name: string;
	version: number;
}

/** Agent 在 Hello 中上报的端口（proto 的 PeerEndpoint）。 */
export interface PeerEndpointInfo {
	port: number;
	/** 安装时显式配置的对外地址；没有配置时为空串。 */
	public_address: string;
	/** 没能监听的原因；正在监听时为空串。 */
	listen_error: string;
}

/** Agent 的更新状态（@sfly/schema 的 AgentUpdateView）。 */
export interface AgentUpdateInfo {
	state: AgentUpdateState;
	remaining_tasks: number;
	reason: string;
}

/** Agent 上以开发模式加载的节点包 `包名@dev`。 */
export interface DevPackageInfo {
	name: string;
	/** Agent 所在机器上的源码目录。 */
	source: string;
	/** 加载时扫描出的节点包元信息（version 为 dev）；Agent 上报的内容不是 JSON 对象时为 null。 */
	metadata: Record<string, unknown> | null;
}

export interface InstallProgress {
	package: string;
	version: string;
	state: "installing" | "installed" | "failed";
	task_id: string;
}

export interface InstalledPackage {
	name: string;
	version: string;
}

export type AgentStatus = "online" | "offline";

/**
 * Agent 连接时出示的凭据（`agents.last_auth_kind`）：`none` 不带凭据，`shared` 共享令牌，`agent` 按台签发的 Agent 凭据（#492）。
 * 后两个和 `agent_credentials.kind` 的取值一致；库里有 CHECK（`agents_last_auth_kind`）。
 */
export type AgentAuthKind = "none" | "shared" | "agent";

/**
 * Agent：属于一个项目（ADR 0029），按项目 + 名字唯一（#502），两个项目可以各有一台同名的；第一次 Hello 时注册，之后每次连接更新信息。
 */
export const agents = pgTable(
	"agents",
	{
		name: text("name").notNull(),
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		info: jsonb("info").$type<AgentInfo>().notNull(),
		status: text("status").$type<AgentStatus>().notNull(),
		registeredAt: timestamptz("registered_at").notNull(),
		lastSeenAt: timestamptz("last_seen_at").notNull(),
		/** 最近一次 Hello 或 Heartbeat 测得的时钟偏差（Agent 时间 − 控制面时间，毫秒，#172）；未知时为空。 */
		clockOffsetMs: bigint("clock_offset_ms", { mode: "number" }),
		/** 测得 clock_offset_ms 的控制面时间。 */
		clockOffsetMeasuredAt: timestamptz("clock_offset_measured_at"),
		/** 停用这台 Agent 的时间（ADR 0029，#492）：停用的 Agent 不能连接、不参与派发；恢复时清空。 */
		disabledAt: timestamptz("disabled_at"),
		/**
		 * 最近一次连接用的凭据（#492）：「登记工作台之前，没有停用的 Agent 都必须已经换成 Agent 凭据」按它判断，
		 * 只签发过、没用它连上过的不算。记下之前连接的 Agent 为空。
		 */
		lastAuthKind: text("last_auth_kind").$type<AgentAuthKind>(),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.name] }),
		check("agents_last_auth_kind", sql`${t.lastAuthKind} in ('none', 'shared', 'agent')`),
		// 给会话的勾选（`session_agents`）的组合外键当目标：勾选的 Agent 和会话在同一个项目里（#495）。
		unique("agents_name_project").on(t.name, t.projectId),
	],
);

/** 已发布的节点包版本；项目内 `包名@版本` 唯一（#502），发布后不可变。 */
export const nodePackages = pgTable(
	"node_packages",
	{
		name: text("name").notNull(),
		version: text("version").notNull(),
		/**
		 * 所属项目（ADR 0029）：发布到哪个项目就属于哪个；标准节点包（`sfly-std`）的已发布版本属于公共项目。
		 * 两个项目可以各有一个同名同版本的包（#502）；公共项目和别的项目之间仍然不能同名（#501）。
		 */
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		metadata: jsonb("metadata").$type<PackageMetadata>().notNull(),
		/** 相对控制面数据目录的路径：`packages/<项目>/<名>/<版本>.sflypkg`（`archivePath`）。 */
		filePath: text("file_path").notNull(),
		sha256: text("sha256").notNull(),
		size: bigint("size", { mode: "number" }).notNull(),
		publishedAt: timestamptz("published_at").notNull(),
		/** 发布人（#501）：显示名、用户 ID，以及经哪个令牌发布（令牌的名称）。升级之前发布的版本都为空：当时发布不要任何身份。 */
		publishedBy: text("published_by"),
		publishedByUserId: uuid("published_by_user_id").references(() => users.id),
		publishedToken: text("published_token"),
		/**
		 * 经哪个会话发布的正式版本（#501、#496）：会话令牌上传、人批准之后发布的，记那个会话（批准执行身份上的会话）。别的发布为空。
		 * 不是外键：正式版本一直留着，会话之后可以删掉；和 `session_id`（会话构建属于哪个会话）不是一回事。
		 */
		publishedSessionId: uuid("published_session_id"),
		/**
		 * 会话构建（#795，`src/packages/session-builds.ts`）属于哪个会话；正式版本为空。会话构建只能被这个会话的场景版本锁定，
		 * 不进包列表、最新和默认版本；会话结束、没有没结束的运行用它之后由周期清理删掉（行和归档文件）。
		 */
		sessionId: uuid("session_id"),
	},
	(t) => [
		primaryKey({ columns: [t.projectId, t.name, t.version] }),
		// 会话构建和它的会话在同一个项目里。会话删不掉，除非它的会话构建已经回收：归档文件不会没人管。
		foreignKey({
			name: "node_packages_session_project_fk",
			columns: [t.sessionId, t.projectId],
			foreignColumns: [sessions.id, sessions.projectId],
		}).onDelete("restrict"),
		// 列出一个会话的会话构建、回收时按会话找。
		index("node_packages_session").on(t.sessionId).where(sql`${t.sessionId} is not null`),
		// 列出某个包已发布的版本。
		index("node_packages_published")
			.on(t.projectId, t.name, t.publishedAt.desc(), t.version.desc())
			.where(sql`${t.sessionId} is null`),
	],
);

/**
 * Agent 凭据的种类：`agent` 按台签发（项目 + Agent 名字固定，#492）；`shared` 是旧式的共享令牌
 * （`SFLY_AGENT_TOKEN`），登记成默认项目的凭据，不限名字。
 */
export type AgentCredentialKind = "agent" | "shared";

/**
 * Agent 凭据（ADR 0029）：Agent 连接（`Hello.token`）和请求 HTTP 时（`Bearer`）出示的凭据，只存 SHA-256 哈希。
 * - 按台签发的（`agent`）：属于一个项目和一个 Agent 名字（Agent 第一次连上之前还没有 `agents` 的行，所以名字不是外键）；
 *   项目管理员签发的 `user_id` 为空，开发 Agent 的凭据记在签发它的编辑者名下（只有他自己和项目管理员能吊销）。
 *   同一个名字可以有几个有效的凭据（轮换期间新旧并存）。
 * - 共享令牌（`shared`）：控制面启动时配了 `SFLY_AGENT_TOKEN` 就登记一条（默认项目、不限名字、没有展示前缀）。
 */
export const agentCredentials = pgTable(
	"agent_credentials",
	{
		id: uuid("id").primaryKey(),
		kind: text("kind").$type<AgentCredentialKind>().notNull(),
		projectId: text("project_id")
			.$type<ProjectId>()
			.notNull()
			.references(() => projects.id),
		agentName: text("agent_name"),
		prefix: text("prefix"),
		tokenHash: text("token_hash").notNull(),
		userId: uuid("user_id").references(() => users.id),
		createdAt: timestamptz("created_at").notNull(),
		revokedAt: timestamptz("revoked_at"),
		lastUsedAt: timestamptz("last_used_at"),
	},
	(t) => [
		unique("agent_credentials_hash").on(t.tokenHash),
		index("agent_credentials_agent").on(t.projectId, t.agentName),
		check("agent_credentials_kind", sql`${t.kind} in ('agent', 'shared')`),
		check(
			"agent_credentials_shape",
			sql`(${t.kind} = 'agent' and ${t.agentName} is not null and ${t.prefix} is not null)
				or (${t.kind} = 'shared' and ${t.agentName} is null and ${t.userId} is null)`,
		),
	],
);
