import { Link } from "@tanstack/react-router";
import { cn } from "#/lib/cn";
import { INLINE_LINK } from "#/lib/inline-link";
import { titleTracking } from "#/lib/typography";
import { ActivityIcon, BotIcon, WorkflowIcon } from "@/components/ui/icon";
import { OriginNotice } from "./OriginNotice";

/** 左侧品牌区列出的三件平台能力：固定文案，点名分别是哪一步（不是营销话术）。 */
const HIGHLIGHTS = [
	{
		icon: WorkflowIcon,
		title: "场景编排",
		detail: "把节点包连成可重复执行的场景，按版本保存和回滚。",
	},
	{
		icon: BotIcon,
		title: "Agent 调度",
		detail: "运行交给在线 Agent 的槽位执行，离线时任务排队等待。",
	},
	{
		icon: ActivityIcon,
		title: "运行监控",
		detail: "实时日志、链路进度与失败原因，在同一个页面里看全。",
	},
] as const;

/**
 * 登录页和初始化页的外框（全屏，不带侧边栏和顶栏）：沉底 --background 上左右分栏——
 * 左侧是品牌、平台简介与三件能力（固定文案），右侧是一张实体深色表单卡（`--card` + 1px 描边 + p-8）。
 * 窄屏（< lg）收起左栏，只在表单卡上方留一行品牌，自然收成单列。
 * 页面内容（表单）由使用方给出；`footer` 放卡片下面的指路（去登录、去初始化）。
 */
export function AuthPage({
	title,
	description,
	children,
	footer,
}: {
	title: string;
	description?: React.ReactNode;
	children: React.ReactNode;
	footer?: React.ReactNode;
}) {
	return (
		<main className="fixed inset-0 isolate overflow-auto bg-background">
			<div className="mx-auto grid min-h-full w-full max-w-6xl items-center gap-10 px-6 py-12 lg:grid-cols-[minmax(0,1fr)_420px] lg:gap-16 lg:px-10">
				<div className="hidden min-w-0 flex-col gap-8 lg:flex">
					<div className="flex items-center gap-3">
						<span className="grid size-10 flex-none place-items-center rounded-lg bg-primary font-mono text-lead text-primary-foreground">
							sf
						</span>
						<div className="leading-tight">
							<span className="block text-lead text-foreground">sfly</span>
							<span className="block text-caption text-muted-foreground">测试编排平台</span>
						</div>
					</div>
					<div className="flex max-w-xl flex-col gap-3">
						<h2 className="m-0 text-section text-foreground">把压测与巡检编排成可重复运行的场景</h2>
						<p className="m-0 text-body text-ink-subtle">
							节点包提供能力，场景把它们连成链路，由 Agent
							执行；每一次运行的时间线、日志和失败原因都留在控制台里。
						</p>
					</div>
					<ul className="m-0 flex list-none flex-col gap-3 p-0">
						{HIGHLIGHTS.map(({ icon: Icon, title: label, detail }) => (
							<li
								key={label}
								className="flex items-start gap-3 rounded-lg border border-border bg-card p-4"
							>
								<span className="grid size-8 flex-none place-items-center rounded-md border border-border bg-muted text-(--primary)">
									<Icon aria-hidden="true" className="size-4" />
								</span>
								<span className="flex min-w-0 flex-1 flex-col gap-1">
									<span className="text-body-strong text-foreground">{label}</span>
									<span className="text-meta text-muted-foreground">{detail}</span>
								</span>
							</li>
						))}
					</ul>
				</div>
				<div className="relative mx-auto flex w-full min-w-0 max-w-105 flex-col gap-4">
					<div className="flex items-center gap-3 lg:hidden">
						<span className="grid size-8 flex-none place-items-center rounded-lg bg-primary font-mono text-lead text-primary-foreground">
							sf
						</span>
						<div className="leading-tight">
							<span className="block text-body font-semibold text-foreground">sfly</span>
							<span className="block text-caption text-muted-foreground">测试编排平台</span>
						</div>
					</div>
					<OriginNotice />
					<section
						aria-labelledby="auth-title"
						className="flex flex-col gap-5 rounded-xl border border-border bg-card p-6 shadow-card sm:p-8"
					>
						<div className="flex flex-col gap-2">
							<h1
								id="auth-title"
								className={cn("m-0 text-title text-foreground", titleTracking(title))}
							>
								{title}
							</h1>
							{description && <p className="m-0 text-body text-ink-subtle">{description}</p>}
						</div>
						{children}
					</section>
					{footer && <p className="m-0 text-body text-muted-foreground">{footer}</p>}
				</div>
			</div>
		</main>
	);
}

/** 卡片下面的指路链接。 */
export function AuthLink({ to, children }: { to: "/login" | "/setup"; children: React.ReactNode }) {
	return (
		<Link to={to} className={INLINE_LINK}>
			{children}
		</Link>
	);
}
