import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// 别人写的文字（Agent 报的、节点写的、节点包的元信息、助手写的话）只经 UntrustedText、Truncate 的 untrusted、untrustedPlain 显示（#699，
// docs/DESIGN-SYSTEM.md「不可信的文字」）。这份清单是「控制台里哪些地方显示这类文字」的完整记录，也是 PR 里列的那张表的来源：
// 每个文件里要经过的表达式（`<UntrustedText text={…}>` 的 `text`、`untrustedPlain(…)` 的参数）和 `Truncate untrusted` 的个数。
// 检查：① 清单里的每一处都还在（有人把包装去掉、或者把组件换成裸的文字，这里红）；② 用了这套办法的文件都在清单里
// （新加显示这类文字的地方，要把它记在这里）。页面上实际有没有原样留下的有害字符，由 e2e `untrusted-text.spec.ts` 逐个区域查。

interface Entry {
	/** 这个文件里经过组件的表达式（出现几次写几次）。 */
	wrapped?: string[];
	/** `<Truncate untrusted>` 的个数。 */
	truncate?: number;
}

const INVENTORY: { area: string; files: Record<string, Entry> }[] = [
	{
		area: "Agent 的名称、版本、系统、地址、更新和安装的原因、预检消息、「经 X」",
		files: {
			"agents/AgentRack.tsx": {
				wrapped: [
					"agent.name",
					"update.detail",
					"installParts(agent.install)",
					"unavailable",
					"installParts(agent.install)",
					'agent.info.agent_version || "—"',
					'[untrusted(agent.info.os || "?"), fixed`/`, untrusted(agent.info.arch || "?")]',
					'endpointLabel(agent.endpoint) || "—"',
					"item",
				],
			},
			"agents/UpdateNowButton.tsx": { wrapped: ["agent.name", "agent.name"] },
			"agents/AgentAdminActions.tsx": {
				wrapped: ["agent.name", "agent.name", "agent.name", "agent.name"],
			},
			"agents/credentials/CredentialsDialog.tsx": {
				wrapped: ["name", "name", "name"],
				truncate: 1,
			},
			"dashboard/AgentsPanel.tsx": { wrapped: ["agent.name", 'agent.info.agent_version || "—"'] },
			"dashboard/GettingStarted.tsx": { wrapped: ["step.fact"] },
			"editor/inspector/AgentSelect.tsx": { wrapped: ["a.name", "value"] },
			"routes/p/$project/_shell/orchestrations/index.tsx": { wrapped: ["a.name"] },
			"scenarios/ScenarioList.tsx": { wrapped: ["a.name", "a.name"] },
			"run-drawer/TriggerForm.tsx": { wrapped: ["row.title", "row.detail", "p.message"] },
			"components/via-tag.tsx": { wrapped: ["viaLabel(via)"], truncate: 1 },
			"monitor/QueueWaitNote.tsx": {
				wrapped: ["wait.agent", "holder.orchestration_name", "holderNodeLabel(holder)"],
			},
		},
	},
	{
		area: "失败原因和出错位置（运行详情、概览、顶栏、控制台、画布）",
		files: {
			"monitor/FailureArea.tsx": {
				wrapped: ["first.message", "first.location", "fullText"],
			},
			"monitor/MonitorTopBar.tsx": { wrapped: ["failure.message"] },
			"monitor/MonitorPage.tsx": { wrapped: ["failureSummary(failure)"] },
			"dashboard/EndedPanel.tsx": {
				wrapped: ["failure.error.kind", "errorHeadline(failure.error.message)"],
			},
			"routes/p/$project/_shell/feishu-bots.tsx": {
				wrapped: ["delivery.message", "result.message", "result.message", "result.next_step"],
			},
		},
	},
	{
		area: "进度说明和正在做的动作",
		files: {
			"monitor/Overview.tsx": {
				wrapped: ["activeDetail({ ...attempt, status: node.status }, now)"],
				truncate: 2,
			},
			"dashboard/RunBlock.tsx": { wrapped: ["activeDetail(node, now)"] },
			"agents/TaskSlot.tsx": { truncate: 2 },
			"components/slot-cell.tsx": { truncate: 1 },
			"components/canvas/ActivityLine.tsx": {
				wrapped: ['activity.kind === "action" ? activity.name : activity.message'],
			},
			"run-drawer/RunSummary.tsx": {
				wrapped: [
					"text",
					'[node.agent, since ? formatElapsed(now - Date.parse(since)) : null] .filter(Boolean) .join(" · ")',
					"progress.message",
					"logs.error",
					"line.text",
				],
			},
			"editor/run-state/RunState.tsx": {
				wrapped: [
					"withoutErrorClass(reason) || NODE_STATUS.failed.label",
					"withoutErrorClass(reason)",
					"nodeCardText(node, info).title",
					"view.agent",
					"activity.message",
					"view.error.kind",
					"errorHeadline(view.error.message)",
					"view.error.location",
					"reason",
					"reason",
					'state.error.message, "text"',
				],
			},
			"monitor/Attention.tsx": {
				wrapped: [
					"item.title",
					"readingValue(item)",
					"why",
					"logs.error",
					"line.text",
					'[ member("focus_item.title", item.title), fixed`，`, untrusted(anomalyText(item, focus.generated_at) ?? ""), ]',
				],
			},
		},
	},
	{
		area: "动作的名称、字段和原因",
		files: {
			"actions/ActionTable.tsx": {
				wrapped: ["countOnlyText(row, timeKind, format.periodTime)", "outcome.reason"],
				truncate: 2,
			},
			"actions/ActionToolbar.tsx": { wrapped: ["n.name", "label"], truncate: 1 },
			"actions/InspectorActions.tsx": { wrapped: ["reason", "c.name"], truncate: 3 },
			"monitor/ActionTracks.tsx": { wrapped: ["b.item.name", "item.name", "n", "c.name"] },
		},
	},
	{
		area: "日志、任务的输入输出、产物的名称",
		files: {
			"monitor/LogList.tsx": { wrapped: ["line.text"] },
			"monitor/BottomPanel.tsx": {
				wrapped: [
					"logs.error",
					'a.agent ?? "控制面"',
					"ERROR_KIND_LABEL[a.error.kind as ErrorKind] ?? a.error.kind",
					"a.error.kind",
					'error.message || "（没有错误信息）"',
					"a.error.location",
					"error.stack",
					"m[0]",
					"m[0]",
					"a.name",
					"a.error.kind",
					"a.name",
				],
			},
		},
	},
	{
		area: "节点包和节点类型的元信息",
		files: {
			"routes/p/$project/_shell/packages.tsx": {
				wrapped: [
					"pkg.name",
					"latest.version",
					"pkg.name",
					"current.version",
					"v.version",
					"name",
					"name",
					"description",
					"node.name",
					"node.title",
					"summary",
					"pkg.name",
				],
			},
			"editor/AddNodeMenu.tsx": {
				wrapped: [
					'[member("package.name", g.name), fixed` @`, untrusted(g.version)]',
					"item.title",
					"summary",
					"item.title",
					"detail",
				],
			},
			"components/canvas/NodeCard.tsx": {
				wrapped: [
					"tag.text",
					"title",
					"shownSlot.text",
					"shownCaption",
					"title",
					"caption",
					"title",
					"nodeDefaultTitle(node, info)",
				],
			},
			"editor/inspector/Inspector.tsx": {
				wrapped: [
					"w.message",
					"nodeCardText(node, info).title",
					"packageNodeParts(node.package, node.node)",
					'version ?? "未锁定"',
					"fieldLabel(node, e.field)",
					"paragraph",
					"packageNodeParts(node.package, node.node)",
					"fieldLabel(node, e.field)",
					"nodeDefaultTitle(node, info)",
				],
			},
			"editor/OutlinePanel.tsx": { wrapped: ["n.title", '"node.id", n.id'], truncate: 1 },
			"editor/inspector/NodeOutputs.tsx": { wrapped: ["name", "description"] },
			"editor/inspector/node-forms.tsx": {
				wrapped: [
					"formNote",
					"name",
					"name",
					"problem",
					"name",
					'problems.join("；")',
					'problems.join("；")',
					"latest",
					'defaultAgent ?? "未设置"',
					"name",
					"v",
					"locked",
				],
			},
			"editor/inspector/value-fields.tsx": {
				wrapped: ["m", "name", "JSON.stringify(schema.default)", "JSON.stringify(c)"],
			},
			"editor/inspector/fields.tsx": { wrapped: ["type", "help", "text"] },
			"editor/inspector/ReferenceList.tsx": {
				wrapped: [
					"c.expression",
					"c.detail",
					"c.description",
					"c.expression",
					'c.description, "text"',
				],
			},
			"editor/NodeMenu.tsx": { wrapped: ["key", "text"] },
		},
	},
	{
		area: "指标、图表和关注项的名称（节点声明、SDK 上报）",
		files: {
			"metrics/MetricDeclarations.tsx": {
				wrapped: [
					"m.name",
					"m.unit",
					"m.name",
					'm.labels.join(" · ")',
					"info.primary_metric",
					"c.title",
					"m.name",
					"m.unit",
					"m.description",
					"c.title",
					'c.metrics.join(" · ")',
					"m.name",
					"m.description",
					'c.metrics.join("、")',
				],
			},
			"metrics/PrimaryMetric.tsx": {
				wrapped: ["name", "unit", "name", "unit", "name", "unit", "name", "name"],
			},
			"monitor/MetricChart.tsx": {
				wrapped: ["title", "unit", "unit", "l.name", "line.name", "title"],
			},
			"monitor/ChartWorkspace.tsx": {
				wrapped: [
					"title",
					'node.agent ?? ""',
					"packageNodeParts(entry.package, entry.node, entry.version)",
					'node.agent ?? "—"',
					"progress.message",
					"node.error.kind",
					"errorHeadline(node.error.message)",
					"node.error.location",
					"node.error.location",
				],
			},
			"editor/run-state/NodeCharts.tsx": {
				wrapped: ["children", "chart.title", "readingValue(value)"],
			},
			"focus/FocusChart.tsx": { wrapped: ["item.title"] },
			"focus/FocusList.tsx": {
				wrapped: ["edit.summary", "removed.name", "reason", "announcement", "item.chart"],
				truncate: 1,
			},
			"focus/FocusPlot.tsx": { wrapped: ["focusSeriesName({ metrics }, s)", "label"] },
			"focus/FocusReadout.tsx": { wrapped: ["item.title"] },
			"focus/FocusRows.tsx": { wrapped: ["item.unit"] },
			"focus/FocusToggle.tsx": { wrapped: ["chart"] },
			"focus/FocusValue.tsx": { wrapped: ["series", "item.unit"] },
			"focus/focus-format.ts": {
				wrapped: ["item.title", "item.chart", "readingValue(item)"],
			},
		},
	},
	{
		area: "助手会话（模型和工具写的话、会话标题、就绪状态、成果里的文件路径、差异和场景名、「经 会话」的标题、场景页上正在改它的会话的标题）",
		files: {
			"editor/EditingSessionsBanner.tsx": { truncate: 1 },
			"sessions/SessionTimeline.tsx": {
				wrapped: [
					"item.by",
					"item.message",
					"turnEndText(item)",
					"turnEndText(item)",
					// 工作区里嵌套仓库的路径（#786）：模型能决定。
					"[ fixed`工作区里有嵌套的 git 仓库（`, ...joinUntrusted(nested.paths, fixed`、`), nested.more ? fixed` 等），平台的提交不记录它们里面的改动` : fixed`），平台的提交不记录它们里面的改动`, ]",
					"item.author",
					"item.text",
				],
			},
			// 助手的话（Markdown）：每个文字节点、代码块、图片的说明经组件；链接的地址和主机名放进属性和提示里，用 `untrustedPlain`。
			"sessions/AssistantMarkdown.tsx": {
				wrapped: ["children", "alt", "text", "text", 'href ?? ""', "host"],
			},
			// 工具行：命令（标题）经截断层；展开后的命令、实时输出、结果正文是多行的正文。
			"sessions/ToolRow.tsx": {
				wrapped: ["line", "text", "text", 'line, "text"'],
				truncate: 1,
			},
			// 差异（提交的和编辑的）：每一行连同换行经组件。
			"sessions/DiffBlock.tsx": {
				wrapped: ['index < last - 1 || lines.at(-1) === "" ? `${line}\\n` : line'],
			},
			// 提交的记录（#546）：文件的路径经截断层（`Truncate untrusted`），差异经 `DiffBlock`。
			"sessions/CommitRow.tsx": { truncate: 1 },
			// 成果：提交里的文件路径和差异是模型写的东西；场景名会话令牌能写（新建、改名、保存版本），也不当作登录的人写的名字（版本号、运行 ID 不是）。
			"sessions/RecordRow.tsx": { truncate: 1 },
			// 成果栏的场景名（版本链接的提示用 `untrustedPlain`）和提交里的文件路径；运行卡片里的场景名、失败的节点和原因（#551）。
			"sessions/ResultsPanel.tsx": { wrapped: ["commit.diff", "scenario.name"], truncate: 2 },
			"sessions/SessionRunCard.tsx": { wrapped: ["scenarioName", "failure"], truncate: 2 },
			// 待批准的操作（#496）：发起人、处理的人的名字，越权的原因（里面拼着场景名），原请求的路径（会话令牌发的请求，助手决定得了；
			// 查询参数只写名字），这一条要做的几行（控制面算的，里面有节点 ID、字段名、预设名），失败、作废、失效的原因（里面可能拼着
			// 原请求的响应里的说明）。时间线上那一行只写原因。
			"sessions/PendingOperations.tsx": {
				wrapped: [
					"segment.member",
					"operation.reason",
					"operation.requested_by",
					"who.by",
					"operation.outcome",
					"path",
					"path",
					"target.after",
				],
			},
			"sessions/OperationRow.tsx": { wrapped: ["item.outcome"] },
			// 探测到的项目外 Agent 的名字和地址（Agent 自己上报的）。
			"sessions/ExposureLine.tsx": {
				wrapped: ["[untrusted(item.agent), fixed`（`, untrusted(item.address), fixed`）`]"],
			},
			"sessions/ReadinessLine.tsx": {
				wrapped: ["SESSION.ready(readiness.workbench)", "item.what"],
			},
			"sessions/SessionList.tsx": { wrapped: ["session.created_by"], truncate: 1 },
			// 会话的勾选（#495）：场景、Agent、机器人的名字是别人起的（场景名会话令牌能写，Agent 名是 Agent 自己报的）。
			"sessions/GrantPicker.tsx": {
				wrapped: ["option.label", "name", "name"],
			},
			"sessions/SessionGrants.tsx": { wrapped: ["name"] },
			"sessions/SessionPage.tsx": {
				wrapped: ["waitingFor.title", "waitingFor.created_by", "next"],
			},
			"components/page.tsx": { wrapped: ["title"] },
		},
	},
	{
		area: "接口的错误信息（弹窗的 FormAlert、加载失败的 ErrorState）、编辑器的检查警告、卡片的警告徽标、引用选择器、版本对比、飞书机器人的删除对话框、图表标题的读屏名称",
		files: {
			"components/canvas/CardFocus.tsx": { wrapped: [] },
			"components/canvas/WarningBadge.tsx": { wrapped: ["w.message"] },
			"components/feedback/states.tsx": { wrapped: ["message", "errorSummary(error)"] },
			"components/ui/form-field.tsx": { wrapped: ["child"] },
			"editor/inspector/ReferencePicker.tsx": { wrapped: ["value", "value"] },
			"editor/inspector/ZoomEditor.tsx": { wrapped: ["name"] },
			"feishu-bots/dialogs.tsx": { wrapped: ["reference.input"] },
			"versions/DocumentDiffView.tsx": {
				wrapped: ["valueParts(value)", "valueText(change.key ?? change.path)"],
			},
		},
	},
	{
		area: "线路上站的悬停提示（节点名和状态，#655）",
		files: {
			"components/run-lines.tsx": {
				wrapped: [
					"[ ...nodeNameParts(station.node), fixed` · `, untrusted(nodeStatusView(station.node.status).label), ]",
				],
			},
		},
	},
	{
		area: "成员写的名称和正文：场景的名称和说明、节点的显示名称和节点 ID、子流程的名称、注释框的标题、备注（#714 第 1 部分：共用的出口、编辑器和画布、版本历史和对比、场景列表、命令面板）",
		files: {
			"components/app-shell/CommandPalette.tsx": {
				wrapped: ["o.name", "o.name", "r.orchestration_name"],
			},
			"components/canvas/AnnotationBoxes.tsx": {
				wrapped: [
					"annotation.title",
					"annotation.title",
					"annotation.title",
					"annotation.title",
					"note",
					"note",
				],
			},
			"components/canvas/CanvasToolbar.tsx": { wrapped: ["annotation.title"] },
			"components/canvas/FlowCanvas.tsx": { wrapped: ["hint"] },
			"components/canvas/NodeCard.tsx": { wrapped: ["title"] },
			"components/canvas/SubflowRegions.tsx": { wrapped: ["name", "r.name", "r.name"] },
			"components/node-name.tsx": {
				wrapped: [
					"node.node_id",
					"node.node_id",
					"node.node_id",
					"node.node_id",
					"node.node_id",
					"name",
				],
				truncate: 2,
			},
			"components/note-icon.tsx": { wrapped: ["note", "note"] },
			"editor/EditorChrome.tsx": { truncate: 1 },
			"editor/OutlinePanel.tsx": { wrapped: ["annotation.title", "annotation.title"], truncate: 2 },
			"editor/ScenarioEditor.tsx": { wrapped: ["orchestration.name"] },
			"editor/annotation-menu.tsx": { wrapped: ["annotation.title"] },
			"editor/inspector/AnnotationInspector.tsx": {
				wrapped: ["withoutEdgeWhitespace(annotation.title) || id", "m.label", "m.label"],
				truncate: 1,
			},
			"editor/inspector/Inspector.tsx": {
				wrapped: [
					"e.message",
					"e.message",
					"node ? nodeNameWithId(node) : nodeId",
					'nameWithIdParts( { field: "annotation.id", text: annotationId }, { field: "annotation.title", text: annotation?.title }, )',
				],
			},
			"editor/inspector/node-forms.tsx": {
				wrapped: ["subflowLabel(subflow)", "subflowLabel(c)", "label(current)"],
			},
			"editor/run-state/RunState.tsx": {
				wrapped: ["openInParts(MONITOR_DETAIL_LABEL, nodeNameParts(view))"],
			},
			"editor/subflow-forms.tsx": { wrapped: ["field.shown"] },
			"scenarios/ScenarioList.tsx": {
				wrapped: ["scenario.name", "scenario.name", "scenario.description"],
				truncate: 2,
			},
			"scenarios/dialogs.tsx": { wrapped: ["scenario.name", "scenario.name"] },
			"versions/DocumentDiffView.tsx": {
				wrapped: [
					"e.from",
					"e.from",
					"e.to",
					"e.to",
					"a.title",
					"a.title",
					"a.title",
					"a.id",
					"a.id",
					"a.id",
					"valueParts(value)",
					"value",
					"key",
					"kind",
					"valueText(change.key ?? change.path)",
					"valueText(change.path)",
					"joinUntrusted(diff.moved, fixed`, `)",
					"paramDeclParts(value)",
					"joinParts(value.map(valueParts), fixed`、`)",
				],
			},
			"versions/VersionHistory.tsx": { wrapped: ["name", "name", "name"] },
		},
	},
	{
		area: "项目设置（#499）：成员的显示名称；平台管理员的操作里平台管理员的显示名称、令牌名、资源的定位值（飞书机器人名、包名，别的按单行）",
		files: {
			"projects/members.tsx": {
				wrapped: [
					"member.display_name",
					'"account.name", saved.display_name',
					'"account.name", member.display_name',
					'"account.name", saved.display_name',
					'"account.name", member.display_name',
					'"account.name", member.display_name',
				],
			},
			"projects/admin-actions.tsx": {
				wrapped: ["id", "viaParts(action.token_name)", "action.user.display_name", "id"],
			},
		},
	},
	{
		area: "成员写的名称和正文（#714 第 2 部分，运行）：运行抽屉（含预设管理对话框和触发前检查）、运行监控、运行记录、控制台首页、Agent 页的任务格、关注项里的场景名和说明、节点的显示名称和节点 ID、子流程的名称、运行预设的名称和说明、参数名和说明、预设参数的值、关注项的名称、包名和节点类型、编辑人。一句话里的名字用 TextPart 分段（UntrustedParts、Truncate parts、untrustedPartsPlain），单个字段按字段表（MemberText、memberPlain）",
		files: {
			"editor/inspector/ParamsEditor.tsx": {
				wrapped: ['pending?.name ?? ""', 'pending?.name ?? ""'],
			},
			"editor/annotation-menu.tsx": { wrapped: ["annotation.id"] },
			"editor/inspector/node-forms.tsx": { wrapped: ["subflow.id", "subflow.id"] },
			"agents/AgentRack.tsx": {
				wrapped: [
					'[ member("scenario.name", task.orchestration_name), fixed` · `, ...taskChainLabel(task), fixed` · `, untrusted(attemptLabel(task.attempt)), ]',
				],
				truncate: 1,
			},
			"components/canvas/ActivityLine.tsx": { wrapped: ["activityParts(activity)"] },
			"components/canvas/CardFocus.tsx": {
				wrapped: ["chartMissingParts(item.chart)", "attention"],
			},
			"components/chain-progress.tsx": { wrapped: ["chainProgressName(label, nodes)"] },
			"components/run-lines.tsx": {
				wrapped: [
					"row.chain.label",
					"nodeNameParts(node)",
					"c.label",
					"[ ...nodeNameParts(station.node), fixed` · `, untrusted(nodeStatusView(station.node.status).label), ]",
					"chainProgressName(chain.label, chain.nodes)",
				],
			},
			"components/slot-cell.tsx": {
				wrapped: [
					'[ member("scenario.name", task.orchestration_name), ...(task.chain_name === null ? [] : [fixed` · `, ...taskChainLabel(task)]), ]',
					'[member("scenario.name", task.orchestration_name)]',
					"[...taskChainLabel(task), fixed` · `, untrusted(attemptLabel(task.attempt))]",
					'[ fixed`节点 `, ...nodeNameParts(task), fixed`，场景 `, member("scenario.name", task.orchestration_name), ...(summary ? [fixed`，`, ...summary] : []), ]',
				],
				truncate: 1,
			},
			"dashboard/EndedPanel.tsx": { wrapped: ["listChainLabel(failure)"] },
			"dashboard/RunBlock.tsx": {
				wrapped: [
					"run.orchestration_name",
					'[member("scenario.name", run.orchestration_name)]',
					'"scenario.name", run.orchestration_name',
				],
			},
			"dashboard/RunningRuns.tsx": { wrapped: ["chain.label"] },
			"dashboard/ScenariosPanel.tsx": {
				wrapped: ['[member("scenario.name", scenario.name)]', '"scenario.name", scenario.name'],
			},
			"editor/inspector/Inspector.tsx": {
				wrapped: [
					'nameWithIdParts( { field: "annotation.id", text: annotationId }, { field: "annotation.title", text: annotation?.title }, )',
					"id",
					"id",
				],
			},
			"editor/run-state/NodeCharts.tsx": { wrapped: ["chartMissingParts(row.title)"] },
			"editor/run-state/RunState.tsx": {
				wrapped: ["openInParts(MONITOR_DETAIL_LABEL, nodeNameParts(view))"],
			},
			"focus/AnomalyNote.tsx": { wrapped: ["suffix"] },
			"focus/FocusChart.tsx": {
				wrapped: [
					"readingFoot(item, generatedAt, runEnded)",
					"chartMissingParts(item.chart)",
					"viewInParts(MONITOR_VIEW_LABEL.detail, sourceNodeName(item))",
				],
			},
			"focus/FocusList.tsx": {
				wrapped: [
					"edit.updated_by",
					'"focus_item.title", focusName(item)',
					'"focus_item.title", focusName(item)',
					"nodeNameParts(node)",
				],
			},
			"focus/FocusReadout.tsx": {
				wrapped: ["chartMissingParts(item.chart)", "readingFoot(item, generatedAt, runEnded)"],
			},
			"focus/FocusRows.tsx": { wrapped: ["parts", "parts"] },
			"focus/focus-format.ts": {
				wrapped: [
					'[fixed`已移除「`, member("focus_item.title", name), fixed`」，可以撤销`]',
					'[fixed`已恢复「`, member("focus_item.title", name), fixed`」`]',
					"[ fixed`来自 `, ...sourceNodeName(item), fixed`（`, untrusted(status), fixed`）`, ]",
				],
			},
			"monitor/ActionTracks.tsx": { wrapped: ["tracksLabel(name, prepared.overview)"] },
			"monitor/ActionsTab.tsx": {
				wrapped: [
					'[ ...nodeNameParts(node), attempt.status === "running" ? fixed` 还没有记录动作` : fixed` 没有记录动作`, ]',
					"[ ...nodeNameParts(node), fixed` 的动作，按开始时间从新到旧`, ]",
				],
			},
			"monitor/Attention.tsx": { wrapped: ["label", "logOrigin(run, line)"] },
			"monitor/BottomPanel.tsx": {
				wrapped: [
					"nodeNameParts(node)",
					"truncated",
					"gone",
					"stoppedSubflowLabel(run, stopSubflowTarget(doc, n.node_id) as string)",
					"node.node_id",
					'[member("node.display_name", name)]',
					"[fixed`清除范围，不再只看 `, ...nodeNameParts(node)]",
					"[ ...nodeNameParts(n), fixed` `, untrusted(attemptLabel(a.attempt)), ]",
				],
			},
			"monitor/CancelRunDialog.tsx": { wrapped: ["nodes"] },
			"monitor/ChartWorkspace.tsx": {
				wrapped: [
					"group.chainName",
					"joinParts( data.nodes .filter((n) => n.retries > 0) .map((n) => [ ...nodeNameParts(platformNode(run, n)), fixed` ×`, untrusted(String(n.retries)), ]), fixed`、`, )",
					"nodeNameParts(node)",
					"chainParts(chain)",
				],
			},
			"monitor/FailureArea.tsx": {
				wrapped: [
					"failure.chain",
					"first.chain",
					"FAILURE_AREA.viewAttempts(node)",
					"FAILURE_AREA.viewLogs(node)",
					"[ untrusted(FAILURE_AREA.title.running), fixed`：`, ...failureSummary(first), ]",
					"FAILURE_AREA.viewAttempts(failureLabel(failure))",
				],
			},
			"monitor/LogList.tsx": {
				wrapped: [
					"origin(line)",
					"origin(menu.line)",
					"onOrigin ? [...origin(line), fixed`：只看这个节点的日志`] : origin(line),",
				],
			},
			"monitor/MonitorPage.tsx": { wrapped: ["failureSummary(failure)", '"scenario.name", name'] },
			"monitor/MonitorTopBar.tsx": {
				wrapped: [
					"chain.name",
					"chain.chain_id",
					'[member("scenario.name", name)]',
					"[...chainParts(chain), fixed` · `, untrusted(s.label)]",
					"[...failureSummary(failure), fixed`\\n点击查看这个节点的尝试`]",
				],
			},
			"monitor/NodeFilter.tsx": {
				wrapped: [
					"label",
					"label",
					"label",
					'[ member("package.name", g.entry.package), fixed`/`, member("package.node_type", g.entry.node), ]',
					"name",
				],
			},
			"monitor/RunPresetInfo.tsx": {
				wrapped: [
					"presetLabelParts(preset.name)",
					"presetLabelParts(preset.name)",
					"preset.name",
					"name",
				],
			},
			"monitor/Timeline.tsx": {
				wrapped: [
					"shortTitle",
					"label.name",
					"nodeNameParts(dispatcher)",
					"[ fixed`缩放到所选节点 `, ...nodeNameParts(selectedNode), ]",
					'[ fixed`缩放到所选节点 `, ...nodeNameParts(selectedNode), fixed`（`, untrusted(shortcutText("monitor-zoom-node")), fixed`）`, ]',
					"[fixed`由 `, ...nodeNameParts(dispatcher), fixed` 派发`]",
					"named ? [...name, fixed` · `, untrusted(title)] : [untrusted(title)],",
					'[ ...name, fixed` `, untrusted(title), fixed` `, untrusted(`${status.label}${progress ? ` ${PROGRESS_LABEL} ${progress}` : ""}`), ]',
					"[ ...name, fixed` · `, untrusted( `${attemptLabel(seg.attempt)} · ${SEGMENT_LABEL[seg.kind]} · ${formatDuration(seg.end - seg.start)}`, ), ]",
					"[fixed`由 `, ...from, fixed` 派发`]",
				],
				truncate: 1,
			},
			"presets/CopyPresetForm.tsx": { wrapped: ["preset.name"] },
			"presets/DeletePresetConfirm.tsx": { wrapped: ["preset.name"] },
			"presets/GoneParams.tsx": {
				wrapped: ["text", "error", "name", '[fixed`预设 `, member("param.name", name)]'],
			},
			"presets/RunPresetsDialog.tsx": {
				wrapped: [
					"receipt",
					"presetParamParts(p)",
					"problemsParts(preset.problems)",
					"problemsParts(preset.problems)",
					"scenarioName",
					"preset.name",
					"preset.description",
					"p.name",
					"preset.updated_by",
					'[ fixed`编辑 `, member("preset.name", preset.name), ]',
					'[ fixed`复制 `, member("preset.name", preset.name), ]',
					'[ fixed`删除 `, member("preset.name", preset.name), ]',
					'[fixed`预设 `, member("param.name", p.name)]',
				],
			},
			"presets/ScenarioWithPreset.tsx": {
				wrapped: ['[member("scenario.name", name)]', "presetLabelParts(preset.name)"],
			},
			"presets/SecretNameInput.tsx": {
				wrapped: ['[fixed`引用项目密钥 `, member("param.name", name)]'],
			},
			"routes/p/$project/_shell/runs/index.tsx": {
				wrapped: ['"scenario.name", o.name', '"scenario.name", o.name'],
			},
			"run-drawer/ParamField.tsx": {
				wrapped: [
					"error",
					"helpText",
					"name",
					"description",
					'revealed ? [fixed`隐藏 `, member("param.name", param.name)] : [fixed`临时显示 `, member("param.name", param.name), fixed` 5 秒`],',
				],
			},
			"run-drawer/PresetSelect.tsx": {
				wrapped: [
					'[ member("preset.name", preset.name), ...(preset.status === "invalid" ? [ fixed` · `, untrusted(PRESET_INVALID_LABEL), fixed`：`, untrusted(problemsText(preset.problems)), ] : []), ]',
				],
			},
			"run-drawer/RunDrawer.tsx": { wrapped: ["name", "description"] },
			"run-drawer/RunSummary.tsx": {
				wrapped: [
					"label.name",
					"chainParts(chain)",
					"chainParts(chain)",
					"[ ...nodeNameParts(node), fixed` `, untrusted(PROGRESS_LABEL), ]",
				],
			},
			"run-drawer/TriggerForm.tsx": { wrapped: ["rerunNotice", "p.node_id"] },
			"presets/preset-form.ts": {
				wrapped: ["presetParamParts(q)", "jsonParts(q.value)", "presetParamParts(q)"],
			},
			"tokens/TokensPanel.tsx": { truncate: 1 },
			"tokens/dialogs.tsx": { wrapped: ["token.name", '"token.name", token.name'] },
			"run-records/RunCard.tsx": {
				wrapped: [
					"joinParts(failedSubflows.map(listChainLabel), fixed`、`)",
					"listChainLabel(chain)",
				],
			},
			"run-records/RunHistoryTable.tsx": { wrapped: ["statusText(row.original)"] },
		},
	},
];

