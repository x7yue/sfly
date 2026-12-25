import { Link } from "@tanstack/react-router";
import { cn } from "#/lib/cn";
import { INLINE_LINK } from "#/lib/inline-link";
import { titleTracking } from "#/lib/typography";
import { OriginNotice } from "./OriginNotice";

/**
 * 登录页和初始化页的外框（全屏，不带侧边栏和顶栏）：顶部一层柔光（`.glow-top`，低装饰模式下隐藏），居中的一张卡片，上面是标志和标题。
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
		<main className="fixed inset-0 isolate grid place-items-center overflow-auto bg-background px-4 py-10">
			<div aria-hidden className="glow-top pointer-events-none absolute inset-x-0 top-0 h-90" />
			<div className="relative flex w-full max-w-95 flex-col gap-5">
				<div className="flex items-center gap-2.5">
					<span className="grid size-8 flex-none place-items-center rounded-lg bg-primary font-mono text-lead text-primary-foreground">
						sf
					</span>
					<div className="leading-tight">
						<span className="block text-body font-semibold">sfly</span>
						<span className="block text-caption text-muted-foreground">测试编排平台</span>
					</div>
				</div>
				<OriginNotice />
				<section
					aria-labelledby="auth-title"
					className="flex flex-col gap-4 rounded-lg border border-border bg-card p-6"
				>
					<div className="flex flex-col gap-1">
						<h1 id="auth-title" className={cn("m-0 text-title text-foreground", titleTracking(title))}>
							{title}
						</h1>
						{description && <p className="m-0 text-body text-ink-subtle">{description}</p>}
					</div>
					{children}
				</section>
				{footer && <p className="m-0 text-body text-muted-foreground">{footer}</p>}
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
