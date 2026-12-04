import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemberField } from "./member-fields";

// 别人写的文字（成员写的名称和正文、Agent 报的、节点写的、节点包的元信息、助手写的话）只经 UntrustedText / UntrustedParts / MemberText、
// Truncate 的 untrusted / parts、untrustedPlain / untrustedPartsPlain / memberPlain 显示（#699、#714，docs/DESIGN-SYSTEM.md §6.8「不可信的文字」）。
// 这份清单按「区域 × 字段」登记控制台里哪些区域显示哪些这类字段，也是 PR 里列的那张表的来源。成员写的字段用字段表
// （lib/member-fields 的 MEMBER_FIELD，e2e member-names*.spec.ts 的夹具用的也是这张表），别人写的用下面的 OTHER_FIELD。
// 不数文件里的调用：代码在文件之间搬动不用改清单，显示的区域或字段变了才要改。页面上的字段真的显示对了，由 e2e 逐个「字段 × 区域」查
// （member-names*.spec.ts、untrusted-text.spec.ts）。
// 源码这一头只有两条机械的检查：① 用了这些组件或分段函数的文件都在清单里（新加显示这类文字的地方，要把它记在某个区域里）；
// ② 字段表里的字段没有裸写进 JSX（该包没包的那一头），例外写进 BARE_ALLOWED 并写明理由。

/** 不是成员写的、也要当不可信文字显示的字段：键 → 谁写的。 */
const OTHER_FIELD = {
	"agent.name": "Agent 的名称（Agent 报的）",
	"agent.report": "Agent 报的版本、系统、地址，更新和安装的原因，预检消息",
	"package.version": "节点包的版本号（发布节点包的人写的）",
	"package.meta":
		"节点包里写的：节点类型的标题和说明、参数和输出的名称和说明、表单提示、引用表达式和说明",
	"metric.name": "节点声明或 SDK 上报的指标名、单位、标签、图表标题、序列名",
	"error.message": "节点或 Agent 写的失败原因",
	"error.location": "出错位置",
	"progress.message": "节点上报的进度说明",
	"action.name": "动作的名称",
	"action.field": "动作的字段",
	"action.reason": "动作的原因",
	"log.text": "日志",
	"task.io": "任务的输入输出的值、产物的名称",
	"assistant.text": "助手会话里模型和工具写的话、会话标题、就绪状态、成果里的文件路径和差异",
	"server.message": "接口的错误信息、编辑器的检查警告（控制面拼的句子里常嵌着别人写的原文）",
} as const;

type Field = MemberField | keyof typeof OTHER_FIELD;

interface Region {
	/** 区域：用户在哪里看到。 */
	region: string;
	/** 实现这个区域的文件（相对 src/）。 */
	files: string[];
	/** 这个区域显示的字段。 */
	fields: Field[];
}

