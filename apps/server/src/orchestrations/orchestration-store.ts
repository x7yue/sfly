import { randomUUID } from "node:crypto";
import { ensureLayout } from "@sfly/orchestration";
import type {
	FocusItemInput,
	OrchestrationBase,
	OrchestrationDocument,
	OrchestrationView,
	RunNotificationChanges,
	SecretDefaultProblem,
	SessionRef,
	StoredOrchestrationDocument,
	VersionCheckView,
} from "@sfly/schema";
import { documentNameIssues, reservedParamIssues, unsafeNameProblem } from "@sfly/schema";
import { and, count, desc, eq, isNotNull } from "drizzle-orm";
import type { Actor } from "../actor.js";
import type { Clock } from "../clock.js";
import type { Db } from "../db/database.js";
import { orchestrations, orchestrationVersions, runs } from "../db/schema.js";
import type { FocusRejection } from "../focus/focus-list.js";
import { copiedFocus, focusFields, replaceFocusItems } from "../focus/focus-settings.js";
import { copyPresets, SecretsGone } from "../presets/preset-store.js";
import type { ProjectId } from "../projects/project-id.js";
import { secretNamesIn } from "../secrets/project-secrets.js";
import { sessionRefs, withSession } from "../sessions/session-ref.js";
import type { SessionStore } from "../sessions/session-store.js";
import {
	type Clearance,
	DocumentRejected,
	DocumentSizer,
	type HeadOfScenario,
	type SizeHooks,
	STALE,
	stillCurrent,
	untilFresh,
} from "./document-size.js";
import { editingSessions } from "./editing-sessions.js";
import { readSource } from "./scenario-source.js";
import { newWarnings, versionCheck } from "./version-check.js";
import { insertVersion, lockRefs, prepareDocument } from "./version-write.js";

export type { OrchestrationView };
export { DocumentRejected, STALE };

/**
 * 一个场景版本的视图：场景文档离开存储层的唯一一处（{@link toVersionView}）。版本里没有 secret 的原值（secret 参数的默认值只能引用
 * 项目密钥，ADR 0034）；需要密钥的值的地方（引擎、触发准入、预检的实际值检查）自己解析引用。
 */
export interface OrchestrationVersionView {
	id: string;
	orchestration_id: string;
	number: number;
	author: string;
	/** 经哪个 AI 编程助手保存；浏览器里保存的为 null。 */
	author_via: string | null;
	/** 经哪个会话保存；不是会话保存的没有。 */
	session?: SessionRef;
	created_at: string;
	document: StoredOrchestrationDocument;
}

/** 编辑起点：最新版本；还没有版本时是只含入口节点的初始文档（number 为 0）。 */
export interface OrchestrationHeadView {
	orchestration_id: string;
	number: number;
	author: string | null;
	author_via: string | null;
	/** 最新版本经哪个会话保存（#495）；没有版本、不是会话保存的没有。 */
	session?: SessionRef;
	created_at: string | null;
	document: StoredOrchestrationDocument;
}

/** 版本历史列表里的一项（不含文档内容）。 */
export interface VersionSummary {
	number: number;
	author: string;
	author_via: string | null;
	session?: SessionRef;
	created_at: string;
}

/**
 * 保存版本的结果。`conflict`：提交的 base_version 不是当前最新版本（别人先保存了），
 * head 是当前最新版本（还没有版本时为 null）。
 */
export type SaveVersionResult =
	/** `previous` 是新版本的上一个版本的文档（第一个版本没有），算会失效的运行预设要用。 */
	| {
			kind: "saved";
			version: OrchestrationVersionView;
			previous: StoredOrchestrationDocument | undefined;
	  }
	| { kind: "not_found" }
	| { kind: "conflict"; head: VersionSummary | null }
	/** 文档里 secret 参数的写法不对（secret 参数写了默认值等，见 {@link secretParamProblems}）。 */
	| { kind: "secret_param_rejected"; problems: SecretDefaultProblem[] }
	/** 带 `strict` 保存，这次改动新带进来了警告：没有保存，`check` 和检查的结果一样。 */
	| { kind: "strict_rejected"; check: VersionCheckView }
	/** 文档不能成为新版本（入口参数叫 `__proto__`、超过大小上限，{@link insertVersion}）：没有保存。 */
	| { kind: "invalid_document"; issues: DocumentRejected["issues"] };

/**
 * 检查一份文档的结果（{@link OrchestrationStore.checkVersion}）：和保存的结果一一对应，只是不追加版本。
 * `checked` 时 `check` 是带标记的警告和差异（契约的 VersionCheckView），`document` 是保存之后会存成的文档，
 * `previous` 是最新版本的文档（还没有版本时没有）。
 */
export type CheckVersionResult =
	| {
			kind: "checked";
			check: VersionCheckView;
			document: StoredOrchestrationDocument;
			previous: StoredOrchestrationDocument | undefined;
	  }
	| Exclude<SaveVersionResult, { kind: "saved" | "strict_rejected" }>;

