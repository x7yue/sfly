import { ApiError } from "@sfly/client";
import { orchestrationsApi, type ParamDeclView, type PresetView, presetsApi } from "@sfly/schema";
import { type UseQueryResult, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { QueryView, TableSkeleton } from "#/components/feedback/states";
import { MemberText, UntrustedParts } from "#/components/untrusted-text";
import { apiQuery, callApi } from "#/lib/api";
import { LAST_EDITED_LABEL, MESSAGE, PRESET_INVALID_LABEL, TERM } from "#/lib/copy";
import { errorText, formatDateTime } from "#/lib/format";
import { member } from "#/lib/member-fields";
import { copyTable, own, table, withOwn } from "#/lib/own";
import { fixed, type TextPart, untrustedPartsPlain } from "#/lib/untrusted-text";
import { ParamField } from "#/run-drawer/ParamField";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { FormAlert, FormField } from "@/components/ui/form-field";
import { CheckIcon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { CopyPresetForm } from "./CopyPresetForm";
import { DeletePresetConfirm } from "./DeletePresetConfirm";
import { GoneParams } from "./GoneParams";
import {
	hasRepairErrors,
	keepGone,
	noRepair,
	problemsParts,
	type Repair,
	refilled,
	repairDraft,
	repairErrors,
	repairOf,
	warningsParts,
} from "./invalid-preset";
import { useInvalidatePresets } from "./invalidate";
import {
	blankFieldValue,
	draftErrors,
	emptyDraft,
	hasErrors,
	isChecked,
	isRef,
	type PresetDraft,
	paramIssues,
	presetParamParts,
	setRefMode,
	toggleParam,
	toPresetBody,
} from "./preset-form";
import { RefToggle, SECRET_NAME_HELP, SecretNameInput, useCanListSecrets } from "./SecretNameInput";

/**
 * 管理对话框里的一屏：列表（刚做完一次保存、复制或删除时带着 `receipt`，写在列表上方），
 * 新建或编辑的表单（给了 `preset` 就是编辑；新建时给了 `draft` 就带着它，运行抽屉的「存为预设」），复制，删除确认。
 * 弹窗打开时不发通知（docs/DESIGN-SYSTEM.md §6.3「通知与横幅」），操作的结果就写在回到的这一屏上。
 */
type View =
	| { kind: "list"; receipt?: TextPart[] }
	| { kind: "form"; preset?: PresetView; draft?: PresetDraft }
	| { kind: "copy"; preset: PresetView }
	| { kind: "delete"; preset: PresetView };

/** 打开对话框时的第一屏：列表，或者直接是带着 `draft` 的新建表单。 */
export type OpeningView = { kind: "list" } | { kind: "form"; draft: PresetDraft };

const LIST_VIEW: OpeningView = { kind: "list" };

/**
 * 运行预设（GLOSSARY「运行预设」，ADR 0024）：列出场景的预设，新建、编辑、复制、删除。预设是场景的设置，
 * 不属于场景版本，修改后立即生效，场景归档期间也能修改；参数按名称对照最新版本的入口参数。
 * 列表、编辑表单、复制和删除确认是同一个弹窗里的几屏。
 */
export function RunPresetsDialog({
	scenario,
	open,
	onOpenChange,
	returnFocus,
	openingView = LIST_VIEW,
	onCreated,
}: {
	scenario: { id: string; name: string; archived_at?: string | null };
	open: boolean;
	onOpenChange: (open: boolean) => void;
	returnFocus?: React.RefObject<HTMLElement | null>;
	/** 打开时的第一屏；每次打开都从它开始。 */
	openingView?: OpeningView;
	/**
	 * 从运行抽屉的「存为预设」打开（第一屏是带着内容的新建表单）时，新建成功之后交给打开它的一方、不回到列表（#1086）：
	 * 抽屉关掉弹窗、选上这个预设。不给时照旧回到列表。
	 */
	onCreated?: (preset: PresetView) => void;
}) {
	const [view, setView] = useState<View>(openingView);
	/** 回到列表时焦点放回哪个按钮：`create`，或 `edit:<预设 id>`、`copy:<预设 id>`、`delete:<预设 id>`。 */
	const [focusKey, setFocusKey] = useState<string | null>(null);
	useEffect(() => {
		if (open) {
			setView(openingView);
			setFocusKey(null);
		}
	}, [open, openingView]);
	const presets = useQuery({
		...apiQuery(presetsApi.list, { params: { id: scenario.id } }),
		enabled: open,
	});
	const head = useQuery({
		...apiQuery(orchestrationsApi.head, { params: { id: scenario.id } }),
		enabled: open,
	});
	const entry = head.data?.document.nodes.find((n) => n.kind === "entry");
	const decls: ParamDeclView[] = entry?.kind === "entry" ? entry.params : [];
	const toList = (focus: string, receipt?: TextPart[]) => {
		setView({ kind: "list", ...(receipt && { receipt }) });
		setFocusKey(focus);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent finalFocus={returnFocus} className="w-150">
				{view.kind === "form" ? (
					<PresetForm
						key={view.preset?.id ?? "new"}
						orchestrationId={scenario.id}
						decls={decls}
						preset={view.preset}
						draft={view.draft}
						onCancel={() => toList(view.preset ? `edit:${view.preset.id}` : "create")}
						onSaved={(receipt, saved) => {
							if (!view.preset && view.draft && onCreated) onCreated(saved);
							else toList(view.preset ? `edit:${view.preset.id}` : "create", receipt);
						}}
					/>
				) : view.kind === "copy" ? (
					<CopyPresetForm
						orchestrationId={scenario.id}
						preset={view.preset}
						onCancel={() => toList(`copy:${view.preset.id}`)}
						onCopied={(receipt) => toList(`copy:${view.preset.id}`, receipt)}
					/>
				) : view.kind === "delete" ? (
					<DeletePresetConfirm
						orchestrationId={scenario.id}
						preset={view.preset}
						onCancel={() => toList(`delete:${view.preset.id}`)}
						onDeleted={(receipt) => toList("create", receipt)}
					/>
				) : (
					<PresetList
						scenarioName={scenario.name}
						archived={scenario.archived_at != null}
						presets={presets}
						receipt={view.receipt}
						canCreate={head.data !== undefined && decls.length > 0}
						noParams={head.data !== undefined && decls.length === 0}
						focusKey={focusKey}
						onCreate={() => setView({ kind: "form" })}
						onEdit={(preset) => setView({ kind: "form", preset })}
						onCopy={(preset) => setView({ kind: "copy", preset })}
						onDelete={(preset) => setView({ kind: "delete", preset })}
					/>
				)}
			</DialogContent>
		</Dialog>
	);
}

function PresetList({
	scenarioName,
	archived,
	presets,
	receipt,
	canCreate,
	noParams,
	focusKey,
	onCreate,
	onEdit,
	onCopy,
	onDelete,
}: {
	scenarioName: string;
	archived: boolean;
	presets: UseQueryResult<{ presets: PresetView[] }>;
	/** 刚做完的保存、复制或删除的结果（拼着预设的名称，分段）。 */
	receipt: TextPart[] | undefined;
	canCreate: boolean;
	noParams: boolean;
	/** 从别的屏回到列表时要放回焦点的按钮（见 RunPresetsDialog）；没有时不动。 */
	focusKey: string | null;
	onCreate: () => void;
	onEdit: (preset: PresetView) => void;
	onCopy: (preset: PresetView) => void;
	onDelete: (preset: PresetView) => void;
}) {
	const buttons = useRef(new Map<string, HTMLButtonElement>());
	const keyed = (key: string) => (el: HTMLButtonElement | null) => {
		if (el) buttons.current.set(key, el);
		else buttons.current.delete(key);
	};
	useEffect(() => {
		if (focusKey === null) return;
		// 删掉的预设没有按钮了：焦点落到「新建预设」。
		(buttons.current.get(focusKey) ?? buttons.current.get("create"))?.focus();
	}, [focusKey]);
	return (
		<>
			<DialogHeader>
				<DialogTitle>{TERM.runPreset}</DialogTitle>
				<DialogDescription>
					「<MemberText field="scenario.name" text={scenarioName} />
					」保存的几套入口参数。触发运行时选用一套，预设参数预填它保存的值并可直接临时修改（仅本次运行生效），
					其余参数照常填写。预设不属于场景版本，修改后不会生成新版本，立即生效。
					{archived && "场景已归档：运行预设原样保留，也能修改；恢复场景后照常使用。"}
				</DialogDescription>
			</DialogHeader>
			<DialogBody>
				{receipt && (
					<output className="mb-3 flex items-center gap-1.5 text-meta text-ok [&_svg]:size-4 [&_svg]:flex-none">
						<CheckIcon aria-hidden />
						<span>
							<UntrustedParts parts={receipt} />
						</span>
					</output>
				)}
				<QueryView
					query={presets}
					loading={<TableSkeleton columns={1} rows={2} />}
					errorTitle={MESSAGE.loadFailed(TERM.runPreset)}
					isEmpty={({ presets: list }) => list.length === 0}
					empty={
						<p className="m-0 text-body text-muted-foreground">
							还没有运行预设。新建一个，触发时一步选定这套参数。
						</p>
					}
				>
					{({ presets: list }) => (
						<ul aria-label={TERM.runPreset} className="m-0 flex list-none flex-col gap-2 p-0">
							{list.map((preset) => (
								<li
									key={preset.id}
									className="flex items-start gap-3 rounded-lg border border-border px-3 py-2 text-body"
								>
									<div className="min-w-0 flex-1">
										<div className="font-medium wrap-anywhere text-foreground">
											<MemberText field="preset.name" text={preset.name} />
											{preset.status === "invalid" && (
												<Badge variant="danger" className="ml-2 align-middle">
													{PRESET_INVALID_LABEL}
												</Badge>
											)}
										</div>
										{preset.description && (
											<div className="text-meta wrap-anywhere whitespace-pre-line text-muted-foreground">
												<MemberText field="preset.description" text={preset.description} />
											</div>
										)}
										<div className="mt-1 font-mono text-mono text-ink-subtle">
											{/* 每个参数整体折行（「密钥 名字」不被拆开），太长的值在自己里面折。 */}
											{preset.params.map((p, i) => (
												<span key={p.name}>
													{i > 0 && " · "}
													<span className="inline-block max-w-full wrap-anywhere">
														<MemberText field="param.name" text={p.name} /> ={" "}
														<UntrustedParts parts={presetParamParts(p)} />
													</span>
												</span>
											))}
										</div>
										{preset.warnings && preset.warnings.length > 0 && (
											<div className="mt-1 text-meta wrap-anywhere whitespace-pre-line text-warn">
												<UntrustedParts parts={warningsParts(preset.warnings)} />
											</div>
										)}
										{preset.status === "invalid" && (
											<div className="mt-1 text-meta wrap-anywhere text-danger">
												<UntrustedParts parts={problemsParts(preset.problems)} />
												。失效的预设不能用来触发运行，编辑并改好之后恢复可用。
											</div>
										)}
										<div className="mt-1 text-meta text-muted-foreground">
											{LAST_EDITED_LABEL}{" "}
											<MemberText field="account.name" text={preset.updated_by} /> ·{" "}
											<span className="font-mono">{formatDateTime(preset.updated_at)}</span>
										</div>
									</div>
									<div className="flex shrink-0 gap-1">
										<Button
											size="sm"
											variant="ghost"
											ref={keyed(`edit:${preset.id}`)}
											aria-label={untrustedPartsPlain([
												fixed`编辑 `,
												member("preset.name", preset.name),
											])}
											disabled={!canCreate}
											onClick={() => onEdit(preset)}
										>
											编辑
										</Button>
										<Button
											size="sm"
											variant="ghost"
											ref={keyed(`copy:${preset.id}`)}
											aria-label={untrustedPartsPlain([
												fixed`复制 `,
												member("preset.name", preset.name),
											])}
											onClick={() => onCopy(preset)}
										>
											复制
										</Button>
										<Button
											size="sm"
											variant="ghost"
											ref={keyed(`delete:${preset.id}`)}
											aria-label={untrustedPartsPlain([
												fixed`删除 `,
												member("preset.name", preset.name),
											])}
											onClick={() => onDelete(preset)}
										>
											删除
										</Button>
									</div>
								</li>
							))}
						</ul>
					)}
				</QueryView>
				{noParams && (
					<p className="m-0 mt-3 text-meta text-muted-foreground">
						入口节点没有声明参数，不能新建运行预设。先在编排画布里给入口节点加上参数并保存。
					</p>
				)}
			</DialogBody>
			<DialogFooter>
				<Button ref={keyed("create")} variant="primary" disabled={!canCreate} onClick={onCreate}>
					新建预设
				</Button>
			</DialogFooter>
		</>
	);
}

/**
 * 新建或编辑预设的表单：名称、说明，最新版本的每个入口参数一行，勾选「预设」的参数要填上固定的值。
 * 给了 `preset` 是编辑：带着它现在的内容，保存时预设参数的完整清单就是勾选的参数。
 */
export function PresetForm({
	orchestrationId,
	decls,
	preset,
	draft: initialDraft,
	onCancel,
	onSaved,
}: {
	orchestrationId: string;
	decls: ParamDeclView[];
	preset?: PresetView | undefined;
	/** 新建时表单一开始就带着的内容（运行抽屉的「存为预设」）；没有时是空表单。 */
	draft?: PresetDraft | undefined;
	onCancel: () => void;
	/** 保存成功以后回到列表；`receipt` 是写在列表上的结果，`saved` 是保存下来的预设。 */
	onSaved: (receipt: TextPart[], saved: PresetView) => void;
}) {
	const invalidate = useInvalidatePresets();
	const form = useRef<HTMLFormElement>(null);
	const nameInput = useRef<HTMLInputElement>(null);
	const [draft, setDraft] = useState<PresetDraft>(() =>
		preset ? repairDraft(preset, decls) : (initialDraft ?? emptyDraft()),
	);
	// 编辑失效的预设时还没修好的地方：已不存在的参数要取消勾选，类型不对的值要重新填写。
	const [repair, setRepair] = useState<Repair>(() => (preset ? repairOf(preset, decls) : noRepair));
	const [submitted, setSubmitted] = useState(false);
	const canListSecrets = useCanListSecrets();
	useEffect(() => {
		nameInput.current?.focus();
	}, []);
	const save = useMutation({
		mutationFn: (value: PresetDraft) => {
			const body = toPresetBody(value, decls);
			return preset
				? callApi(presetsApi.update, { params: { id: orchestrationId, presetId: preset.id }, body })
				: callApi(presetsApi.create, { params: { id: orchestrationId }, body });
		},
		onError: (error, value) => {
			const issues =
				error instanceof ApiError && error.code === "invalid_preset"
					? paramIssues(error.details, toPresetBody(value, decls).params)
					: {};
			setServerIssues(issues);
			setRowIssue(Object.keys(issues).length > 0);
		},
		onSuccess: async (saved) => {
			await invalidate();
			onSaved(
				[
					preset ? fixed`已保存运行预设「` : fixed`已新建运行预设「`,
					member("preset.name", saved.name),
					fixed`」`,
				],
				saved,
			);
		},
	});
	// 控制面拒绝保存时指到某个预设参数的原因（例如引用的密钥不存在）：写在那一行；改过那一行之后去掉。
	const [serverIssues, setServerIssues] = useState<Record<string, TextPart[]>>(table);
	// 原因都指到了具体的参数：写在那几行，不再重复写在底部的提示里（改过那一行、原因去掉之后也不再冒出来）。
	const [rowIssue, setRowIssue] = useState(false);
	// 第一次提交之前不显示错误；之后随输入更新。
	const errors = submitted ? draftErrors(draft, decls) : { values: {} };
	// 要修的地方一打开就标出来，不等提交。
	const unrepaired = repairErrors(repair, draft);

	return (
		<form
			ref={form}
			noValidate
			onSubmit={(e) => {
				e.preventDefault();
				setSubmitted(true);
				if (hasErrors(draftErrors(draft, decls)) || hasRepairErrors(unrepaired)) {
					requestAnimationFrame(() =>
						form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
					);
					return;
				}
				setServerIssues(table());
				setRowIssue(false);
				save.mutate(draft);
			}}
		>
			<DialogHeader>
				<DialogTitle>
					{preset ? "编辑" : "新建"}
					{TERM.runPreset}
				</DialogTitle>
				<DialogDescription>
					勾选「预设」的参数由预设保存，触发时自动预填并允许临时修改（仅本次运行生效）；没勾选的参数触发时照常填写。secret
					参数和引用项目密钥的参数，这里填密钥名，预设里不存 secret 的值。
				</DialogDescription>
			</DialogHeader>
			<DialogBody>
				{preset?.status === "invalid" && (
					<p role="note" className="m-0 text-meta text-danger">
						这个运行预设已失效，不能用来触发运行：
						<UntrustedParts parts={problemsParts(preset.problems)} />。
						改好下面标出的地方，保存之后恢复可用。
					</p>
				)}
				{preset?.warnings && preset.warnings.length > 0 && (
					<p role="note" className="m-0 text-meta wrap-anywhere whitespace-pre-line text-warn">
						<UntrustedParts parts={warningsParts(preset.warnings)} />
					</p>
				)}
				<FormField label="名称" required error={errors.name}>
					{(control) => (
						<Input
							{...control}
							ref={nameInput}
							value={draft.name}
							onChange={(e) => setDraft({ ...draft, name: e.target.value })}
						/>
					)}
				</FormField>
				<FormField label="说明" error={errors.description}>
					{(control) => (
						<Textarea
							{...control}
							rows={2}
							value={draft.description}
							onChange={(e) => setDraft({ ...draft, description: e.target.value })}
						/>
					)}
				</FormField>
				<GoneParams
					repair={repair}
					error={submitted ? unrepaired.gone : undefined}
					onKeep={(name, keep) => setRepair(keepGone(repair, name, keep))}
				/>
				<div className="grid grid-cols-[auto_fit-content(40%)_minmax(0,1fr)] items-start gap-x-2.5 gap-y-3">
					<div className="col-span-full grid grid-cols-subgrid text-meta text-muted-foreground">
						<span>预设</span>
						<span>入口参数</span>
						<span>预设的值</span>
					</div>
					{decls.map((p) => {
						const checked = isChecked(draft, p);
						const ref = isRef(draft, p);
						const edited = () => {
							setRepair(refilled(repair, p.name));
							setServerIssues((issues) => copyTable(issues, p.name));
						};
						return (
							<ParamField
								key={p.name}
								param={p}
								help={ref ? SECRET_NAME_HELP[canListSecrets ? "manage" : "other"] : undefined}
								value={own(draft.values, p.name) ?? blankFieldValue(p)}
								// 错误表按参数名存：只认自有键（参数名可以是 constructor、toString、__proto__）。
								error={
									own(unrepaired.values, p.name) ??
									own(errors.values, p.name) ??
									own(serverIssues, p.name)
								}
								disabled={!checked}
								onChange={(value) => {
									setDraft({ ...draft, values: withOwn(draft.values, p.name, value) });
									edited();
								}}
								refControl={
									ref
										? (aria) => (
												<SecretNameInput
													aria={{ ...aria, disabled: !checked }}
													value={own(draft.refs, p.name) ?? ""}
													canList={canListSecrets}
													onChange={(name) => {
														setDraft({ ...draft, refs: withOwn(draft.refs, p.name, name) });
														edited();
													}}
												/>
											)
										: undefined
								}
								extra={
									checked && !p.secret ? (
										<RefToggle
											name={p.name}
											checked={ref}
											onChange={(on) => {
												setDraft(setRefMode(draft, p, on));
												edited();
											}}
										/>
									) : undefined
								}
								leading={
									<span className="pt-2">
										<Checkbox
											aria-label={untrustedPartsPlain([fixed`预设 `, member("param.name", p.name)])}
											checked={checked}
											onChange={(e) => {
												setDraft(toggleParam(draft, p, e.target.checked));
												edited();
											}}
										/>
									</span>
								}
							/>
						);
					})}
				</div>
				{errors.params && (
					<p role="alert" className="m-0 text-meta text-danger">
						{errors.params}
					</p>
				)}
				<SecretRefHelp />
				{save.isError && !rowIssue && <FormAlert>{errorText(save.error)}</FormAlert>}
			</DialogBody>
			<DialogFooter>
				<Button variant="ghost" onClick={onCancel}>
					取消
				</Button>
				<Button type="submit" variant="primary" disabled={save.isPending}>
					保存
				</Button>
			</DialogFooter>
		</form>
	);
}

/** 预设里引用项目密钥的改名、合并办法；收在一行里，要看再展开。 */
function SecretRefHelp() {
	return (
		<details className="text-meta text-muted-foreground">
			<summary className="cursor-pointer select-none">引用的密钥怎么改名、合并</summary>
			<ul className="mt-1.5 mb-0 flex list-disc flex-col gap-1 pl-4">
				<li>升级时，预设里原来的 secret 值搬成了项目密钥，名字是「场景名-预设名-参数」。</li>
				<li>想改名：在项目密钥页设一个新名字的密钥，把这里的引用改成它，再删掉旧的。</li>
				<li>几个预设的值相同：都改成引用同一个密钥，再删掉多余的。</li>
			</ul>
		</details>
	);
}