const REGIONS: Region[] = [
	{
		region: "共用的出口：节点名、备注图标、页头、加载失败、表单字段的说明、「经 X」",
		files: [
			"components/node-name.tsx",
			"components/note-icon.tsx",
			"components/page.tsx",
			"components/feedback/states.tsx",
			"components/ui/form-field.tsx",
			"components/via-tag.tsx",
		],
		fields: [
			"node.display_name",
			"node.id",
			"node.note",
			"annotation.note",
			"scenario.name",
			"agent.name",
			"assistant.text",
			"server.message",
		],
	},
	{
		region:
			"共用的句子和名字的拼法（节点名带 ID、子流程名、包名/节点类型、日志和关注项的原因、共用包给出各段的拒绝原因和警告）",
		files: ["lib/run-names.ts", "lib/copy.ts", "lib/message-parts.ts"],
		fields: [
			"node.display_name",
			"node.id",
			"subflow.name",
			"package.name",
			"package.node_type",
			"package.version",
			"log.text",
			"error.message",
		],
	},
	{
		region:
			"Agent 页：Agent 列表、已安装的节点包、管理操作、立即更新、凭据、版本太旧被拒绝的 Agent",
		files: [
			"agents/AgentRack.tsx",
			"agents/AgentAdminActions.tsx",
			"agents/UpdateNowButton.tsx",
			"agents/RejectedAgents.tsx",
			"agents/credentials/CredentialsDialog.tsx",
		],
		fields: ["agent.name", "agent.report", "package.name", "package.node_type", "package.version"],
	},
	{
		region: "Agent 页的任务格：在跑的场景、节点、子流程和正在做的动作",
		files: ["agents/TaskSlot.tsx", "components/slot-cell.tsx"],
		fields: [
			"scenario.name",
			"node.display_name",
			"node.id",
			"subflow.name",
			"action.name",
			"progress.message",
		],
	},
	{
		region: "控制台首页：Agent、正在运行、最近结束、场景、上手步骤",
		files: [
			"dashboard/AgentsPanel.tsx",
			"dashboard/EndedPanel.tsx",
			"dashboard/GettingStarted.tsx",
			"dashboard/RunBlock.tsx",
			"dashboard/RunningRuns.tsx",
			"dashboard/ScenariosPanel.tsx",
		],
		fields: [
			"agent.name",
			"agent.report",
			"scenario.name",
			"node.display_name",
			"node.id",
			"subflow.name",
			"package.name",
			"package.version",
			"error.message",
			"progress.message",
		],
	},
	{
		region: "场景列表、场景的对话框（复制、归档、运行通知）、按 Agent 筛选、命令面板",
		files: [
			"scenarios/ScenarioList.tsx",
			"scenarios/RunNotificationDialog.tsx",
			"scenarios/dialogs.tsx",
			"routes/p/$project/_shell/orchestrations/index.tsx",
			"components/app-shell/CommandPalette.tsx",
		],
		fields: ["scenario.name", "scenario.description", "agent.name", "feishu_bot.name"],
	},
	{
		region: "画布：节点卡片、注释框（含拖动时的提示）、子流程区域、工具栏、警告徽标、正在做的动作",
		files: [
			"components/canvas/NodeCard.tsx",
			"components/canvas/AnnotationBoxes.tsx",
			"components/canvas/annotation-drop.ts",
			"components/canvas/SubflowRegions.tsx",
			"components/canvas/CanvasToolbar.tsx",
			"components/canvas/FlowCanvas.tsx",
			"components/canvas/WarningBadge.tsx",
			"components/canvas/ActivityLine.tsx",
		],
		fields: [
			"scenario.name",
			"node.display_name",
			"node.id",
			"node.note",
			"annotation.title",
			"annotation.note",
			"subflow.name",
			"package.meta",
			"focus_item.title",
			"metric.name",
			"action.name",
			"progress.message",
			"server.message",
		],
	},
	{
		region:
			"编辑器：顶栏、大纲、添加节点菜单、节点菜单、注释框菜单、子流程的表单、正在改这个场景的会话",
		files: [
			"editor/ScenarioEditor.tsx",
			"editor/use-connection-rules.ts",
			"editor/EditorChrome.tsx",
			"editor/OutlinePanel.tsx",
			"editor/AddNodeMenu.tsx",
			"editor/add-node.ts",
			"editor/NodeMenu.tsx",
			"editor/annotation-menu.tsx",
			"editor/subflow-forms.tsx",
			"editor/EditingSessionsBanner.tsx",
			"editor/RemovedNodesBanner.tsx",
		],
		fields: [
			"scenario.name",
			"node.display_name",
			"node.id",
			"annotation.id",
			"annotation.title",
			"subflow.name",
			"package.name",
			"package.node_type",
			"package.version",
			"package.meta",
			"assistant.text",
		],
	},
	{
		region:
			"检查器：节点（标题、包、参数表单、输出、引用、放大编辑）、注释框、场景参数、Agent 选择、检查警告",
		files: [
			"editor/inspector/Inspector.tsx",
			"editor/inspector/AnnotationInspector.tsx",
			"editor/inspector/node-forms.tsx",
			"editor/inspector/fields.tsx",
			"editor/inspector/value-fields.tsx",
			"editor/inspector/NodeOutputs.tsx",
			"editor/inspector/ReferenceList.tsx",
			"editor/inspector/ReferencePicker.tsx",
			"editor/inspector/ZoomEditor.tsx",
			"editor/inspector/ParamsEditor.tsx",
			"editor/inspector/AgentSelect.tsx",
			"editor/inspector/ReferenceEditor.tsx",
			"editor/inspector/RunStateConnect.tsx",
		],
		fields: [
			"node.display_name",
			"node.id",
			"annotation.id",
			"annotation.title",
			"subflow.name",
			"param.name",
			"package.name",
			"package.node_type",
			"package.version",
			"package.meta",
			"agent.name",
			"server.message",
		],
	},
	{
		region: "画布上的运行状态：节点的运行详情、节点的图表",
		files: ["editor/run-state/RunState.tsx", "editor/run-state/NodeCharts.tsx"],
		fields: [
			"node.display_name",
			"node.id",
			"package.meta",
			"agent.name",
			"error.message",
			"progress.message",
			"metric.name",
		],
	},
	{
		region: "版本历史和版本对比（含保存冲突的弹窗）",
		files: ["versions/VersionHistory.tsx", "versions/DocumentDiffView.tsx"],
		fields: [
			"scenario.name",
			"node.id",
			"node.display_name",
			"node.note",
			"annotation.id",
			"annotation.title",
			"annotation.note",
			"subflow.name",
			"param.name",
			"param.description",
			"param.value",
			"package.meta",
			"server.message",
		],
	},
	{
		region:
			"运行抽屉：标题和说明、参数（含引用的密钥）、预设下拉、触发前检查（含运行通知的机器人没有登记的警告）、触发人、运行摘要（含运行通知的机器人和失败、丢弃的原因）",
		files: [
			"run-drawer/RunDrawer.tsx",
			"run-drawer/ParamField.tsx",
			"run-drawer/PresetSelect.tsx",
			"run-drawer/TriggerForm.tsx",
			"run-drawer/checks.ts",
			"run-drawer/RunSummary.tsx",
		],
		fields: [
			"account.name",
			"scenario.name",
			"scenario.description",
			"param.name",
			"param.description",
			"param.value",
			"preset.name",
			"preset.description",
			"node.display_name",
			"node.id",
			"subflow.name",
			"package.name",
			"agent.name",
			"agent.report",
			"progress.message",
			"log.text",
			"server.message",
			"secret.name",
			"feishu_bot.name",
		],
	},
	{
		region: "运行预设：管理对话框、表单、复制和删除、失效预设的修复提示、场景名带预设",
		files: [
			"presets/RunPresetsDialog.tsx",
			"presets/preset-form.ts",
			"presets/CopyPresetForm.tsx",
			"presets/DeletePresetConfirm.tsx",
			"presets/GoneParams.tsx",
			"presets/invalid-preset.ts",
			"presets/ScenarioWithPreset.tsx",
			"presets/SecretNameInput.tsx",
			"presets/invalidated-toast.tsx",
		],
		fields: [
			"scenario.name",
			"preset.name",
			"preset.description",
			"param.name",
			"param.value",
			"secret.name",
			"account.name",
			"server.message",
		],
	},
	{
		region: "运行监控：顶栏、概览、失败区域、各链进度、时间线、取消运行、运行预设、排队说明",
		files: [
			"monitor/MonitorPage.tsx",
			"monitor/MonitorTopBar.tsx",
			"monitor/Overview.tsx",
			"monitor/FailureArea.tsx",
			"monitor/Timeline.tsx",
			"monitor/TimelineRows.tsx",
			"monitor/CancelRunDialog.tsx",
			"monitor/RunPresetInfo.tsx",
			"monitor/QueueWaitNote.tsx",
			"monitor/queue-wait.ts",
			"monitor/run-model.ts",
			"components/run-lines.tsx",
			"components/chain-progress.tsx",
		],
		fields: [
			"scenario.name",
			"subflow.name",
			"node.display_name",
			"node.id",
			"preset.name",
			"param.name",
			"agent.name",
			"error.message",
			"error.location",
			"progress.message",
			"log.text",
		],
	},
	{
		region: "运行监控的控制台和需要注意：日志、尝试、任务的输入输出、按节点筛选",
		files: [
			"monitor/BottomPanel.tsx",
			"monitor/AttemptTabs.tsx",
			"monitor/LogList.tsx",
			"monitor/NodeFilter.tsx",
			"monitor/Attention.tsx",
		],
		fields: [
			"node.display_name",
			"node.id",
			"subflow.name",
			"package.name",
			"package.node_type",
			"focus_item.title",
			"metric.name",
			"agent.name",
			"error.message",
			"error.location",
			"log.text",
			"task.io",
		],
	},
	{
		region: "动作：运行监控的动作页和动作轨道、检查器里的动作、正在做的动作",
		files: [
			"monitor/ActionsTab.tsx",
			"monitor/ActionTracks.tsx",
			"actions/ActionTable.tsx",
			"actions/ActionToolbar.tsx",
			"actions/InspectorActions.tsx",
			"actions/current-activity.ts",
		],
		fields: [
			"node.display_name",
			"node.id",
			"action.name",
			"action.field",
			"action.reason",
			"progress.message",
		],
	},
	{
		region: "图表和指标：运行监控的图表、节点包声明的指标、主指标",
		files: [
			"monitor/ChartWorkspace.tsx",
			"monitor/PlatformGroup.tsx",
			"monitor/NodeSummary.tsx",
			"monitor/MetricChart.tsx",
			"monitor/chart-groups.ts",
			"metrics/MetricDeclarations.tsx",
			"metrics/PrimaryMetric.tsx",
		],
		fields: [
			"subflow.name",
			"node.display_name",
			"node.id",
			"package.name",
			"package.node_type",
			"package.version",
			"metric.name",
			"agent.name",
			"error.message",
			"error.location",
			"progress.message",
		],
	},
	{
		region: "关注项：列表、图表、读数、异常说明、改动和撤销的播报",
		files: [
			"focus/FocusList.tsx",
			"focus/FocusChart.tsx",
			"focus/FocusPlot.tsx",
			"focus/FocusReadout.tsx",
			"focus/FocusToggle.tsx",
			"focus/FocusValue.tsx",
			"focus/AnomalyNote.tsx",
			"focus/focus-format.ts",
		],
		fields: [
			"focus_item.title",
			"node.display_name",
			"node.id",
			"subflow.name",
			"account.name",
			"metric.name",
		],
	},
	{
		region: "运行记录：卡片、历史表格、按场景筛选",
		files: [
			"run-records/RunCard.tsx",
			"run-records/RunHistoryTable.tsx",
			"routes/p/$project/_shell/runs/index.tsx",
		],
		fields: ["scenario.name", "subflow.name", "node.display_name", "node.id"],
	},
	{
		region: "节点包页",
		files: ["routes/p/$project/_shell/packages.tsx"],
		fields: ["package.name", "package.version", "package.meta"],
	},
	{
		region: "助手会话：会话列表、时间线、工具、待批准的操作、成果、就绪状态、授权和它的摘要",
		files: [
			"sessions/SessionList.tsx",
			"sessions/SessionPage.tsx",
			"sessions/SessionTimeline.tsx",
			"sessions/AssistantMarkdown.tsx",
			"sessions/ToolRow.tsx",
			"sessions/RecordRow.tsx",
			"sessions/OperationRow.tsx",
			"sessions/PendingOperations.tsx",
			"sessions/ResultsPanel.tsx",
			"sessions/CommitRow.tsx",
			"sessions/DiffBlock.tsx",
			"sessions/SessionRunCard.tsx",
			"sessions/ReadinessLine.tsx",
			"sessions/ExposureLine.tsx",
			"sessions/GrantPicker.tsx",
			"sessions/SessionGrants.tsx",
			"sessions/GrantsSummary.tsx",
		],
		fields: ["assistant.text", "scenario.name", "account.name", "agent.name"],
	},
	{
		region:
			"飞书机器人：列表、投递结果和测试结果、登记/替换/删除的对话框和回执、删除前列出的引用（场景和节点）、检查器里的选择",
		files: [
			"routes/p/$project/_shell/feishu-bots.tsx",
			"feishu-bots/dialogs.tsx",
			"editor/inspector/FeishuBotSelect.tsx",
		],
		fields: ["feishu_bot.name", "scenario.name", "node.id", "server.message", "package.meta"],
	},
	{
		region:
			"项目密钥：列表（名称、最后设置的人）、设置/替换/删除的对话框和回执、被引用的地方和删除被拒绝的原因（场景 · 预设 · 参数）",
		files: [
			"routes/p/$project/_shell/secrets.tsx",
			"secrets/dialogs.tsx",
			"secrets/SecretUses.tsx",
		],
		fields: ["secret.name", "account.name", "scenario.name", "preset.name", "param.name"],
	},
	{
		region: "项目：顶栏的项目切换、进不了项目的页面（含地址里的项目标识）、项目设置页的标题",
		files: [
			"components/projects/ProjectSwitcher.tsx",
			"components/projects/NoProject.tsx",
			"routes/p/$project/_shell/settings.tsx",
		],
		fields: ["project.display_name", "project.id"],
	},
	{
		region: "API 令牌：列表、签发和吊销的对话框和回执、限定项目的下拉",
		files: ["tokens/TokensPanel.tsx", "tokens/dialogs.tsx"],
		fields: ["token.name", "project.display_name", "project.id"],
	},
	{
		region:
			"用户管理页（#1090）：用户的显示名称和登录名（服务端回传的，都经 MemberText 或 memberPlain）",
		files: ["users/UsersPanel.tsx", "users/dialogs.tsx", "users/password-dialogs.tsx"],
		fields: ["account.name"],
	},
	{
		region:
			"项目设置（#499）：成员的显示名称；平台管理员的操作里平台管理员的显示名称、经哪个令牌（令牌名）、资源的定位值（飞书机器人名、包名、Agent 名）、做了什么里的项目名、场景名（#1089）、运行预设名、密钥名、令牌名、机器人名、包名和版本、Agent 名、会话标题（#1119）",
		files: [
			"projects/members.tsx",
			"projects/admin-actions.tsx",
			"projects/admin-action-text.ts",
			"projects/admin-action-done.tsx",
		],
		fields: [
			"account.name",
			"token.name",
			"feishu_bot.name",
			"package.name",
			"package.version",
			"agent.name",
			"project.display_name",
			"scenario.name",
			"preset.name",
			"secret.name",
			"assistant.text",
		],
	},
];

