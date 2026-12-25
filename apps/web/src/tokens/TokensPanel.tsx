import type { TokenView } from "@sfly/schema";
import type { UseQueryResult } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Banner } from "#/components/feedback/banner";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { StatusPill } from "#/components/status";
import { cn } from "#/lib/cn";
import { SCOPE_SEPARATOR, scopeLabels, TOKEN_STATE_LABEL } from "#/lib/copy";
import { formatDateTimeWithYear } from "#/lib/format";
import { useNow } from "#/lib/use-now";
import { Button } from "@/components/ui/button";
import { KeyRoundIcon } from "@/components/ui/icon";
import { KindChip } from "@/components/ui/small-parts";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";
import { Truncate } from "@/components/ui/truncate";
import { IssueTokenDialog, RevokeTokenDialog, type TokenOwner } from "./dialogs";
import { hasAllScopes, splitByState, type TokenState, tokenState } from "./state";

/**
 * 令牌页的内容（个人令牌页和项目令牌页共用）：列出有效的令牌，已吊销、已过期的收在下面点开再列（#1077）；签发、吊销。
 * 控制面只存哈希和前缀，所以列表里只有名称、前缀、范围、时间；原值只在签发那一刻的弹窗里出现一次。
 */
export function TokensPage({
	owner,
	tokens,
	title,
	description,
	intro,
	pending = false,
	blocked,
	blockedAction,
}: {
	owner: TokenOwner;
	/** 列表的查询：个人令牌和项目令牌是两个接口，由各自的路由发出。 */
	tokens: UseQueryResult<{ tokens: TokenView[] }>;
	title: string;
	description?: React.ReactNode;
	/** 表格上方的说明。 */
	intro: React.ReactNode;
	/** 列表的查询还没决定发不发（项目清单还没读到）：先显示骨架。 */
	pending?: boolean;
	/** 不读列表时代替它的内容（没有「管理」范围，#1075）；有它就不显示签发按钮。 */
	blocked?: React.ReactNode;
	/** 没有「管理」范围时页头的按钮（去项目设置）。 */
	blockedAction?: React.ReactNode;
}) {
	const personal = owner.kind === "personal";
	const [issuing, setIssuing] = useState(false);
	// 「签发令牌」按钮：弹窗关掉时焦点交还给它（空列表里是空状态里的那个，签发之后列表有了内容就是页头的那个，同一时刻只有一个）。
	const issueButtonRef = useRef<HTMLButtonElement>(null);
	const list = tokens.data?.tokens;
	// 页头的数是有效的个数（过期按会走动的当前时间算，和表格同一个）。
	const now = useNow(true);
	const liveCount = list && splitByState(list, now).live.length;
	const issueButton = (
		<Button ref={issueButtonRef} variant="primary" onClick={() => setIssuing(true)}>
			签发令牌
		</Button>
	);
	return (
		<Page>
			<PageHeader
				title={title}
				count={liveCount}
				countClassName="text-ink-subtle"
				description={description}
				actions={blocked ? blockedAction : list && list.length > 0 && issueButton}
			/>
			{!blocked && (
				<Banner tone="info" title="令牌说明" className="mb-3">
					{intro}
				</Banner>
			)}
			{blocked || (
				<Panel className="@container">
					{(pending && <TableSkeleton columns={8} />) || (
						<QueryView
							query={tokens}
							loading={<TableSkeleton columns={8} />}
							errorTitle="无法加载令牌"
							isEmpty={(d) => d.tokens.length === 0}
							empty={
								<EmptyState
									icon={<KeyRoundIcon />}
									title={personal ? "还没有个人令牌" : "这个项目还没有项目令牌"}
									description={
										personal
											? "在命令行里运行 sfly login 会自动签发一个；也可以在这里签发，给 API 客户端或脚本用。"
											: "给自动化或自建页面签发一个：它属于项目，不属于某个人。"
									}
								>
									{issueButton}
								</EmptyState>
							}
						>
							{(data) => <TokenList owner={owner} tokens={data.tokens} now={now} />}
						</QueryView>
					)}
				</Panel>
			)}
			<IssueTokenDialog
				owner={owner}
				open={issuing}
				onOpenChange={setIssuing}
				returnFocus={issueButtonRef}
			/>
		</Page>
	);
}

/**
 * 名称列最窄 11rem（十来个汉字）：名称是认令牌的主要依据，不让别的列把它挤没。**只在窄于 1280 的窗口里起作用**：
 * 1280 宽下其他列加起来给名称留的宽度本来就不窄于它（范围列限宽折行、三个时间列折成两行，见下面），不靠这个下限；更窄的窗口里其他列放不下时表格
 * 横向滚动、名称仍不窄于它。更窄宽度没有用例：「窄窗口要横向滚动」不是定下来的行为，只是名称不被挤没的代价。
 */
