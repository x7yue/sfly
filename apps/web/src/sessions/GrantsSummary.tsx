import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { SESSION } from "#/lib/copy";
import { Button } from "@/components/ui/button";

const COPY = SESSION.grants.summary;

/** 摘要里的现在的权限：密钥开没开、另加勾选了几个场景、勾选的 Agent 和机器人的名字。 */
export interface GrantsNow {
	secrets: boolean;
	scenarios: number;
	agents: readonly string[];
	bots: readonly string[];
}

/** 名字（Agent、机器人报的名字）一个个经不可信文字组件，用「、」隔开。 */
function names(list: readonly string[]): ReactNode {
	return list.map((name, index) => (
		// biome-ignore lint/suspicious/noArrayIndexKey: 名字可能重复，按顺序显示
		<span key={index}>
			{index > 0 && "、"}
			<UntrustedText text={name} />
		</span>
	));
}

/** 一行摘要的四段（#1083）。 */
function SummaryLine({ now }: { now: GrantsNow }) {
	return (
		<span data-testid="grants-summary-line" className="min-w-0 wrap-anywhere text-fg-2">
			{now.secrets ? COPY.secretsOn : COPY.secretsOff}
			{" · "}
			{now.scenarios === 0 ? COPY.scenariosNone : COPY.scenarios(now.scenarios)}
			{" · "}
			{now.agents.length === 0 ? (
				<span className="text-warn-fg">{COPY.agentsNone}</span>
			) : (
				<>
					{COPY.agents}
					{names(now.agents)}
				</>
			)}
			{" · "}
			{now.bots.length === 0 ? (
				COPY.botsNone
			) : (
				<>
					{COPY.bots}
					{names(now.bots)}
				</>
			)}
		</span>
	);
}

/**
 * 会话的权限默认收成一行摘要（#1083）：「联调时可以使用项目密钥」和三组勾选（场景、Agent、机器人）现在是什么，后面一个「修改」。
 * 点开才是原来的开关和勾选，每组的说明跟着展开，不常驻：助手页的会话列表、会话页的「成果」不再被几段说明挤到首屏下面。
 * 建会话的表单和会话页共用；展开的内容由调用方给（`children`）。
 */
export function GrantsSummary({
	now,
	children,
	className,
}: {
	now: GrantsNow;
	children: ReactNode;
	className?: string;
}) {
	const [open, setOpen] = useState(false);
	const bodyId = useId();
	const labelId = useId();
	return (
		<section aria-labelledby={labelId} data-testid="grants-summary" className={className}>
			{/* 标题和「修改」一行，摘要另起一行占满宽度：会话页右栏只有 18rem，挤在中间会折成很窄的一条。 */}
			<div className="flex items-center gap-2 text-xs">
				<span id={labelId} className="font-medium text-fg-1">
					{COPY.label}
				</span>
				<Button
					type="button"
					variant="ghost"
					size="sm"
					data-testid="grants-summary-toggle"
					aria-expanded={open}
					aria-controls={open ? bodyId : undefined}
					className="ml-auto flex-none"
					onClick={() => setOpen((v) => !v)}
				>
					{open ? COPY.collapse : COPY.edit}
					<ChevronDownIcon
						aria-hidden
						className="transition-[rotate] duration-(--motion-base) motion-reduce:transition-none"
						style={{ rotate: open ? "180deg" : "0deg" }}
					/>
				</Button>
			</div>
			<p className="m-0 text-xs">
				<SummaryLine now={now} />
			</p>
			{open && (
				<div id={bodyId} className="mt-2 flex flex-col gap-3">
					{children}
				</div>
			)}
		</section>
	);
}