/**
 * 裸写进 JSX 也没关系的字段（不是成员或别人写的，或者不在 #714 这一部分的范围里、已有 issue）：`文件: 表达式` → 为什么。
 */
const BARE_ALLOWED = new Map<string, string>([
	["run-drawer/RunSummary.tsx: label.id", "链实例的短 ID，平台生成"],
	["versions/ConflictDialog.tsx: versioning.base.version", "场景版本号，平台生成的数字"],
	["versions/DraftBanner.tsx: versioning.base.version", "场景版本号，平台生成的数字"],
	["docs/DocsPage.tsx: p.title", "随控制面发布的用户文档的标题"],
	["dashboard/GettingStarted.tsx: step.title", "控制台自己的上手步骤"],
	["components/account/AccountMenu.tsx: user.display_name", "当前登录的本人的显示名称"],
	["components/via-tag.tsx: session.title", "助手页的会话标题：#699 的范围"],
	["sessions/SessionList.tsx: session.title", "助手页的会话标题：#699 的范围"],
	["sessions/RecordRow.tsx: item.name", "助手页的会话记录：#699 的范围"],
	["editor/EditingSessionsBanner.tsx: session.title", "编辑会话的标题：#699 的范围"],
	["actions/ActionTable.tsx: item.note", "动作表的说明是控制台自己写的"],
	["editor/run-state/NodeCharts.tsx: row.title", "ChartTitle 里面经 UntrustedText"],
	[
		"scenarios/ScenarioList.tsx: s.name",
		"Truncate untrusted 的内容（标签里带 render，扫描认不出）",
	],
	["editor/run-state/NodeCharts.tsx: chart.title", "ChartTitle 里面经 UntrustedText"],
]);