/** 归档的结果。`running`：还有 count 个运行中的运行，不能归档。`changed`：原来没有归档（已归档的再归档照样成功，什么都不改）。 */
export type ArchiveResult =
	| { kind: "archived"; orchestration: OrchestrationView; changed: boolean }
	| { kind: "not_found" }
	| { kind: "running"; count: number };

/**
 * 修改场景设置的结果。`rejected`：关注项不合格（{@link FocusRejection}），或者改了名字、新名字过不了名字的那张表（#714，
 * `invalid_request`），什么都没有改。
 */
/** 修改场景时可以改的几项（`PATCH /orchestrations/:id` 的请求体的键）。 */
const SCENARIO_SETTINGS = ["name", "description", "run_notification", "focus_items"] as const;
type ScenarioSetting = (typeof SCENARIO_SETTINGS)[number];

/**
 * 修改的结果：`changed` 是实际变了的几项（按 {@link SCENARIO_SETTINGS} 的顺序；写的和原来一样的不算），`previousName` 是改之前的名称
 * （「平台管理员的操作」写改名用）。
 */
export type UpdateResult =
	| {
			kind: "updated";
			orchestration: OrchestrationView;
			changed: ScenarioSetting[];
			previousName: string;
	  }
	| { kind: "not_found" }
	| {
			kind: "rejected";
			rejection: FocusRejection | { code: "invalid_request"; message: string; details?: undefined };
	  };

/** 新建场景的初始文档：只有一个入口节点，位置由整理布局算法给出（与画布的「整理布局」相同）。 */
export const initialDocument = (): OrchestrationDocument =>
	ensureLayout({
		nodes: [{ id: "entry", kind: "entry", params: [] }],
		edges: [],
		packages: {},
		annotations: [],
	});

type OrchestrationRow = typeof orchestrations.$inferSelect;
type VersionRow = typeof orchestrationVersions.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function versionRow(
	tx: Tx | Db,
	orchestrationId: string,
	number: number,
): Promise<VersionRow | undefined> {
	const [row] = await tx
		.select()
		.from(orchestrationVersions)
		.where(
			and(
				eq(orchestrationVersions.orchestrationId, orchestrationId),
				eq(orchestrationVersions.number, number),
			),
		);
	return row;
}

/** 编辑起点不是最新版本：返回最新版本（还没有版本时为 null）。 */
async function conflict(
	db: Tx | Db,
	orchestration: OrchestrationRow,
): Promise<{ kind: "conflict"; head: VersionSummary | null }> {
	const head = await versionRow(db, orchestration.id, orchestration.headVersion);
	return {
		kind: "conflict",
		head: head ? toSummary(head, await sessionOfVersion(db, head)) : null,
	};
}

/** 场景的基本信息（场景列表用）；场景视图在它之上加了对照最新版本才能得出的关注项，见 {@link OrchestrationStore}。 */
export const toBase = (row: OrchestrationRow): OrchestrationBase => ({
	id: row.id,
	name: row.name,
	description: row.description,
	head_version: row.headVersion,
	created_at: row.createdAt.toISOString(),
	archived_at: row.archivedAt ? row.archivedAt.toISOString() : null,
	session_id: row.sessionId,
	run_notification: {
		bot: row.runNotifyBot,
		trigger: row.runNotifyTrigger,
		title: row.runNotifyTitle,
		note: row.runNotifyNote,
	},
});

/** 运行通知设置在场景表里的列。 */
const runNotifyColumns = (settings: RunNotificationChanges) => ({
	...(settings.bot === undefined ? {} : { runNotifyBot: settings.bot }),
	...(settings.trigger === undefined ? {} : { runNotifyTrigger: settings.trigger }),
	...(settings.title === undefined ? {} : { runNotifyTitle: settings.title }),
	...(settings.note === undefined ? {} : { runNotifyNote: settings.note }),
});

const toSummary = (
	row: Pick<VersionRow, "number" | "author" | "authorVia" | "createdAt">,
	session?: SessionRef,
): VersionSummary => ({
	number: row.number,
	author: row.author,
	author_via: row.authorVia,
	...withSession(session),
	created_at: row.createdAt.toISOString(),
});

const toVersionView = (row: VersionRow, session?: SessionRef): OrchestrationVersionView => ({
	id: row.id,
	orchestration_id: row.orchestrationId,
	number: row.number,
	author: row.author,
	author_via: row.authorVia,
	...withSession(session),
	created_at: row.createdAt.toISOString(),
	document: row.document,
});

/** 一个版本上记的会话（会话令牌保存的版本）：会话的 ID 和标题；不是会话保存的为 undefined。 */
async function sessionOfVersion(db: Db | Tx, row: VersionRow): Promise<SessionRef | undefined> {
	if (row.sessionId === null) return undefined;
	return (await sessionRefs(db, [row.sessionId])).get(row.sessionId);
}