/**
 * 裸写进 JSX 也没关系的字段（不是成员或别人写的，或者不在 #714 这一部分的范围里、已有 issue）：`文件: 表达式` → 为什么。
 */
const BARE_ALLOWED = new Map<string, string>([
	["run-drawer/RunSummary.tsx: label.id", "链实例的短 ID，平台生成"],
	["monitor/Timeline.tsx: label.id", "链实例的短 ID，平台生成"],
	["versions/ConflictDialog.tsx: versioning.base.version", "场景版本号，平台生成的数字"],
	["versions/DraftBanner.tsx: versioning.base.version", "场景版本号，平台生成的数字"],
	["docs/DocsPage.tsx: p.title", "随控制面发布的用户文档的标题"],
	["dashboard/GettingStarted.tsx: step.title", "控制台自己的上手步骤"],
	["feishu-bots/dialogs.tsx: bot.name", "飞书机器人的名称：#714 第 3 部分"],
	["feishu-bots/dialogs.tsx: reference.node_id", "飞书机器人被引用的节点：#714 第 3 部分"],
	["feishu-bots/dialogs.tsx: s.name", "飞书机器人：#714 第 3 部分"],
	["routes/p/$project/_shell/feishu-bots.tsx: bot.name", "飞书机器人的名称：#714 第 3 部分"],
	["editor/inspector/FeishuBotSelect.tsx: b.name", "飞书机器人的名称：#714 第 3 部分"],
	["secrets/dialogs.tsx: secret.name", "密钥的名称：#714 第 3 部分"],
	["routes/p/$project/_shell/secrets.tsx: secret.name", "密钥的名称：#714 第 3 部分"],
	["routes/p/$project/_shell/secrets.tsx: secret.updated_by", "密钥的编辑人：#714 第 3 部分"],
	["tokens/dialogs.tsx: issued.name", "签发回执：本次操作本人刚起的名称"],
	["components/projects/NoProject.tsx: p.display_name", "项目的显示名称：#714 第 3 部分"],
	["components/projects/NoProject.tsx: p.id", "项目标识：小写字母、数字和连字符，库里有约束"],
	["components/projects/ProjectSwitcher.tsx: p.display_name", "项目的显示名称：#714 第 3 部分"],
	["components/projects/ProjectSwitcher.tsx: p.id", "项目标识：小写字母、数字和连字符，库里有约束"],
	["tokens/dialogs.tsx: p.display_name", "项目的显示名称：#714 第 3 部分"],
	["tokens/dialogs.tsx: p.id", "项目标识：小写字母、数字和连字符，库里有约束"],
	["components/account/AccountMenu.tsx: user.display_name", "当前登录的本人的显示名称"],
	["components/via-tag.tsx: session.title", "助手页的会话标题：#699 的范围"],
	["sessions/SessionList.tsx: session.title", "助手页的会话标题：#699 的范围"],
	["sessions/ResultsPanel.tsx: scenario.name", "助手页的会话结果：#699 的范围"],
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
]);

