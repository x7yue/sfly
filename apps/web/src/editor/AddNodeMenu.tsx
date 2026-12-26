import { Toolbar } from "@base-ui/react/toolbar";
import { useCallback, useRef, useState } from "react";
import { KIND_META } from "#/components/canvas/node-display";
import { KIND_CHIP } from "#/components/canvas/zoom-text";
import { UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { member } from "#/lib/member-fields";
import { firstParagraph } from "#/lib/node-description";
import { shortcutKeys } from "#/lib/shortcuts";
import type { TextPart } from "#/lib/untrusted-text";
import { fixed, untrusted, untrustedPlain } from "#/lib/untrusted-text";
import { Button } from "@/components/ui/button";
import {
	Command,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
} from "@/components/ui/command";
import { PlusIcon } from "@/components/ui/icon";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
	type AddItem,
	type AddRequest,
	BUILTIN_ITEMS,
	type BuiltinItem,
	type BuiltinKind,
	builtinValue,
	itemValue,
	type PackageGroup,
	type PackageItem,
	packageValue,
	recentItems,
} from "./add-node";
import { readRecentNodes, rememberRecentNode } from "./recent-nodes";
import { AsyncForm, FormFooter, SubflowNameForm } from "./subflow-forms";

function KindChip({ kind }: { kind: AddItem["kind"] }) {
	const Icon = KIND_META[kind].icon;
	return (
		<span aria-hidden className={cn(KIND_CHIP, "text-caption")}>
			<Icon />
		</span>
	);
}

/**
 * 添加节点菜单：可搜索；内置节点与各节点包的节点类型分组列出。
 * 加节点只有两个入口（#816）：工具条最左侧的「＋」（FlowCanvas 的 dockStart）和 `/`，菜单都出现在「＋」上方。
 * 新节点接在哪由编辑器按选中的节点算好（add-node.ts 的 addRequest），菜单底部写明这次是插在两个节点之间、接在谁之后还是不连线。
 * 「最近使用」所有场景共用，只在搜索框为空时显示。
 * 选择子流程入口后菜单换成填写子流程名称的表单（名称必填、场景内唯一，docs/SEMANTICS.md §1.1；子流程入口不接在链上）；
 * 选择异步任务后换成可以勾选「同时新建子流程」的表单（#187）。表单在 subflow-forms.tsx。
 */
