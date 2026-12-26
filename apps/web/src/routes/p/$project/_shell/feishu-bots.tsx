import {
	type FeishuBotView,
	type FeishuLastDelivery,
	type FeishuTestResult,
	feishuBotsApi,
} from "@sfly/schema";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { notify } from "#/components/feedback/notify";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { StatusPill } from "#/components/status";
import { MemberText, UntrustedText } from "#/components/untrusted-text";
import {
	DeleteBotDialog,
	RegisterBotDialog,
	ReplaceWebhookDialog,
	SignatureDialog,
} from "#/feishu-bots/dialogs";
import { testResultCodes } from "#/feishu-bots/test-result";
import { apiQuery, callApi } from "#/lib/api";
import { DELIVERY, FEISHU_BOT_SETUP, PAGE } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { STATUS_POLL_MS } from "#/lib/polling";
import { hasScope, useProject, useProjectScopes } from "#/lib/project";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import { BotIcon } from "@/components/ui/icon";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Truncate } from "@/components/ui/truncate";

export const Route = createFileRoute("/p/$project/_shell/feishu-bots")({
	staticData: { crumb: PAGE.feishuBots },
	component: FeishuBotsPage,
});

const botRowPrimary = (name: string) =>
	document.querySelector<HTMLElement>(`[data-bot="${CSS.escape(name)}"] [data-list-primary]`);

/**
 * 飞书机器人管理页（ADR 0020、ADR 0037）：登记、替换 Webhook 地址、设置签名密钥、删除、发送测试消息；
 * 每个机器人显示最近一次投递的时间和结果，以及积压（还在排队的消息）的条数，定时重新查询。
 * 这四个操作都要项目的「管理」范围（#1074）：没有的人只看列表，不显示操作和测试结果一列。
 */
function FeishuBotsPage() {
	const project = useProject();
	const bots = useQuery({
		...apiQuery(feishuBotsApi.list, { params: { project } }),
		refetchInterval: STATUS_POLL_MS,
	});
	const [registering, setRegistering] = useState(false);
	const manage = hasScope(useProjectScopes(), "manage");
	return (
		<Page>
			<PageHeader
				title={PAGE.feishuBots}
				count={bots.data?.bots.length}
				actions={
					manage &&
					bots.data &&
					bots.data.bots.length > 0 && (
						<Button variant="primary" onClick={() => setRegistering(true)}>
							登记机器人
						</Button>
					)
				}
			/>
			<Panel>
				<QueryView
					query={bots}
					loading={<TableSkeleton columns={8} />}
					errorTitle="无法加载飞书机器人"
					isEmpty={(d) => d.bots.length === 0}
					empty={
						<EmptyState
							icon={<BotIcon />}
							title="还没有登记飞书机器人"
							description={`${FEISHU_BOT_SETUP.add}通知由控制面直接发给飞书，Agent 不需要访问外网。${FEISHU_BOT_SETUP.signature}`}
						>
							{manage && (
								<Button variant="primary" onClick={() => setRegistering(true)}>
									登记机器人
								</Button>
							)}
						</EmptyState>
					}
				>
					{(data) => <BotTable bots={data.bots} manage={manage} />}
				</QueryView>
			</Panel>
			{!manage && (
				<p className="m-0 mt-3 text-caption text-muted-foreground">{FEISHU_BOT_SETUP.manageOnly}</p>
			)}
			<RegisterBotDialog
				open={registering}
				onOpenChange={setRegistering}
				focusAfter={botRowPrimary}
			/>
		</Page>
	);
}

function BotTable({ bots, manage }: { bots: FeishuBotView[]; manage: boolean }) {
	return (
		// SPEC 5.6 单元左右 16 在这个宽度下放不下：这一张表单元格收窄到左右 12（宽 1092 的内容区里 8 列 + 四个操作按钮）。
		// 1280–1599 的内容区要同时放得下：名称（唯一 grow，最少 12rem）、Webhook（最少 15rem）、最近投递（最少 10rem）和四个操作按钮，
		// 所以操作列在这段宽度让按钮排成两行（≥1600 恢复一行），最后一个「删除」始终在面板内点得到（#1399）。
		<Table aria-label="飞书机器人列表" className="[&_:is(th,td)]:px-3">
			<TableHeader>
				<TableRow>
					<TableHead width="grow" className="min-w-48">
						名称
					</TableHead>
					<TableHead width="fit" className="min-w-60">
						Webhook 地址
					</TableHead>
					<TableHead width="fit">签名</TableHead>
					<TableHead width="fit" className="min-w-40 whitespace-normal">
						最近投递
					</TableHead>
					<TableHead width="fit">积压</TableHead>
					<TableHead width="fit">登记时间</TableHead>
					{manage && <TableHead>测试结果</TableHead>}
					{manage && (
						<TableHead width="fit">
							<span className="sr-only">操作</span>
						</TableHead>
					)}
				</TableRow>
			</TableHeader>
			<TableBody>
				{bots.map((bot) => (
					<BotRow key={bot.name} bot={bot} manage={manage} />
				))}
			</TableBody>
		</Table>
	);
}