const SRC = join(import.meta.dirname, "..");
// 这几个文件本身是这套办法的实现，不在清单里。
const IMPLEMENTATION = new Set([
	"components/untrusted-text.tsx",
	"components/ui/truncate.tsx",
	"components/feedback/error-message.tsx",
	"lib/untrusted-text.ts",
	"lib/member-fields.ts",
	// 通知：标题和说明是字符串时经 UntrustedText，是各段时经 UntrustedParts（拼着名字的回执，#714）。
	"components/feedback/notify.ts",
]);

/**
 * 用了这套办法（显示别人写的文字的组件、纯文字出口、分段函数）的源文件：`<UntrustedText>`、`<UntrustedParts>`、`<MemberText>`、
 * `<Truncate untrusted>` / `<Truncate parts>`、`<PageHeader untrustedTitle>`、`untrustedPlain` / `untrustedPartsPlain` / `memberPlain`，
 * 或者拼一句话的各段（`member(…)`、`untrusted(…)`、`fixed\`…\``、`joinParts`、`joinUntrusted`、`valueParts`、`jsonParts`、`untrustedJsonString`）。
 */
const MECHANISM = new RegExp(
	[
		String.raw`<(?:UntrustedText|UntrustedParts|MemberText)\b`,
		String.raw`<Truncate\b[^>]*?\b(?:untrusted|parts)\b`,
		String.raw`<PageHeader\b[^>]*?\buntrustedTitle\b`,
		String.raw`(?:^|[^.\w$])(?:untrustedPlain|untrustedPartsPlain|memberPlain|member|untrusted|joinParts|joinUntrusted|valueParts|jsonParts|untrustedJsonString)\(`,
		String.raw`(?:^|[^.\w$])fixed\``,
	].join("|"),
	"s",
);

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
	});
}