export function AddNodeMenu({
	request,
	groups,
	subflowNameProblem,
	onOpenChange,
	onPick,
}: {
	request: AddRequest | null;
	groups: PackageGroup[];
	/** 新子流程的名称有什么问题（为空、重名）；可以使用时返回 null。 */
	subflowNameProblem(name: string): TextPart[] | null;
	onOpenChange(open: boolean): void;
	onPick(item: AddItem): void;
}) {
	const picked = useRef(false);
	const trigger = useRef<HTMLButtonElement>(null);
	/** 打开菜单前焦点所在的元素：Esc 关闭后回到这里。 */
	const opener = useRef<HTMLElement | null>(null);
	/** 已经记下过打开前焦点的弹层（每次打开都是新的弹层元素）。 */
	const seen = useRef(new WeakSet<Element>());
	/**
	 * 搜索框（或换成的表单里第一个输入框）一挂载就拿到焦点（React 提交阶段同步执行）。弹层自己的初始焦点要等下一帧
	 * （Base UI 的 FloatingFocusManager 用 requestAnimationFrame），按 / 后紧接着输入的字
	 * 会落在原来的焦点上丢掉，回车就选中了过滤前的第一项（#123）。
	 * 这样一来 FloatingFocusManager 记下的「打开前的焦点」成了搜索框本身，所以先在这里记下
	 * 打开前的焦点，关闭时由 finalFocus 显式交还。在列表和表单之间切换时是同一个弹层，不覆盖
	 * （切换时原来的焦点元素已经卸载，不能按焦点在不在弹层里判断）。
	 */
	const focusFirst = useCallback((input: HTMLInputElement | null) => {
		if (!input) return;
		const popup = input.closest('[data-slot="popover-content"]');
		if (popup && !seen.current.has(popup)) {
			seen.current.add(popup);
			const active = document.activeElement;
			opener.current = active instanceof HTMLElement ? active : null;
		}
		input.focus({ preventScroll: true });
	}, []);
	/** 选了子流程入口或异步任务之后，菜单换成对应的表单。 */
	const [form, setForm] = useState<"subflow" | "async" | null>(null);
	if (request === null && form !== null) setForm(null);
	const [query, setQuery] = useState("");
	if (request === null && query !== "") setQuery("");
	const [recent, setRecent] = useState(readRecentNodes);
	// 每次打开时清掉上一次「选了节点」的标记：按 / 打开不经过 Popover 的 onOpenChange，
	// 不清掉的话上一次选过节点后再打开、按 Esc 关闭，焦点就回不到打开前的位置。
	const wasOpen = useRef(false);
	if (request !== null && !wasOpen.current) picked.current = false;
	wasOpen.current = request !== null;
	const after = request?.after;
	const before = request?.before;
	const pick = (item: AddItem) => {
		picked.current = true;
		setRecent(rememberRecentNode(itemValue(item)));
		onPick(item);
	};
	const pickBuiltin = (kind: BuiltinKind) =>
		kind === "async"
			? setForm("async")
			: kind === "subflow_entry"
				? setForm("subflow")
				: pick({ kind });
	const recents = query === "" ? recentItems(recent, BUILTIN_ITEMS, groups) : [];

	return (
		<Popover
			open={request !== null}
			onOpenChange={(open) => {
				if (open) picked.current = false;
				onOpenChange(open);
			}}
		>
			<Tooltip>
				<TooltipTrigger
					render={
						<Toolbar.Button
							render={
								<PopoverTrigger
									render={
										<Button
											variant="ghost"
											size="icon"
											ref={trigger}
											aria-label="添加节点"
											className="grid place-items-center rounded-full border-border-strong bg-muted text-foreground hover:bg-secondary [&_svg]:size-4"
										/>
									}
								/>
							}
						/>
					}
				>
					<PlusIcon />
				</TooltipTrigger>
				<TooltipContent>
					添加节点
					{shortcutKeys("canvas-add")
						.flat()
						.map((key) => (
							<Kbd key={key}>{key}</Kbd>
						))}
				</TooltipContent>
			</Tooltip>
			<PopoverContent
				aria-label="添加节点"
				side="top"
				sideOffset={16}
				// 选了节点之后焦点交给新节点（由使用方处理）；Esc 关闭时回到打开前的位置，
				// 打开前页面上没有焦点时回到「＋」按钮（与 Base UI 的默认行为一致）。
				finalFocus={() => {
					if (picked.current) return false;
					const back = opener.current;
					return back?.isConnected && back !== document.body ? back : trigger.current;
				}}
				className="w-80"
			>
				{form === "subflow" ? (
					<SubflowNameForm
						focusRef={focusFirst}
						problemOf={subflowNameProblem}
						footer="子流程入口不接在链上，从异步任务节点的调度端口拖线连到它"
						onBack={() => setForm(null)}
						onCreate={(name) => pick({ kind: "subflow_entry", name })}
					/>
				) : form === "async" ? (
					<AsyncForm
						focusRef={focusFirst}
						problemOf={subflowNameProblem}
						footer={<AddFooter after={after} before={before} />}
						onBack={() => setForm(null)}
						onCreate={(subflow) =>
							pick(subflow === undefined ? { kind: "async" } : { kind: "async", subflow })
						}
					/>
				) : (
					<Command loop className="bg-transparent">
						<CommandInput
							ref={focusFirst}
							value={query}
							onValueChange={setQuery}
							placeholder="搜索节点类型…"
							aria-label="搜索节点类型"
						/>
						<CommandList className="max-h-[min(360px,var(--available-height))]">
							<CommandEmpty>没有匹配的节点类型</CommandEmpty>
							{recents.length > 0 && (
								<CommandGroup heading="最近使用">
									{recents.map(({ value, entry }) => (
										<CommandItem
											key={value}
											value={`recent:${value}`}
											className={entry.kind === "package" ? ROW_AUTO : undefined}
											onSelect={() =>
												entry.kind === "package" ? pick(entry) : pickBuiltin(entry.kind)
											}
										>
											{entry.kind === "package" ? (
												<PackageRow item={entry} detail={`${entry.package}/${entry.node}`} />
											) : (
												<BuiltinRow item={entry} />
											)}
										</CommandItem>
									))}
								</CommandGroup>
							)}
							<CommandGroup heading="内置">
								{BUILTIN_ITEMS.map((b) => (
									<CommandItem
										key={b.kind}
										value={builtinValue(b.kind)}
										keywords={[KIND_META[b.kind].label, b.kind, b.hint]}
										onSelect={() => pickBuiltin(b.kind)}
									>
										<BuiltinRow item={b} />
									</CommandItem>
								))}
							</CommandGroup>
							{groups.map((g) => (
								<CommandGroup
									key={g.name}
									heading={
										<UntrustedParts
											parts={[member("package.name", g.name), fixed` @`, untrusted(g.version)]}
										/>
									}
								>
									{g.items.map((item) => (
										<CommandItem
											key={item.node}
											value={packageValue(item)}
											keywords={[item.title, item.node, g.name]}
											className={ROW_AUTO}
											onSelect={() => pick(item)}
										>
											<PackageRow item={item} detail={item.node} />
										</CommandItem>
									))}
								</CommandGroup>
							))}
						</CommandList>
						<FormFooter>
							<AddFooter after={after} before={before} />
						</FormFooter>
					</Command>
				)}
			</PopoverContent>
		</Popover>
	);
}