function BotRow({ bot, manage }: { bot: FeishuBotView; manage: boolean }) {
	const project = useProject();
	const [replacing, setReplacing] = useState(false);
	const [signing, setSigning] = useState(false);
	const [deleting, setDeleting] = useState(false);
	// 测试结果只在这个页面里显示：不经过发送队列，也不保存。
	const test = useMutation({
		mutationFn: () => callApi(feishuBotsApi.test, { params: { project, name: bot.name } }),
		onError: (error) => notify.error("发送测试消息失败", { description: error.message }),
	});
	return (
		<TableRow data-list-item="" data-bot={bot.name}>
			{/* 名称列是唯一的 grow 列（吃掉剩余宽度）；最多两行、超长中英文任意处折行，极端名称也不再一字一行把整行撑高，
			   更不会撑宽表格把「删除」挤出面板（#1399）。全文在 title 与 DOM 里。 */}
			<TableCell width="grow" className="min-w-48 font-mono font-semibold">
				<div
					title={untrustedPlain(bot.name)}
					className="line-clamp-2 wrap-anywhere whitespace-normal"
				>
					<MemberText field="feishu_bot.name" text={bot.name} />
				</div>
			</TableCell>
			<TableCell width="fit" className="min-w-60 font-mono text-mono text-ink-subtle">
				{/* 地址很长（打码后仍是整条 URL）：单行截断，真被截断时悬停或聚焦弹出全文（Tip 029）；不把操作列挤出面板。 */}
				<Truncate className="max-w-80">{bot.webhook_url}</Truncate>
			</TableCell>
			<TableCell width="fit" className="text-meta">
				<SignatureState configured={bot.signature} />
			</TableCell>
			<TableCell width="fit" className="min-w-40 whitespace-normal text-meta">
				<LastDelivery delivery={bot.last_delivery} />
			</TableCell>
			<TableCell width="fit">
				<Backlog count={bot.backlog} />
			</TableCell>
			<TableCell width="fit" className="font-mono text-mono text-muted-foreground tabular-nums">
				{formatDateTime(bot.created_at)}
			</TableCell>
			{manage && (
				<>
					<TableCell className="text-meta">
						<div aria-live="polite">
							{test.isPending ? (
								<StatusPill kind="running">发送中</StatusPill>
							) : test.data ? (
								<TestResult result={test.data} />
							) : (
								<span className="text-muted-foreground">未测试</span>
							)}
						</div>
					</TableCell>
					<TableCell width="fit" className="text-right">
						<div className="flex flex-nowrap justify-end gap-2 max-[1599px]:w-48 max-[1599px]:flex-wrap">
							<Button
								size="sm"
								data-list-primary
								disabled={test.isPending}
								onClick={() => test.mutate()}
							>
								发送测试消息
							</Button>
							<Button size="sm" variant="ghost" onClick={() => setReplacing(true)}>
								替换地址
							</Button>
							<Button size="sm" variant="ghost" onClick={() => setSigning(true)}>
								{bot.signature ? "替换签名" : "设置签名"}
							</Button>
							<Button size="sm" variant="danger" onClick={() => setDeleting(true)}>
								删除
							</Button>
						</div>
						<ReplaceWebhookDialog
							bot={bot}
							open={replacing}
							onOpenChange={setReplacing}
							onReplaced={() => test.reset()}
						/>
						<SignatureDialog
							bot={bot}
							open={signing}
							onOpenChange={setSigning}
							onReplaced={() => test.reset()}
						/>
						<DeleteBotDialog bot={bot} open={deleting} onOpenChange={setDeleting} />
					</TableCell>
				</>
			)}
		</TableRow>
	);
}

/**
 * 最近一次投递：控制面每向飞书发一次请求记一次，所以一条消息还在重试时这里已经是失败（积压里能看到它在排队）。
 * 失败写着中文原因和下一步。
 */
function LastDelivery({ delivery }: { delivery: FeishuLastDelivery | null }) {
	if (!delivery) return <span className="text-muted-foreground">尚无投递</span>;
	return (
		<div className="flex flex-col gap-1">
			<div className="flex items-center gap-2">
				<StatusPill kind={delivery.ok ? "ok" : "danger"}>
					{delivery.ok ? DELIVERY.delivered : DELIVERY.failed}
				</StatusPill>
				<span className="font-mono text-mono-sm text-muted-foreground tabular-nums">
					{formatDateTime(delivery.at)}
				</span>
			</div>
			{delivery.message && (
				<div className="text-foreground wrap-anywhere">
					<UntrustedText text={delivery.message} />
				</div>
			)}
		</div>
	);
}

/**
 * 有没有登记签名密钥（#478）：接口只给这个，不给密钥本身。登记了的机器人每次发消息都带时间戳和签名，
 * 飞书群里开了「签名校验」时它才收得到。
 */
function SignatureState({ configured }: { configured: boolean }) {
	return configured ? (
		<span className="text-ink-subtle">已设置</span>
	) : (
		<span className="text-muted-foreground">未设置</span>
	);
}

/** 积压：还在排队、没有结果的消息条数（包括等着重试的）；有积压时用警告色。 */
function Backlog({ count }: { count: number }) {
	if (count === 0) {
		return <span className="font-mono text-mono text-muted-foreground tabular-nums">0</span>;
	}
	return (
		<StatusPill kind="warn" className="tabular-nums">
			{count} 条
		</StatusPill>
	);
}

/** 测试消息的结果：成功，或失败的中文原因、下一步和飞书的错误码。 */
function TestResult({ result }: { result: FeishuTestResult }) {
	if (result.ok) {
		return (
			<StatusPill kind="ok">
				<UntrustedText text={result.message} />
			</StatusPill>
		);
	}
	const codes = testResultCodes(result);
	return (
		<div className="flex flex-col gap-1">
			<StatusPill kind="danger">测试失败</StatusPill>
			<div className="text-foreground">
				<UntrustedText text={result.message} />
			</div>
			{result.next_step && (
				<div className="text-ink-subtle">
					下一步：
					<UntrustedText text={result.next_step} />
				</div>
			)}
			{codes.length > 0 && (
				<div className="font-mono text-mono-sm text-muted-foreground">{codes.join(" · ")}</div>
			)}
		</div>
	);
}
