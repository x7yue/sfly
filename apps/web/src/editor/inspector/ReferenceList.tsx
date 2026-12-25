import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { untrustedPlain } from "#/lib/untrusted-text";
import type { completionGroups, ReferenceChoice } from "./reference-completion";

/**
 * 引用补全列表：按「入口参数」「运行状态」「前序节点」分组（`COMPLETION_GROUPS`），鼠标点选；键盘的上下与确认由输入框处理（active 是当前项）。
 * 绝对定位在最近的 relative 祖先（检查器里的字段）里，左右撑满、紧挨字段底边；位置和宽度都只在这里定，
 * 输入框里的补全和「插入引用」的补全（{@link ReferencePicker}）是同一个组件、同一套规则，没有各自的偏移和宽度。
 * 宽度就是这个祖先的宽度：比输入框宽得多，又不会超过面板内容宽，长表达式不用截断。
 * 它是字段下方的普通元素，不是模态浮层：打开时画布照常缩放、拖动，不锁定滚动。
 */
export function ReferenceList({
	id,
	choices,
	groups,
	ordered,
	active,
	onChoose,
}: {
	id: string;
	/** 过滤之前的全部候选：区分「没有可引用的值」和「没有匹配的」。 */
	choices: readonly ReferenceChoice[];
	groups: ReturnType<typeof completionGroups>["groups"];
	ordered: readonly ReferenceChoice[];
	active: number;
	onChoose(choice: ReferenceChoice): void;
}) {
	return (
		<div
			id={id}
			role="listbox"
			aria-label="可引用的值"
			className="absolute inset-x-0 top-full z-20 mt-1 max-h-65 overflow-auto rounded-lg border border-border-strong bg-secondary p-1 shadow-menu"
		>
			{ordered.length === 0 ? (
				<p className="m-0 px-2 py-1.5 text-meta text-muted-foreground">
					{choices.length === 0 ? "本链上没有可引用的参数或前序节点的输出" : "没有匹配的引用"}
				</p>
			) : (
				groups.map(
					({ title, choices: items }) =>
						items.length > 0 && (
							// biome-ignore lint/a11y/useSemanticElements: listbox 里的分组用 role=group
							<div key={title} role="group" aria-label={title}>
								<div className="px-2 pt-1.5 pb-0.75 text-meta text-muted-foreground">{title}</div>
								{items.map((c) => {
									const index = ordered.indexOf(c);
									return (
										<div
											key={c.expression}
											role="option"
											tabIndex={-1}
											aria-selected={index === active}
											className={cn(
												"flex cursor-pointer flex-wrap items-center gap-x-2 rounded-md px-2 py-1.5 text-meta hover:bg-muted",
												index === active && "bg-muted",
											)}
											onMouseDown={(e) => e.preventDefault()}
											onClick={() => onChoose(c)}
											onKeyDown={() => {}}
										>
											{/* 名字比类型说明重要：放得下整行的名字不被类型说明挤短，类型说明放不下时换到下一行（靠右）。
											    名字比整行还长时换行，不截断——选择引用要看清是哪个输出。 */}
											<span
												className="max-w-full min-w-0 wrap-anywhere font-mono"
												title={untrustedPlain(c.expression)}
											>
												<UntrustedText text={c.expression} />
											</span>
											<span className="ml-auto text-meta text-muted-foreground">
												<UntrustedText text={c.detail} />
											</span>
											{c.description && (
												<span
													className="mt-0.5 line-clamp-2 basis-full text-meta text-muted-foreground"
													title={untrustedPlain(c.description, "text")}
												>
													<UntrustedText text={c.description} mode="text" />
												</span>
											)}
										</div>
									);
								})}
							</div>
						),
				)
			)}
		</div>
	);
}
