import { CheckIcon } from "lucide-react";
import { useId, useState } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { SESSION } from "#/lib/copy";
import { untrustedPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** 一个可以勾选的东西：`value` 是提交的（场景 ID、Agent 或机器人的名字），`label` 是显示的。 */
export interface GrantOption {
	value: string;
	label: string;
}

/**
 * 会话勾选里的一类（#495）：标题、已勾选的（名字排成一行，没有时写「没有勾选」）、「选择」按钮。点按钮弹出可以搜索的清单，
 * 点一项勾上或去掉（`onChange` 给出整份新的勾选，按清单的顺序）。勾选里有、清单里已经没有的（删掉了、清单还没读到）照样显示和提交。
 * 名字是别人起的，经不可信文字组件显示。
 */
export function GrantPicker({
	label,
	hint,
	options,
	selected,
	onChange,
	disabled = false,
	error,
	testId,
}: {
	label: string;
	/** 已勾选的下面一句：勾上之后会话能做什么；不写就没有。 */
	hint?: string;
	options: readonly GrantOption[];
	selected: readonly string[];
	onChange: (next: string[]) => void;
	disabled?: boolean;
	/** 清单读不到时的原因：写在标题下面和弹出的清单里，不当作「没有可以勾选的」。 */
	error?: string;
	testId: string;
}) {
	const [open, setOpen] = useState(false);
	const describedBy = useId();
	const chosen = new Set(selected);
	const known = new Map(options.map((o) => [o.value, o.label]));
	const shown = selected.map((value) => known.get(value) ?? value);
	const toggle = (value: string) => {
		// 保存期间整个清单都不能改：一次只有一个改动在路上，后发的不会被先发、晚到的冲掉。
		if (disabled) return;
		const next = new Set(chosen);
		if (next.has(value)) next.delete(value);
		else next.add(value);
		// 清单里的按清单的顺序，清单里没有的（还没读到、已经删了）留在最后。
		const ordered = options.map((o) => o.value).filter((v) => next.has(v));
		onChange([...ordered, ...[...next].filter((v) => !known.has(v))]);
	};
	return (
		<div data-testid={testId} className="flex flex-col gap-0.5">
			<div className="flex items-center gap-2">
				<span className="text-sm text-fg-2">{label}</span>
				<Popover open={open} onOpenChange={setOpen}>
					<PopoverTrigger
						render={
							<Button
								type="button"
								variant="ghost"
								size="sm"
								disabled={disabled}
								aria-describedby={describedBy}
								data-testid={`${testId}-open`}
							/>
						}
					>
						{SESSION.grants.choose}
					</PopoverTrigger>
					<PopoverContent align="start" className="w-72 p-0">
						<Command loop className="bg-transparent">
							<CommandInput
								placeholder={SESSION.grants.search}
								aria-label={`${SESSION.grants.search}：${label}`}
							/>
							<CommandList className="max-h-[min(320px,var(--available-height))]">
								<CommandEmpty>
									{error === undefined
										? SESSION.grants.empty
										: SESSION.grants.loadFailed(label, error)}
								</CommandEmpty>
								<CommandGroup>
									{options.map((option) => (
										<CommandItem
											key={option.value}
											// cmdk 按 value 搜索：名字和 ID 都能搜到。
											value={`${option.label} ${option.value}`}
											onSelect={() => toggle(option.value)}
											disabled={disabled}
											// cmdk 把每一项定成 option（它的 aria-selected 是键盘停在哪一项）；勾没勾上用 aria-checked。
											aria-checked={chosen.has(option.value)}
											data-testid={`${testId}-option`}
										>
											<CheckIcon
												aria-hidden
												className={chosen.has(option.value) ? "size-4" : "invisible size-4"}
											/>
											<UntrustedText text={option.label} />
										</CommandItem>
									))}
								</CommandGroup>
							</CommandList>
						</Command>
					</PopoverContent>
				</Popover>
			</div>
			<p
				id={describedBy}
				data-testid={`${testId}-chosen`}
				className="m-0 text-xs text-fg-3"
				title={shown.map((name) => untrustedPlain(name)).join("、")}
			>
				{shown.length === 0
					? SESSION.grants.none
					: shown.map((name, index) => (
							<span key={selected[index]}>
								{index > 0 && "、"}
								<UntrustedText text={name} />
							</span>
						))}
			</p>
			{error !== undefined && (
				<p role="alert" data-testid={`${testId}-error`} className="m-0 text-xs text-danger-fg">
					{SESSION.grants.loadFailed(label, error)}
				</p>
			)}
			{hint !== undefined && <p className="m-0 text-xs text-fg-3">{hint}</p>}
		</div>
	);
}