const NAME_COLUMN = "min-w-44";

/**
 * 三个时间列（创建、最后使用、过期，带年份的「2026-01-01 08:00」）：面板窄于 1060px（名称列最窄、别的列都不折行时表格的宽度，
 * 加两像素的边框）时日期和时间折成两行，每列从 136px 缩到 96px。不折的话 1280 宽（面板 991px）下只要有一个用过的令牌、
 * 有过期时间，表格就比面板宽 62px，「操作」列和「吊销」被推到右边看不到。折行靠 `whitespace-normal`：列是 `w-px`（按内容收紧），
 * 取最小内容宽度。**只允许在日期和时间之间的空格处断开**：日期（`2026-01-01`）和时间（`08:00`）各包一个不换行的元素（{@link DateTime}）；
 * 不包的话浏览器在连字符后面也能断行，三列被收到 72px，一格折成「2026-」「01-01」「08:00」三行，年份后面就断开了。
 */
const DATE_CELL =
	"font-mono text-mono-sm text-muted-foreground tabular-nums @max-[1060px]:whitespace-normal";

/** 「2026-01-01 08:00」：日期和时间各不换行，中间是普通的空格（窄的时候只在这里折成两行，见 {@link DATE_CELL}）。 */
function DateTime({ value }: { value: string }) {
	const [date, time] = formatDateTimeWithYear(value).split(" ");
	return (
		<>
			<span className="whitespace-nowrap">{date}</span>{" "}
			<span className="whitespace-nowrap">{time}</span>
		</>
	);
}

const STATE_KIND = { active: "ok", expired: "warn", revoked: "skipped" } as const;

/**
 * 「全部范围」的说明：个人令牌使用时还会和当时的角色取交集（同签发弹窗里的说法）；项目令牌能签的全部是除「管理」之外的五个。
 */
const ALL_SCOPES_NOTE = {
	personal: "使用时和你当时的角色取交集",
	project: "项目令牌不能带「管理」",
} as const;

/**
 * 有效的令牌一张表；已吊销、已过期的收起，表格下面一行「已吊销或过期的 N 个」点开再列（只读，状态照旧写明）。
 * 过期是按时间算的：用会走动的当前时间，页面放着不动，到期的令牌也会挪到下面去。
 */
function TokenList({
	owner,
	tokens,
	now,
}: {
	owner: TokenOwner;
	tokens: TokenView[];
	now: number;
}) {
	const personal = owner.kind === "personal";
	const { live, past } = splitByState(tokens, now);
	const [showPast, setShowPast] = useState(false);
	return (
		<>
			{live.length > 0 ? (
				<TokenTable
					owner={owner}
					tokens={live}
					now={now}
					label={personal ? "个人令牌列表" : "项目令牌列表"}
				/>
			) : (
				<p className="m-0 px-4 py-6 text-center text-body text-muted-foreground">
					{personal ? "没有有效的个人令牌。" : "没有有效的项目令牌。"}
				</p>
			)}
			{past.length > 0 && (
				<div className="flex items-center justify-between gap-2 border-t border-border px-2 py-2">
					<Button
						size="sm"
						variant="ghost"
						aria-expanded={showPast}
						onClick={() => setShowPast((shown) => !shown)}
					>
						<span className="tabular-nums">
							{showPast ? "收起已吊销或过期的令牌" : `已吊销或过期的 ${past.length} 个`}
						</span>
					</Button>
					{showPast && (
						<span className="pr-2 text-caption text-muted-foreground">
							已展开 · 只读，不能再使用
						</span>
					)}
				</div>
			)}
			{showPast && past.length > 0 && (
				<TokenTable owner={owner} tokens={past} now={now} label="已吊销或过期的令牌" />
			)}
		</>
	);
}

function TokenTable({
	owner,
	tokens,
	now,
	label,
}: {
	owner: TokenOwner;
	tokens: TokenView[];
	now: number;
	label: string;
}) {
	const personal = owner.kind === "personal";
	return (
		// SPEC 5.6 单元左右 16 在这个宽度下放不下：这一张表 9 列 + 三个时间（mono 12/16 各 16 个字符），单元格收窄到左右 8
		// （4px 网格上比 10 还紧一档）：左右 12 时名称列到了下限 11rem 还差 2px（Geist Mono 加载后三个时间列各 139px，
		// 表格 1077 > 面板 1075），「吊销」被推出面板（#1399）。1920 下名称列按 grow 把多出来的宽度吃掉。
		<Table aria-label={label} className="[&_:is(th,td)]:px-2">
			<TableHeader>
				<TableRow>
					<TableHead width="grow" className={NAME_COLUMN}>
						名称
					</TableHead>
					<TableHead width="fit">前缀</TableHead>
					<TableHead width="fit">范围</TableHead>
					{personal && <TableHead width="fit">限定项目</TableHead>}
					{!personal && <TableHead width="fit">签发人</TableHead>}
					<TableHead width="fit">创建时间</TableHead>
					<TableHead width="fit">最后使用</TableHead>
					<TableHead width="fit">过期时间</TableHead>
					<TableHead width="fit">状态</TableHead>
					<TableHead width="fit" className="text-right">
						操作
					</TableHead>
				</TableRow>
			</TableHeader>
			<TableBody>
				{tokens.map((token) => (
					<TokenRow key={token.id} owner={owner} token={token} state={tokenState(token, now)} />
				))}
			</TableBody>
		</Table>
	);
}