/**
 * 场景与场景版本的存取。版本只追加、不修改。每个场景属于一个项目（ADR 0029）：新建要传项目，按项目取（`getInProject`）
 * 和列最新版本文档（`rawHeadDocuments`）要传项目。按场景 ID 的其余方法不传项目：ID 全库唯一，项目从场景本身得出
 * （契约路由的检查，#489），场景属于哪个项目由检查负责。
 */
/** 会话令牌的写在提交之后要做的：发布平台记录（交给会话的链，不等它）。 */
interface AfterCommit {
	announce: Array<() => void>;
}

export class OrchestrationStore {
	readonly #sizer: DocumentSizer;

	constructor(
		private readonly deps: {
			db: Db;
			clock: Clock;
			sessions: SessionStore;
			/** 场景文档大小上限的注入口（测试用，默认不设）。 */
			size?: SizeHooks;
		},
	) {
		this.#sizer = new DocumentSizer(deps.size);
	}

	/** 开一个事务（探针记下事务的开和关：事务里不数文档的大小）。 */
	#transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
		return this.deps.db.transaction(async (tx) => {
			this.#sizer.transaction("open");
			try {
				return await work(tx);
			} finally {
				this.#sizer.transaction("close");
			}
		});
	}

	/** 放行用的最新版本：场景和它的最新版本一次读出（场景不存在时 undefined）。 */
	async #headOf(id: string) {
		const read = await readSource(this.deps.db, id);
		return read && { number: read.scenario.headVersion, document: read.head?.document };
	}

	/**
	 * 局部编辑之后、整份解析之前的大小检查（整份解析会分配和文档同阶的对象）：最新版本在调用方手里（刚读出来的），不再读库。
	 * 超过允许的大小时返回说明，否则 undefined；真正的放行在保存（{@link saveVersion}）里对最终的文档再做一次。
	 */
	async editSizeProblem(document: object, head: HeadOfScenario): Promise<string | undefined> {
		const cleared = await this.#sizer.clearDocument(document, "save", async () => head);
		return cleared?.kind === "reject" ? this.#sizer.issue(cleared, "save").message : undefined;
	}

	/** 这份文档现在作为新版本写进场景，会不会因为大小被拒（恢复的待批准摘要用，只读）。 */
	async exceedsSize(orchestrationId: string, document: object): Promise<boolean> {
		const cleared = await this.#sizer.clearDocument(document, "restore", () =>
			this.#headOf(orchestrationId),
		);
		return cleared?.kind === "reject";
	}

	/** 编辑起点已经过期（或放行用尽）时的结果：场景不存在时 not_found。 */
	async #conflictOf(
		id: string,
	): Promise<{ kind: "not_found" } | Awaited<ReturnType<typeof conflict>>> {
		const row = await this.#row(id);
		return row ? conflict(this.deps.db, row) : { kind: "not_found" };
	}

	/**
	 * 会话令牌的写（保存、恢复、复制）：事务里等行锁有上限（超时回滚、HTTP 503），不让没想到的等待变成永远卡住。
	 * 放在事务的第一条语句。不是会话令牌的写什么都不做。
	 */
	async #limitLockWait(tx: Tx, actor: Actor): Promise<void> {
		if (actor.sessionId !== null) await this.deps.sessions.limitWriteLockWait(tx);
	}

	/**
	 * 会话令牌保存的版本：在记下版本的同一个事务里给会话写一条平台记录（`scenario_version`，#547）。**要放在事务的最后**：
	 * 先做慢的（场景那一行的锁、版本的写入），最后才给会话那一行加锁、分配序号、写记录，然后提交；事务里不等任何进程里的锁
	 * （{@link SessionStore.recordPlatform}）。`after.announce` 里放的收尾在事务提交之后调用（推送，不等它）；
	 * 不是会话保存的什么都不做。
	 */
	async #recordForSession(
		tx: Tx,
		actor: Actor,
		scenario: { id: string; name: string },
		version: number,
		after: AfterCommit,
	): Promise<void> {
		const { sessionId } = actor;
		if (sessionId === null) return;
		const event = await this.deps.sessions.recordPlatform(tx, sessionId, {
			kind: "scenario_version",
			scenario_id: scenario.id,
			name: scenario.name,
			version,
		});
		after.announce.push(() => this.deps.sessions.announce(sessionId, event));
	}

	/**
	 * 场景视图：基本信息，加上关注项和它们在最新版本里的状态（{@link focusFields}）。
	 * `db` 必须传：在事务里是 `tx`（事务已经占着一个连接，不能再去连接池里另取一个），不在事务里是 `this.deps.db`。
	 */
	async #view(row: OrchestrationRow, db: Db | Tx): Promise<OrchestrationView> {
		return {
			...toBase(row),
			project: row.projectId,
			editing_sessions: await editingSessions(db, row),
			...(await focusFields(db, row)),
		};
	}

	/**
	 * 新建场景。会话令牌新建的记下属于这个会话（`actor.sessionId`，#495）：会话能改、能归档它，不用勾选。
	 */
	async create(
		project: ProjectId,
		name: string,
		actor: Actor,
		description = "",
	): Promise<OrchestrationView> {
		const [row] = await this.deps.db
			.insert(orchestrations)
			.values({
				id: randomUUID(),
				projectId: project,
				name,
				description,
				createdAt: this.deps.clock.now(),
				sessionId: actor.sessionId,
			})
			.returning();
		return this.#view(row as OrchestrationRow, this.deps.db);
	}

	/**
	 * 修改名称、说明、运行通知设置和关注项（不属于版本内容，不产生新版本；只改写提到的项）。
	 * 关注项是整份替换，校验和「最后修改」见 {@link replaceFocusItems}；同时修改时后写的生效。
	 * 加行锁后读出旧列表再比较，同一个场景的关注项修改依次进行。
	 */
	async update(
		id: string,
		changes: {
			name?: string | undefined;
			description?: string | undefined;
			run_notification?: RunNotificationChanges | undefined;
			focus_items?: readonly FocusItemInput[] | undefined;
		},
		actor: Actor,
	): Promise<UpdateResult> {
		const outcome = await this.deps.db.transaction(
			async (
				tx,
			): Promise<
				| { row: OrchestrationRow; changed: ScenarioSetting[]; previousName: string }
				| Exclude<UpdateResult, { kind: "updated" }>
			> => {
				const [row] = await tx
					.select()
					.from(orchestrations)
					.where(eq(orchestrations.id, id))
					.for("update");
				if (!row) return { kind: "not_found" };
				// 改了名字才查（#714）：请求里带着和现在一样的旧名字（升级前起的）照样能改别的项。
				const nameIssue =
					changes.name === undefined || changes.name === row.name
						? undefined
						: unsafeNameProblem("场景的名称", changes.name);
				if (nameIssue) {
					return { kind: "rejected", rejection: { code: "invalid_request", message: nameIssue } };
				}
				const focus =
					changes.focus_items === undefined
						? undefined
						: await replaceFocusItems(tx, row, changes.focus_items, actor, this.deps.clock.now());
				if (focus?.kind === "rejected") return focus;
				const notify = runNotifyColumns(changes.run_notification ?? {});
				const set = {
					...(changes.name === undefined ? {} : { name: changes.name }),
					...(changes.description === undefined ? {} : { description: changes.description }),
					...notify,
					...(focus?.kind === "replaced" ? focus.columns : {}),
				};
				// 实际变了的几项：写的和锁住之后读到的一样的不算（关注项和现在一样时 `replaceFocusItems` 给 unchanged）。
				const differs: Record<ScenarioSetting, boolean> = {
					name: changes.name !== undefined && changes.name !== row.name,
					description: changes.description !== undefined && changes.description !== row.description,
					run_notification: Object.entries(notify).some(
						([column, value]) => row[column as keyof typeof notify] !== value,
					),
					focus_items: focus?.kind === "replaced",
				};
				const changed = SCENARIO_SETTINGS.filter((setting) => differs[setting]);
				const previousName = row.name;
				if (Object.keys(set).length === 0) return { row, changed, previousName };
				const [updated] = await tx
					.update(orchestrations)
					.set(set)
					.where(eq(orchestrations.id, id))
					.returning();
				return { row: updated as OrchestrationRow, changed, previousName };
			},
		);
		return "row" in outcome
			? {
					kind: "updated",
					orchestration: await this.#view(outcome.row, this.deps.db),
					changed: outcome.changed,
					previousName: outcome.previousName,
				}
			: outcome;
	}

	/**
	 * 归档：有运行中的运行时拒绝。加行锁后检查，与触发（触发准入对同一行加共享锁后检查归档，runs/trigger-admission.ts）互斥，
	 * 不会归档之后又多出一个运行中的运行。已归档的再次归档保持原来的归档时间。
	 */
	archive(id: string): Promise<ArchiveResult> {
		return this.deps.db.transaction(async (tx): Promise<ArchiveResult> => {
			const [row] = await tx
				.select()
				.from(orchestrations)
				.where(eq(orchestrations.id, id))
				.for("update");
			if (!row) return { kind: "not_found" };
			const [running] = await tx
				.select({ n: count() })
				.from(runs)
				.where(and(eq(runs.orchestrationId, id), eq(runs.status, "running")));
			if (running && running.n > 0) return { kind: "running", count: running.n };
			if (row.archivedAt) {
				return { kind: "archived", orchestration: await this.#view(row, tx), changed: false };
			}
			const [updated] = await tx
				.update(orchestrations)
				.set({ archivedAt: this.deps.clock.now() })
				.where(eq(orchestrations.id, id))
				.returning();
			return {
				kind: "archived",
				orchestration: await this.#view(updated as OrchestrationRow, tx),
				changed: true,
			};
		});
	}

	/**
	 * 恢复已归档的场景。场景不存在时返回 undefined；`changed` 是它原来确实是归档的（没归档的再恢复照样成功，什么都不改）。
	 */
	async unarchive(
		id: string,
	): Promise<{ orchestration: OrchestrationView; changed: boolean } | undefined> {
		const [restored] = await this.deps.db
			.update(orchestrations)
			.set({ archivedAt: null })
			.where(and(eq(orchestrations.id, id), isNotNull(orchestrations.archivedAt)))
			.returning();
		const row = restored ?? (await this.#row(id));
		return (
			row && { orchestration: await this.#view(row, this.deps.db), changed: restored !== undefined }
		);
	}

	async head(id: string): Promise<OrchestrationHeadView | undefined> {
		const orchestration = await this.#row(id);
		if (!orchestration) return undefined;
		const version =
			orchestration.headVersion > 0
				? await this.getVersion(id, orchestration.headVersion)
				: undefined;
		return {
			orchestration_id: id,
			number: version?.number ?? 0,
			author: version?.author ?? null,
			author_via: version?.author_via ?? null,
			...withSession(version?.session),
			created_at: version?.created_at ?? null,
			document: version?.document ?? initialDocument(),
		};
	}

	/** 场景的一个版本属于哪个会话（`orchestration_versions.session_id`）；不属于会话、或者没有这个版本时是 null。 */
	async versionSession(id: string, number: number): Promise<string | null> {
		const [row] = await this.deps.db
			.select({ sessionId: orchestrationVersions.sessionId })
			.from(orchestrationVersions)
			.where(
				and(
					eq(orchestrationVersions.orchestrationId, id),
					eq(orchestrationVersions.number, number),
				),
			);
		return row?.sessionId ?? null;
	}

	/**
	 * 复制编排：新编排使用新名字，说明、运行通知设置、运行预设和关注项一起复制，源编排有版本时，以源编排最新版本的内容作为第 1 版（作者为复制的人）。
	 * 关注项的最后修改记为复制的人（{@link copiedFocus}）。源编排不存在时返回 undefined；源预设引用的项目密钥刚被删掉时什么都不复制，
	 * 返回 {@link SecretsGone}；源场景的最新版本不能成为新版本（超过大小上限等）时返回 {@link DocumentRejected}。
	 * 源场景的最新版本在放行之后变了就重新放行，用完次数返回 {@link STALE}。
	 */
	async copy(
		sourceId: string,
		name: string,
		actor: Actor,
	): Promise<OrchestrationView | SecretsGone | DocumentRejected | typeof STALE | undefined> {
		const pending: AfterCommit = { announce: [] };
		const copied = await untilFresh(async () => {
			// 读源场景和它的最新版本：一条语句（版本号和文档是同一个版本）；放行在事务之前。
			const read = await readSource(this.deps.db, sourceId);
			if (!read) return undefined;
			const head = read.head;
			// 没有最新版本的源场景：不放行、不写第 1 版。
			const cleared =
				head === undefined
					? undefined
					: this.#sizer.clearCopy({
							headNumber: read.scenario.headVersion,
							document: head.document,
						});
			if (cleared?.kind === "reject") {
				return new DocumentRejected([this.#sizer.issue(cleared, "copy")]);
			}
			await this.#sizer.afterClearance("copy");
			return this.#transaction(async (tx) => {
				await this.#limitLockWait(tx, actor);
				// 源场景行加共享锁：和保存、恢复的排他锁互斥，复制之间不互斥。
				const [source] = await tx
					.select()
					.from(orchestrations)
					.where(eq(orchestrations.id, sourceId))
					.for("share");
				if (!source) return undefined;
				if (source.headVersion !== read.scenario.headVersion) return STALE;
				const now = this.deps.clock.now();
				const id = randomUUID();
				const [row] = await tx
					.insert(orchestrations)
					.values({
						id,
						// 副本和源场景在同一个项目里。
						projectId: source.projectId,
						name,
						description: source.description,
						headVersion: head ? 1 : 0,
						createdAt: now,
						// 运行通知设置跟着场景走：复制到另一个环境后只需要改机器人、标题和说明。
						runNotifyBot: source.runNotifyBot,
						runNotifyTrigger: source.runNotifyTrigger,
						runNotifyTitle: source.runNotifyTitle,
						runNotifyNote: source.runNotifyNote,
						...copiedFocus(source, actor, now),
						// 会话令牌复制出来的副本属于这个会话（#495）：会话能改、能归档它，不用勾选。
						sessionId: actor.sessionId,
					})
					.returning();
				if (head && cleared) {
					await lockRefs(tx, source.projectId, head.document);
					await insertVersion(
						tx,
						{
							id: randomUUID(),
							orchestrationId: id,
							number: 1,
							document: head.document,
							author: actor.name,
							authorUserId: actor.userId,
							authorVia: actor.via,
							authorToken: actor.token,
							sessionId: actor.sessionId,
							createdAt: now,
						},
						cleared,
					);
				}
				await copyPresets(tx, source.projectId, sourceId, id, actor, now);
				// 平台记录放在事务的最后（会话那一行的锁是最后拿的一把）。
				if (head) await this.#recordForSession(tx, actor, { id, name }, 1, pending);
				return row as OrchestrationRow;
			}).catch((error: unknown) => {
				// 源预设引用的密钥刚被删掉（`copyPresets`）、源场景的最新版本不能成为新版本（`insertVersion`）：事务已经回滚，什么都没复制。
				if (error instanceof SecretsGone || error instanceof DocumentRejected) return error;
				throw error;
			});
		});
		if (copied === STALE || copied instanceof SecretsGone || copied instanceof DocumentRejected) {
			return copied;
		}
		for (const announce of pending.announce) announce();
		return copied && this.#view(copied, this.deps.db);
	}

	/**
	 * 这个项目里每个已保存过版本的场景的最新版本文档（统计引用与锁定用）。不经 {@link toVersionView}（名字里的 raw）：
	 * 只在控制面内部统计用，不能原样交给调用方（biome-plugins/raw-version-document.grit）。
	 */
	async rawHeadDocuments(project: ProjectId): Promise<StoredOrchestrationDocument[]> {
		const rows = await this.deps.db
			.select({ document: orchestrationVersions.document })
			.from(orchestrations)
			.innerJoin(
				orchestrationVersions,
				and(
					eq(orchestrationVersions.orchestrationId, orchestrations.id),
					eq(orchestrationVersions.number, orchestrations.headVersion),
				),
			)
			.where(eq(orchestrations.projectId, project));
		return rows.map((r) => r.document);
	}

	async #row(id: string, project?: ProjectId): Promise<OrchestrationRow | undefined> {
		const [row] = await this.deps.db
			.select()
			.from(orchestrations)
			.where(
				and(
					eq(orchestrations.id, id),
					...(project === undefined ? [] : [eq(orchestrations.projectId, project)]),
				),
			);
		return row;
	}

	async get(id: string): Promise<OrchestrationView | undefined> {
		const row = await this.#row(id);
		return row && this.#view(row, this.deps.db);
	}

	/** 场景所在的项目（场景不存在时 undefined）：检查和预检要按它找包和 Agent。 */
	async projectOf(id: string): Promise<ProjectId | undefined> {
		return (await this.#row(id))?.projectId;
	}

	/** 按 ID 取这个项目里的场景；不存在或属于别的项目时返回 undefined（和不存在一样）。 */
	async getInProject(project: ProjectId, id: string): Promise<OrchestrationView | undefined> {
		const row = await this.#row(id, project);
		return row && this.#view(row, this.deps.db);
	}

	/**
	 * 追加一个新版本，编号 = 当前最新版本号 + 1。
	 * baseVersion 是编辑起点的版本号（新编排的第一个版本为 0），它必须等于当前最新版本号，
	 * 否则不保存并返回 conflict（docs/ARCHITECTURE.md §6.4）。检查与追加在同一个行锁内完成。
	 * 没有位置的节点（命令行、API 上传的文档可以不写坐标）保存时用整理布局补上，已有位置的节点不动。
	 * secret 参数写法不对（写了默认值等）时不保存（{@link prepareDocument}）。
	 * `strict`：这次改动新带进来了警告时不保存（{@link versionCheck}，同一个事务里判断），返回 `strict_rejected`。
	 */
	async saveVersion(
		orchestrationId: string,
		document: OrchestrationDocument,
		actor: Actor,
		baseVersion: number,
		options: { strict?: boolean } = {},
	): Promise<SaveVersionResult> {
		const pending: AfterCommit = { announce: [] };
		const prepared = prepareDocument(document);
		const result = await untilFresh<SaveVersionResult>(async () => {
			// 大小放行在事务之前、不持任何锁（{@link DocumentSizer.clearDocument}）；secret 参数写法不对的不用放行，事务里先报那个。
			let cleared: Clearance | undefined;
			if ("document" in prepared) {
				cleared = await this.#sizer.clearDocument(prepared.document, "save", () =>
					this.#headOf(orchestrationId),
				);
				if (cleared === undefined) return { kind: "not_found" };
				if (cleared.kind === "reject") {
					// 编辑起点已经过期的，先报冲突（和事务里的先后一样）。
					if (baseVersion !== cleared.headNumber) return this.#conflictOf(orchestrationId);
					return { kind: "invalid_document", issues: [this.#sizer.issue(cleared, "save")] };
				}
				await this.#sizer.afterClearance("save");
			}
			return this.#transaction(async (tx): Promise<SaveVersionResult | typeof STALE> => {
				await this.#limitLockWait(tx, actor);
				const [orchestration] = await tx
					.select()
					.from(orchestrations)
					.where(eq(orchestrations.id, orchestrationId))
					.for("update");
				if (!orchestration) return { kind: "not_found" };
				if (baseVersion !== orchestration.headVersion) {
					return conflict(tx, orchestration);
				}
				// 放行时看到的最新版本不是现在的最新版本：事务回滚，事务之外重新放行（整数比较，锁里不量文档）。
				if (cleared && !stillCurrent(cleared, orchestration.headVersion)) return STALE;
				const previous =
					orchestration.headVersion > 0
						? await versionRow(tx, orchestrationId, orchestration.headVersion)
						: undefined;
				if (!("document" in prepared) || !cleared) {
					return {
						kind: "secret_param_rejected",
						problems: "problems" in prepared ? prepared.problems : [],
					};
				}
				const before = previous?.document;
				// 新写的或改了的名字过名字的那张表（#714）：和上一个版本一样的旧名字照样带过去。参数名 `__proto__` 也在这里先查
				// （`insertVersion` 里还会再挡一次，那一道给恢复、复制）：文档不能成为新版本时先报 `invalid_document`，再看严格保存的警告，
				// 和单独检查的先后一样（#921）。
				const issues = [
					...documentNameIssues(prepared.document, before),
					...reservedParamIssues(prepared.document),
				];
				if (issues.length > 0) return { kind: "invalid_document", issues };
				// 新版本引用的密钥加共享锁，和删除密钥互斥（{@link lockRefs}）：删除先锁到，这里等它提交之后才查（严格保存这时看到
				// 引用了没有的密钥，不保存）；这里先锁到，删除等这个版本提交之后看得到它的引用，返回 409。上一个版本的引用一起锁，
				// 严格检查判断新旧两份警告用的是同一份「项目里有的密钥」：就是锁的结果，不再另查。
				const secrets = await lockRefs(tx, orchestration.projectId, prepared.document, before);
				if (options.strict) {
					// 在同一个事务（同一个行锁）里检查：检查和追加之间，别的请求改不了这次判断用到的东西。
					const check = await versionCheck(
						tx,
						orchestration.projectId,
						actor.sessionId,
						orchestrationId,
						prepared.document,
						before,
						before ?? initialDocument(),
						secrets,
					);
					if (newWarnings(check).length > 0) return { kind: "strict_rejected", check };
				}
				return {
					kind: "saved",
					version: await this.#append(
						tx,
						orchestration,
						prepared.document,
						actor,
						pending,
						cleared,
					),
					previous: before,
				};
			}).catch((error: unknown): SaveVersionResult => {
				if (error instanceof DocumentRejected)
					return { kind: "invalid_document", issues: error.issues };
				throw error;
			});
		});
		// 放行用尽（最新版本连续变了几次）：和编辑起点过期一样，返回现在的最新版本。
		if (result === STALE) return this.#conflictOf(orchestrationId);
		if (result.kind === "saved") for (const announce of pending.announce) announce();
		return result;
	}

	/**
	 * 检查一份文档，不保存：和 {@link saveVersion} 走同样的步骤（编辑起点的冲突检查、{@link prepareDocument}），
	 * 只是不追加版本、不加锁；返回带标记的警告和差异（{@link versionCheck}）。`baseVersion` 不给时对照最新版本，不报冲突。
	 */
	async checkVersion(
		orchestrationId: string,
		document: OrchestrationDocument,
		baseVersion: number | undefined,
		/** 检查的人所在的会话：保存出来的版本会属于它（`checkDocument`）。 */
		session: string | null,
	): Promise<CheckVersionResult> {
		const orchestration = await this.#row(orchestrationId);
		if (!orchestration) return { kind: "not_found" };
		if (baseVersion !== undefined && baseVersion !== orchestration.headVersion) {
			return conflict(this.deps.db, orchestration);
		}
		const previous =
			orchestration.headVersion > 0
				? await versionRow(this.deps.db, orchestrationId, orchestration.headVersion)
				: undefined;
		const prepared = prepareDocument(document);
		if ("problems" in prepared) {
			return { kind: "secret_param_rejected", problems: prepared.problems };
		}
		const checked = prepared.document;
		const before = previous?.document;
		// 大小的放行和保存同一个判断（锁外，丢掉凭证）：检查和保存同一份请求体得到同样的错误。
		const cleared = await this.#sizer.clearDocument(checked, "save", () =>
			this.#headOf(orchestrationId),
		);
		if (cleared === undefined) return { kind: "not_found" };
		if (cleared.kind === "reject") {
			return { kind: "invalid_document", issues: [this.#sizer.issue(cleared, "save")] };
		}
		// 和保存同一个判断（保存时在 `insertVersion` 里，名字在保存的事务里）：检查和保存同一份请求体得到同样的错误。
		const issues = [...documentNameIssues(checked, before), ...reservedParamIssues(checked)];
		if (issues.length > 0) return { kind: "invalid_document", issues };
		return {
			kind: "checked",
			check: await versionCheck(
				this.deps.db,
				orchestration.projectId,
				session,
				orchestrationId,
				checked,
				before,
				before ?? initialDocument(),
				// 只检查、不保存：只是提示，不加锁。
				await secretNamesIn(this.deps.db, orchestration.projectId),
			),
			document: checked,
			previous: before,
		};
	}

	/** 版本历史（不含文档内容），按版本号从新到旧。编排不存在时返回 undefined。 */
	async listVersions(orchestrationId: string): Promise<VersionSummary[] | undefined> {
		if (!(await this.#row(orchestrationId))) return undefined;
		const rows = await this.deps.db
			.select({
				number: orchestrationVersions.number,
				author: orchestrationVersions.author,
				authorVia: orchestrationVersions.authorVia,
				sessionId: orchestrationVersions.sessionId,
				createdAt: orchestrationVersions.createdAt,
			})
			.from(orchestrationVersions)
			.where(eq(orchestrationVersions.orchestrationId, orchestrationId))
			.orderBy(desc(orchestrationVersions.number));
		const refs = await sessionRefs(
			this.deps.db,
			rows.map((row) => row.sessionId),
		);
		return rows.map((row) =>
			toSummary(row, row.sessionId === null ? undefined : refs.get(row.sessionId)),
		);
	}

	/**
	 * 恢复历史版本：用该版本的内容追加一个新版本（作者为恢复的人），不改写历史。
	 * 编排或版本不存在时返回 undefined；版本里有叫 `__proto__` 的参数、或比场景现在的文档大又超过大小上限时不恢复，返回 {@link DocumentRejected}；
	 * 最新版本在放行之后连续变了几次返回 {@link STALE}。
	 */
	async restoreVersion(
		orchestrationId: string,
		number: number,
		actor: Actor,
	): Promise<
		| { version: OrchestrationVersionView; previous: StoredOrchestrationDocument | undefined }
		| DocumentRejected
		| typeof STALE
		| undefined
	> {
		const pending: AfterCommit = { announce: [] };
		const result = await untilFresh(async () => {
			// 被恢复的版本不可变：事务之前读出来、放行。
			const source = await versionRow(this.deps.db, orchestrationId, number);
			if (!source) return undefined;
			const cleared = await this.#sizer.clearDocument(source.document, "restore", () =>
				this.#headOf(orchestrationId),
			);
			if (cleared === undefined) return undefined;
			if (cleared.kind === "reject")
				return new DocumentRejected([this.#sizer.issue(cleared, "restore")]);
			await this.#sizer.afterClearance("restore");
			return (
				this.#transaction(async (tx) => {
					await this.#limitLockWait(tx, actor);
					const [orchestration] = await tx
						.select()
						.from(orchestrations)
						.where(eq(orchestrations.id, orchestrationId))
						.for("update");
					if (!orchestration) return undefined;
					if (!stillCurrent(cleared, orchestration.headVersion)) return STALE;
					const previous = await versionRow(tx, orchestrationId, orchestration.headVersion);
					await lockRefs(tx, orchestration.projectId, source.document);
					return {
						version: await this.#append(
							tx,
							orchestration,
							source.document,
							actor,
							pending,
							cleared,
						),
						previous: previous?.document,
					};
				})
					// 存量版本里有叫 `__proto__` 的参数（`insertVersion`）：不恢复，事务已经回滚。
					.catch((error: unknown) => {
						if (error instanceof DocumentRejected) return error;
						throw error;
					})
			);
		});
		if (result === STALE || result instanceof DocumentRejected) return result;
		if (result) for (const announce of pending.announce) announce();
		return result;
	}

	/** 在已加行锁的编排上追加下一个版本，并更新最新版本号。 */
	async #append(
		tx: Tx,
		orchestration: OrchestrationRow,
		document: StoredOrchestrationDocument,
		actor: Actor,
		pending: AfterCommit,
		cleared: Clearance,
	): Promise<OrchestrationVersionView> {
		const number = orchestration.headVersion + 1;
		const [row] = await insertVersion(
			tx,
			{
				id: randomUUID(),
				orchestrationId: orchestration.id,
				number,
				document,
				author: actor.name,
				authorUserId: actor.userId,
				authorVia: actor.via,
				authorToken: actor.token,
				sessionId: actor.sessionId,
				createdAt: this.deps.clock.now(),
			},
			cleared,
		);
		await tx
			.update(orchestrations)
			.set({ headVersion: number })
			.where(eq(orchestrations.id, orchestration.id));
		const view = toVersionView(row as VersionRow, await sessionOfVersion(tx, row as VersionRow));
		// 平台记录放在事务的最后（会话那一行的锁是最后拿的一把）。
		await this.#recordForSession(tx, actor, orchestration, number, pending);
		return view;
	}

	async getVersion(
		orchestrationId: string,
		number: number,
	): Promise<OrchestrationVersionView | undefined> {
		const row = await versionRow(this.deps.db, orchestrationId, number);
		return row && toVersionView(row, await sessionOfVersion(this.deps.db, row));
	}
}
