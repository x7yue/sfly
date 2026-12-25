import type { ReactNode } from "react";
import { StatusCapsule } from "#/components/status";
import { UntrustedParts } from "#/components/untrusted-text";
import { CheckIcon, ChevronRightIcon, LayersIcon } from "@/components/ui/icon";
import {
	type PrepFixTarget,
	SCENARIO_EMPTY_EXPLANATION,
	SCENARIO_EMPTY_FOOTNOTE_PREFIX,
	SCENARIO_EMPTY_PREP_LABEL,
	SCENARIO_EMPTY_TITLE,
	type ScenarioPrepItem,
} from "./list-model";

/**
 * 04-B 空态卡（#1405）：卡内是「准备项 + 模板链」，不是「暂无数据」。
 * - 主按钮「新建场景」固定在页头（C-14），这张卡里没有按钮；
 * - 准备项三行：Agent 在线 / 节点包已就绪 / 版本库可用；未就绪的行右侧换成 danger 胶囊 + 修复链接；
 * - 模板链与脚注里的文档链接由调用方给（这里不直接用路由 Link，方便单测直接渲染）。
 */
export interface ScenarioEmptyLinks {
	/** 未就绪行的修复链接（Agent 页或节点包页）。 */
	fix: (target: PrepFixTarget, label: string) => ReactNode;
	/** 模板链：包住文案的链接。 */
	templates: (label: string) => ReactNode;
	/** 脚注里的「开发文档」。 */
	docs: ReactNode;
	/** 脚注里的「快速开始」。 */
	quickstart: ReactNode;
}

export function ScenarioEmptyCard({
	prep,
	templateLabel,
	links,
}: {
	prep: readonly ScenarioPrepItem[];
	templateLabel: string;
	links: ScenarioEmptyLinks;
}) {
	return (
		<section
			aria-label={SCENARIO_EMPTY_TITLE}
			className="mx-auto flex w-full max-w-165 flex-col items-center gap-4 rounded-lg border border-border bg-card px-6 py-8 text-center"
		>
			<span
				aria-hidden="true"
				className="inline-grid size-12 flex-none place-items-center rounded-lg border border-border bg-muted text-muted-foreground"
			>
				<LayersIcon className="size-5" />
			</span>
			<div className="flex flex-col items-center gap-1.5">
				<h3 className="m-0 text-lead text-foreground">{SCENARIO_EMPTY_TITLE}</h3>
				<p className="m-0 max-w-120 text-body text-ink-subtle">{SCENARIO_EMPTY_EXPLANATION}</p>
			</div>
			<div className="w-full max-w-137 rounded-lg border border-border bg-secondary px-4 py-3 text-left">
				<div className="pb-2 text-caption text-muted-foreground">{SCENARIO_EMPTY_PREP_LABEL}</div>
				<div className="divide-y divide-border border-t border-border">
					{prep.map((item) => (
						<div
							key={item.id}
							data-prep-item={item.id}
							data-ready={item.ready || undefined}
							className="flex min-h-10 items-center gap-2 py-2"
						>
							{item.ready ? (
								<CheckIcon aria-hidden="true" className="size-4 flex-none text-(--ok)" />
							) : (
								<span
									aria-hidden="true"
									className="size-3.5 flex-none rounded-full border border-danger bg-danger-bg"
								/>
							)}
							<span className="flex-none text-meta text-foreground">{item.title}</span>
							<span className="ml-auto flex min-w-0 items-center gap-2">
								{item.ready && item.meta ? (
									<span className="truncate font-mono text-mono-sm text-muted-foreground">
										<UntrustedParts parts={item.meta} />
									</span>
								) : null}
								{item.ready ? null : item.fix ? (
									<>
										<StatusCapsule kind="danger" label="未就绪" />
										<span className="flex-none text-meta font-medium text-(--primary)">
											{links.fix(item.fix.target, item.fix.label)}
										</span>
									</>
								) : null}
							</span>
						</div>
					))}
				</div>
			</div>
			<div className="flex flex-col items-center gap-2">
				<span className="inline-flex items-center gap-1 text-meta font-medium text-(--primary)">
					{links.templates(templateLabel)}
					<ChevronRightIcon aria-hidden="true" className="size-4" />
				</span>
				<p className="m-0 text-meta text-muted-foreground">
					{SCENARIO_EMPTY_FOOTNOTE_PREFIX}
					{links.docs} / {links.quickstart}
				</p>
			</div>
		</section>
	);
}