/** 字段表里的字段（按属性名认）：`x.name`、`x.display_name` …… */
const FIELD_PATH = String.raw`[a-zA-Z_][\w?.]*\.(?:name|display_name|description|note|title|node_id|id|orchestration_name|updated_by|version|chain_name|subflow_name)`;

/** 不算：根是全大写的常量（`TERM.title`）。 */
const isConstant = (expression: string) => /^[A-Z][A-Z_]*\./.test(expression);

/** 这个位置在注释行里（注释里写的例子不算）。 */
const inComment = (source: string, index: number) =>
	/^\s*(?:\*|\/\/)/.test(source.slice(source.lastIndexOf("\n", index - 1) + 1, index));

/** `{x.name}` 这样裸写成 JSX 子节点的字段（`Truncate untrusted` 的内容不算）。 */
function bareFields(source: string): string[] {
	const bare = new RegExp(String.raw`(^|[^=\w$])\{\s*(${FIELD_PATH})\s*\}`, "g");
	return [...source.matchAll(bare)].flatMap((m) => {
		const expression = m[2] as string;
		if (isConstant(expression)) return [];
		const at = m.index + (m[1] as string).length;
		const before = source.slice(0, at);
		const tag = before.slice(before.lastIndexOf("<"));
		if (/^<Truncate\b[^>]*\buntrusted\b[^>]*>\s*$/s.test(tag)) return [];
		return inComment(source, at) ? [] : [expression];
	});
}