/** 范围一列：每个范围一枚标签（12/16，和设计的作用域标签同一级）；全部范围写成一枚「全部范围」标签，展开的范围给悬停和读屏。 */
function ScopeTags({
	owner,
	scopes,
	live,
}: {
	owner: TokenOwner;
	scopes: string[];
	live: boolean;
}) {
	const tone = !live && "text-muted-foreground";
	if (hasAllScopes(owner.kind, scopes)) {
		const note = `${scopeLabels(scopes).join(SCOPE_SEPARATOR)}；${ALL_SCOPES_NOTE[owner.kind]}`;
		return (
			<KindChip title={note} className={tone || undefined}>
				全部范围
				<span className="sr-only">（{note}）</span>
			</KindChip>
		);
	}
	const labels = scopeLabels(scopes);
	return (
		<span className="flex w-max flex-wrap gap-1">
			{labels.map((label, i) => (
				<KindChip key={label} className={cn("px-1", tone)}>
					{label}
					{i < labels.length - 1 && <span className="sr-only">{SCOPE_SEPARATOR}</span>}
				</KindChip>
			))}
		</span>
	);
}

function TokenRow({
	owner,
	token,
	state,
}: {
	owner: TokenOwner;
	token: TokenView;
	state: TokenState;
}) {
	const [revoking, setRevoking] = useState(false);
	// 已吊销、已过期的行淡一档：它们只是记录，不再能用。
	const live = state === "active";
	return (
		<TableRow data-token={token.name} data-state={state}>
			<TableCell
				width="grow"
				className={cn(NAME_COLUMN, "font-semibold", !live && "text-muted-foreground")}
			>
				{/* 项目令牌按项目列出，别的管理员也看得到：名称经字段表。 */}
				<Truncate untrusted>{token.name}</Truncate>
			</TableCell>
			<TableCell
				width="fit"
				data-slot="token-prefix"
				className="font-mono text-mono-sm text-ink-subtle"
			>
				<Truncate className="max-w-32">{`${token.prefix}…`}</Truncate>
			</TableCell>
			<TableCell width="fit" className="text-caption">
				<ScopeTags owner={owner} scopes={token.scopes} live={live} />
			</TableCell>
			{owner.kind === "personal" && (
				<TableCell width="fit" className="font-mono text-mono text-ink-subtle">
					{token.project ?? <span className="font-sans text-muted-foreground">不限定</span>}
				</TableCell>
			)}
			{owner.kind === "project" && (
				// 项目令牌属于项目，不随签发人失效（他被停用、移出项目之后照样有效）：这一列记着是谁签发的。
				<TableCell width="fit" data-slot="token-issuer" className="text-meta text-ink-subtle">
					{token.issued_by ?? <span className="text-muted-foreground">未记录</span>}
				</TableCell>
			)}
			<TableCell width="fit" className={DATE_CELL}>
				<DateTime value={token.created_at} />
			</TableCell>
			<TableCell width="fit" className={DATE_CELL}>
				{token.last_used_at ? (
					<DateTime value={token.last_used_at} />
				) : (
					<span className="font-sans">从未使用</span>
				)}
			</TableCell>
			<TableCell width="fit" className={DATE_CELL}>
				{token.expires_at ? (
					<DateTime value={token.expires_at} />
				) : (
					<span className="font-sans">不过期</span>
				)}
			</TableCell>
			<TableCell width="fit">
				<StatusPill kind={STATE_KIND[state]}>{TOKEN_STATE_LABEL[state]}</StatusPill>
			</TableCell>
			<TableCell width="fit" className="text-right">
				{/* 固定一个按钮的高度：没有吊销按钮的行（已吊销、已过期）和有按钮的行一样高。 */}
				<div className="flex h-7 items-center justify-end">
					{live && (
						<>
							<Button size="sm" variant="danger" onClick={() => setRevoking(true)}>
								吊销
							</Button>
							<RevokeTokenDialog
								owner={owner}
								token={token}
								open={revoking}
								onOpenChange={setRevoking}
							/>
						</>
					)}
				</div>
			</TableCell>
		</TableRow>
	);
}