function BuiltinRow({ item }: { item: BuiltinItem }) {
	return (
		<>
			<KindChip kind={item.kind} />
			<span>{KIND_META[item.kind].label}</span>
			<span className="ml-auto text-meta text-muted-foreground">{item.hint}</span>
		</>
	);
}

/**
 * 两行文字的节点包行（标题 + 说明）按内容自然长高，不能用 `CommandItem` 写死的单行高 36：
 * 说明折两行时文字会溢出到下一行、和下一项叠在一起（审计图 19）。改成 `h-auto` + `py-2`（4px 垂直内距），
 * 说明只排一行、放不下时截断并给出完整的 `title`（Tip 029）。
 */
const ROW_AUTO = "h-auto py-2";

/** detail 是右侧的等宽说明：在包分组里是节点名，在「最近使用」里是 包名/节点名。 */
function PackageRow({ item, detail }: { item: PackageItem; detail: string }) {
	const summary = firstParagraph(item.description);
	const title = untrustedPlain(item.title);
	return (
		<>
			<KindChip kind="package" />
			{summary ? (
				<span className="flex min-w-0 flex-1 flex-col gap-1">
					<span data-slot="package-title" className="truncate" title={title}>
						<UntrustedText text={item.title} />
					</span>
					<span
						data-slot="package-summary"
						className="truncate text-meta text-muted-foreground"
						title={untrustedPlain(summary)}
					>
						<UntrustedText text={summary} />
					</span>
				</span>
			) : (
				<span className="truncate" title={title}>
					<UntrustedText text={item.title} />
				</span>
			)}
			<span
				className={cn(
					"ml-auto truncate font-mono text-mono-sm text-muted-foreground",
					summary && "max-w-[40%] shrink-0",
				)}
			>
				<UntrustedText text={detail} />
			</span>
		</>
	);
}

/** 菜单底部写明这次添加是插在两个节点之间、接在谁之后还是不连线。 */
function AddFooter({ after, before }: { after: string | undefined; before: string | undefined }) {
	return after && before ? (
		<>
			新节点插在 <span className="font-mono text-ink-subtle">{after}</span> 和{" "}
			<span className="font-mono text-ink-subtle">{before}</span> 之间
		</>
	) : after ? (
		<>
			新节点接在 <span className="font-mono text-ink-subtle">{after}</span> 之后
		</>
	) : (
		"新节点不连线"
	);
}