/**
 * 插在 JSX 子节点里的模板字符串中的字段：`${x.display_name}` 所在的模板字符串，往前找到包着它的 `{`，这个 `{` 是 JSX 子节点的开头
 * （前面是标签的 `>`、上一个子节点的 `}`，或者文字），不是属性值（`aria-label={…}`）、模板插值（`${`）、函数体或对象。
 * 用正则认，不是语法分析：认不出的写法（先赋给变量再显示）发现不了，新写的地方直接用 MemberText。
 */
function templateFieldsInJsx(source: string): string[] {
	const interpolation = new RegExp(String.raw`\$\{\s*(${FIELD_PATH})\s*\}`, "g");
	return [...source.matchAll(interpolation)].flatMap((m) => {
		const expression = m[1] as string;
		if (isConstant(expression) || inComment(source, m.index)) return [];
		const tick = source.lastIndexOf("`", m.index);
		if (tick < 0) return [];
		// 从模板字符串的开头往前，找没有配对的 `{`。
		let depth = 0;
		let open = -1;
		for (let i = tick - 1; i >= 0; i--) {
			const c = source[i];
			if (c === "}") depth++;
			else if (c === "{") {
				if (depth === 0) {
					open = i;
					break;
				}
				depth--;
			} else if (c === ";" && depth === 0) break;
		}
		if (open < 0 || source[open - 1] === "$") return [];
		const lead = source.slice(0, open).trimEnd();
		const last = lead.at(-1) ?? "";
		const jsxChild =
			(last === ">" && !lead.endsWith("=>")) ||
			last === "}" ||
			(last.codePointAt(0) ?? 0) > 0x7f ||
			(/\w$/.test(lead) &&
				!/\b(?:else|try|finally|do|return)$/.test(lead) &&
				/<[^>]*>[^<>]*$/.test(lead));
		return jsxChild ? [expression] : [];
	});
}