/** 配对的括号里的内容（`s[from]` 是紧跟在开括号后面的第一个字符）；跳过引号里的。 */
function balanced(s: string, from: number, open: string, close: string): string {
	let depth = 1;
	let quote: string | undefined;
	let i = from;
	for (; i < s.length && depth > 0; i++) {
		const c = s[i] as string;
		if (quote) {
			if (c === "\\") i++;
			else if (c === quote) quote = undefined;
		} else if (c === '"' || c === "'" || c === "`") quote = c;
		else if (c === open) depth++;
		else if (c === close) depth--;
	}
	return s.slice(from, i - 1);
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();

/** 一个源文件里经过组件的表达式和 Truncate untrusted 的个数。 */
function sitesIn(source: string): { wrapped: string[]; truncate: number } {
	const wrapped: string[] = [];
	for (const m of source.matchAll(/<UntrustedText\b/g)) {
		const end = source.indexOf("/>", m.index + m[0].length);
		const tag = source.slice(m.index + m[0].length, end);
		const prop = /\btext=\{/.exec(tag);
		if (prop)
			wrapped.push(
				squash(balanced(source, m.index + m[0].length + prop.index + prop[0].length, "{", "}")),
			);
	}
	for (const m of source.matchAll(/untrustedPlain\(/g)) {
		wrapped.push(squash(balanced(source, m.index + m[0].length, "(", ")")));
	}
	// 拼着别人写的名字的一句话（`<UntrustedParts parts={…} />`，名字在自己的边界上处理），记 `parts`。
	for (const m of source.matchAll(/<UntrustedParts\b/g)) {
		const end = source.indexOf("/>", m.index + m[0].length);
		const tag = source.slice(m.index + m[0].length, end);
		const prop = /\bparts=\{/.exec(tag);
		if (prop)
			wrapped.push(
				squash(balanced(source, m.index + m[0].length + prop.index + prop[0].length, "{", "}")),
			);
	}
	// 页头的标题是别人写的（`<PageHeader untrustedTitle title={…}>`），记 `title`。
	for (const m of source.matchAll(/<PageHeader\b/g)) {
		const end = source.indexOf(">", m.index + m[0].length);
		const tag = source.slice(m.index + m[0].length, end);
		const prop = /\btitle=\{/.exec(tag);
		if (/\buntrustedTitle\b/.test(tag) && prop)
			wrapped.push(
				squash(balanced(source, m.index + m[0].length + prop.index + prop[0].length, "{", "}")),
			);
	}
	// 成员写的一个字段（`<MemberText field=… text={…} />`，模式按字段表），记 `text`；
	// 一行里拼着几段的截断（`<Truncate parts={…} />`），记 `parts`。
	for (const [tagName, propName] of [
		["MemberText", "text"],
		["Truncate", "parts"],
	] as const) {
		for (const m of source.matchAll(new RegExp(`<${tagName}\\b`, "g"))) {
			const end = source.indexOf(">", m.index + m[0].length);
			const tag = source.slice(m.index + m[0].length, end);
			const prop = new RegExp(`\\b${propName}=\\{`).exec(tag);
			if (prop)
				wrapped.push(
					squash(balanced(source, m.index + m[0].length + prop.index + prop[0].length, "{", "}")),
				);
		}
	}
	// 纯文字出口里拼着几段（`untrustedPartsPlain(…)`）、成员写的一个字段（`memberPlain(field, text)`），记参数。
	for (const m of source.matchAll(/\b(?:untrustedPartsPlain|memberPlain)\(/g)) {
		wrapped.push(squash(balanced(source, m.index + m[0].length, "(", ")")));
	}
	const truncate = [...source.matchAll(/<Truncate\b[^>]*?\buntrusted\b/gs)].length;
	return { wrapped, truncate };
}

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
	});
}

const counted = (items: string[]) => {
	const counts = new Map<string, number>();
	for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
	return counts;
};

describe("别人写的文字经 UntrustedText 显示：清单", () => {
	for (const { area, files } of INVENTORY) {
		describe(area, () => {
			for (const [file, entry] of Object.entries(files)) {
				it(file, () => {
					const found = sitesIn(readFileSync(join(SRC, file), "utf8"));
					const have = counted(found.wrapped);
					for (const [expression, times] of counted(entry.wrapped ?? [])) {
						expect(
							have.get(expression) ?? 0,
							`${file}：「${expression}」应经过组件（${times} 处），现在 ${have.get(expression) ?? 0} 处`,
						).toBeGreaterThanOrEqual(times);
					}
					expect(found.truncate, `${file}：Truncate untrusted 的个数`).toBeGreaterThanOrEqual(
						entry.truncate ?? 0,
					);
				});
			}
		});
	}

	it("用了这套办法的文件都在清单里（新加显示这类文字的地方要记在清单里）", () => {
		const listed = new Set(INVENTORY.flatMap(({ files }) => Object.keys(files)));
		const unlisted = sourceFiles(SRC)
			.map((path) => relative(SRC, path))
			.filter((file) => !IMPLEMENTATION.has(file) && !listed.has(file))
			.filter((file) => {
				const found = sitesIn(readFileSync(join(SRC, file), "utf8"));
				return found.wrapped.length > 0 || found.truncate > 0;
			});
		expect(
			unlisted,
			"这些文件用了 UntrustedText / untrustedPlain / Truncate untrusted，请记进清单",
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
		const bare =
			/(^|[^=\w$])\{\s*([a-zA-Z_][\w?.]*\.(?:name|display_name|description|note|title|node_id|id|orchestration_name|updated_by|version|chain_name|subflow_name))\s*\}/g;
		const found = sourceFiles(SRC)
			.filter((path) => path.endsWith(".tsx"))
			.map((path) => relative(SRC, path))
			.filter((file) => !IMPLEMENTATION.has(file))
			.flatMap((file) => {
				const source = readFileSync(join(SRC, file), "utf8");
				return [...source.matchAll(bare)].flatMap((m) => {
					const expression = m[2] as string;
					if (/^[A-Z][A-Z_]*\./.test(expression)) return [];
					const before = source.slice(0, m.index + (m[1] as string).length);
					const tag = before.slice(before.lastIndexOf("<"));
					if (/^<Truncate\b[^>]*\buntrusted\b[^>]*>\s*$/s.test(tag)) return [];
					// 注释里的例子不算。
					const line = before.slice(before.lastIndexOf("\n") + 1);
					if (/^\s*(?:\*|\/\/)/.test(line)) return [];
					return [`${file}: ${expression}`];
				});
			});
		expect(
			found.filter((site) => !BARE_ALLOWED.has(site)),
			"这些成员字段直接写进了 JSX：改用 MemberText / member(…) / Truncate untrusted，或者在 BARE_ALLOWED 里写明为什么不是成员写的",
		).toEqual([]);
	});

	it("清单里的文件都存在", () => {
		for (const { files } of INVENTORY) {
			for (const file of Object.keys(files)) {
				expect(() => readFileSync(join(SRC, file), "utf8"), file).not.toThrow();
			}
		}
	});
});
