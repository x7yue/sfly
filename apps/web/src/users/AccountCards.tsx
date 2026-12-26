import { cn } from "#/lib/cn";
import { PLATFORM_ACCOUNT_CARDS, type PlatformAccountCounts } from "#/projects/role-access";
import { CheckIcon, XIcon } from "@/components/ui/icon";

/**
 * 用户页下方的两张平台账号说明卡（#1410，10-A2 / ADR 0029；Wave 3 收紧为紧凑网格）：平台管理员是用户上的一个标记（在每个项目里
 * 拥有项目管理员的全部分范围），普通用户只能进入被加入的项目、按项目里的角色使用。只读说明，人数与用户表同步（含已停用的账号）。
 * 1920 宽下说明条目排成两列（≥1760px），把右侧留白用起来。
 */
export function AccountCards({ counts }: { counts: PlatformAccountCounts }) {
	return (
		<section
			data-slot="account-cards"
			aria-label="平台账号说明"
			className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2"
		>
			{PLATFORM_ACCOUNT_CARDS.map(({ key, title, description, bullets }) => (
				<div
					key={key}
					data-account-role={key}
					className="rounded-lg border border-border bg-card p-4"
				>
					<div className="flex items-baseline gap-2">
						<h2 className="m-0 text-body font-semibold text-foreground">{title}</h2>
						<span className="font-mono text-caption text-muted-foreground tabular-nums">
							{counts[key]} 人
						</span>
					</div>
					<p className="mt-2 mb-0 text-caption text-muted-foreground">{description}</p>
					<ul className="mt-2 mb-0 grid list-none grid-cols-1 gap-x-6 gap-y-1 p-0 min-[1760px]:grid-cols-2">
						{bullets.map((bullet) => (
							<li
								key={bullet.text}
								className="flex items-start gap-2"
								data-allowed={bullet.allowed}
							>
								{bullet.allowed ? (
									<CheckIcon
										aria-hidden="true"
										className="relative top-0.5 size-4 flex-none text-(--ok)"
									/>
								) : (
									<XIcon
										aria-hidden="true"
										className="relative top-0.5 size-4 flex-none text-muted-foreground"
									/>
								)}
								<span
									className={cn(
										"text-meta",
										bullet.allowed ? "text-ink-subtle" : "text-muted-foreground",
									)}
								>
									{bullet.text}
								</span>
							</li>
						))}
					</ul>
				</div>
			))}
		</section>
	);
}