describe("别人写的文字的清单：区域 × 字段", () => {
	const listed = REGIONS.flatMap(({ files }) => files);

	it("用了这套办法的文件都在清单里（新加显示这类文字的地方，要记进它所在的区域）", () => {
		const registered = new Set(listed);
		const unlisted = sourceFiles(SRC)
			.map((path) => relative(SRC, path))
			.filter((file) => !IMPLEMENTATION.has(file) && !registered.has(file))
			.filter((file) => MECHANISM.test(readFileSync(join(SRC, file), "utf8")));
		expect(
			unlisted,
			"这些文件用了显示别人写的文字的组件或分段函数，请记进 REGIONS 里它所在的区域，写明显示哪些字段",
		).toEqual([]);
	});

	it("接口的错误信息写在页面上一律经组件：JSX 里没有裸的 `{…error.message}`（弹窗里的错误用 FormAlert、通知用 notify，它们自己处理字符串）", () => {
		// 控制面拼出来的句子里常嵌着 Agent 报的原文（Agent 名、更新失败的原因），不逐条判断哪一条里有别人的文字。
		// 只查最常见的写法（`{query.error.message}`、`{error.message}`）；别的写法（先赋给变量再显示）发现不了，新写的地方用 `ErrorMessage`。
		const raw = /\{[^{}]*\b(?:error|err)\??\.message\s*\}/;
		const offenders = sourceFiles(SRC)
			.map((path) => relative(SRC, path))
			.filter((file) => file !== "components/feedback/error-message.tsx")
			.flatMap((file) =>
				readFileSync(join(SRC, file), "utf8")
					.split("\n")
					.flatMap((line, index) =>
						// 通知的 `description:` 里是字符串，`notify` 自己处理；注释里写的例子不算。
						raw.test(line) && !/description:|^\s*(?:\*|\/\/)/.test(line)
							? [`${file}:${index + 1}`]
							: [],
					),
			);
		expect(offenders, "页面上显示的错误信息请用 <ErrorMessage error={…} />").toEqual([]);
	});

	it("字段表里的成员字段没有直接写进 JSX（该包没包的那一头，#714）", () => {
		// `{x.name}`、`{x.node_id}` 这样把成员（或别人）写的字段裸写成 JSX 的子节点：组件不会处理它。字段表（lib/member-fields）里的
		// 字段要经 `MemberText`、`member(…)` 或 `Truncate untrusted` 显示。根是全大写的常量（`TERM.title`）、`Truncate untrusted` 的
		// 内容不算；剩下的每一处要么改掉，要么在豁免表里写明为什么不是成员写的。
		// 拼进 JSX 子节点里的模板字符串（`{cond && `${x.display_name} `}`）同样是裸写：字段插在模板字符串里，整串原样成了子节点。
		const found = sourceFiles(SRC)
			.filter((path) => path.endsWith(".tsx"))
			.map((path) => relative(SRC, path))
			.filter((file) => !IMPLEMENTATION.has(file))
			.flatMap((file) => {
				const source = readFileSync(join(SRC, file), "utf8");
				return [...bareFields(source), ...templateFieldsInJsx(source)].map(
					(expression) => `${file}: ${expression}`,
				);
			});
		expect(
			[...BARE_ALLOWED.keys()].filter((site) => !found.includes(site)),
			"豁免表里这些条目已经找不到了（改掉了，或者代码搬了家）：从 BARE_ALLOWED 里删掉",
		).toEqual([]);
		expect(
			found.filter((site) => !BARE_ALLOWED.has(site)),
			"这些成员字段直接写进了 JSX：改用 MemberText / member(…) / Truncate untrusted，或者在 BARE_ALLOWED 里写明为什么不是成员写的",
		).toEqual([]);
	});

	it("清单里的文件都存在、只登记一次，而且确实用了这套办法", () => {
		expect(
			listed.filter((file, i) => listed.indexOf(file) !== i),
			"登记了两次的文件",
		).toEqual([]);
		for (const file of listed) {
			expect(() => readFileSync(join(SRC, file), "utf8"), file).not.toThrow();
			expect(MECHANISM.test(readFileSync(join(SRC, file), "utf8")), `${file} 没有用这套办法`).toBe(
				true,
			);
		}
	});

	it("每个区域都写了字段", () => {
		for (const { region, fields } of REGIONS) {
			expect(fields.length, region).toBeGreaterThan(0);
			expect(new Set(fields).size, `${region}：字段写重复了`).toBe(fields.length);
		}
	});
});
