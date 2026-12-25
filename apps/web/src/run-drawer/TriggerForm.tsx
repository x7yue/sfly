import { feishuBotParts } from "@sfly/orchestration";
import {
	domainKey,
	orchestrationsApi,
	type PreflightProblem,
	type PresetView,
	type RunView,
	runListApi,
	runsApi,
} from "@sfly/schema";
import { revalidateLogic, useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Banner } from "#/components/feedback/banner";
import { ErrorMessage } from "#/components/feedback/error-message";
import { notify } from "#/components/feedback/notify";
import { ErrorState } from "#/components/feedback/states";
import { StatusPill } from "#/components/status";
import { MemberText, UntrustedParts, UntrustedText } from "#/components/untrusted-text";
import { ApiError, apiQuery, callApi } from "#/lib/api";
import { cn } from "#/lib/cn";
import { shortId } from "#/lib/format";
import { useIdentity } from "#/lib/identity";
import { INLINE_LINK } from "#/lib/inline-link";
import { member } from "#/lib/member-fields";
import { shownParts } from "#/lib/message-parts";
import { copyTable, own, table, withOwn } from "#/lib/own";
import { useProject } from "#/lib/project";
import { fixed, joinParts, partsText, untrusted, untrustedPartsPlain } from "#/lib/untrusted-text";
import { writeRunView } from "#/monitor/live-run";
import { unusablePresetNotice } from "#/presets/invalid-preset";
import { declsForPreset, draftFromFormValues } from "#/presets/preset-form";
import {
	initialFormValues,
	initialPresetId,
	initialRefOverrides,
	type RerunSource,
	switchPreset,
	usablePreset,
} from "#/presets/preset-selection";
import { type OpeningView, RunPresetsDialog } from "#/presets/RunPresetsDialog";
import {
	RefToggle,
	SECRET_NAME_HELP,
	SecretNameInput,
	useCanListSecrets,
} from "#/presets/SecretNameInput";
import { Button } from "@/components/ui/button";
import { CheckIcon, TriangleAlertIcon, XIcon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { type CheckRow, type LocalState, type Preflight, preflightChecks } from "./checks";
import { readLastPreset, rememberPreset } from "./last-preset";
import { ParamField } from "./ParamField";
import { PresetSelect } from "./PresetSelect";
import { SectionTitle } from "./SectionTitle";
import {
	defaultFieldValue,
	fromParamFields,
	initialValues,
	isPresetParamOverridden,
	maskedRerunParams,
	paramField,
	paramsSchema,
	presetFieldValue,
	refOverrideError,
	toParamFields,
	toTriggerBody,
} from "./trigger-form";

export interface TriggerOptions extends LocalState {
	/** 「前往」问题所在的节点（画布上定位，或进入画布并选中）。 */
	onLocate?: (nodeId: string) => void;
	/**
	 * 「再次运行」的来源运行：入口参数用它的值预填（secret 参数不沿用，需要重新填写），预设选中它用的预设
	 * （预设用不了时在表单上方写明原因），不看浏览器里记住的预设。不给时是直接运行。
	 */
	rerunOf?: RerunSource;
}

/**
 * 运行抽屉的表单阶段：已有运行中的提示、「再次运行」原来的预设用不了的提示、运行预设（场景有预设时）、入口参数（按入口节点的声明生成，
 * TanStack Form + zod 校验；选中预设时预设参数预填并可直接临时修改，仅本次运行生效）、触发前检查清单、触发人。底部的「取消」「触发运行」由 RunDrawer 渲染，
 * 通过 formId 提交。触发成功后调用 onTriggered。
 */
export function TriggerForm({
	orchestrationId,
	scenarioName,
	formId,
	options,
	onTriggered,
	onState,
}: {
	orchestrationId: string;
	/** 场景名称，管理预设的对话框里写。 */
	scenarioName: string;
	formId: string;
	options: TriggerOptions;
	onTriggered: (run: RunView) => void;
	/** 表单状态（底部按钮的禁用与文案）与预检结果里的版本号（标题旁显示）。 */
	onState: (state: { canSubmit: boolean; pending: boolean; version: number | null }) => void;
}) {
	const preflight = useQuery({
		...apiQuery(runsApi.preflight, { params: { id: orchestrationId } }),
		staleTime: 0,
		gcTime: 0,
	});
	// 管理预设的对话框：列表，或者「存为预设」时直接是带着现在填的值的新建表单。
	const [manage, setManage] = useState<OpeningView | null>(null);
	const presetSelect = useRef<HTMLSelectElement>(null);
	// 「存为预设」刚新建的预设（#1086）：弹窗关掉，表单选上它（预检刷新之后它才在 `preflight.presets` 里）。
	const [created, setCreated] = useState<PresetView | null>(null);

	useEffect(() => {
		if (!preflight.data) onState({ canSubmit: false, pending: false, version: null });
	}, [preflight.data, onState]);

	if (preflight.error && !preflight.data) {
		return (
			<ErrorState
				title="无法完成触发前检查"
				error={preflight.error}
				onRetry={() => void preflight.refetch()}
			/>
		);
	}
	if (!preflight.data) {
		return (
			<output aria-label="正在检查" className="flex flex-col gap-3">
				<Skeleton className="h-7.5 w-full" />
				<Skeleton className="h-7.5 w-full" />
				<Skeleton className="h-24 w-full" />
			</output>
		);
	}
	return (
		<>
			<ParamsForm
				orchestrationId={orchestrationId}
				formId={formId}
				preflight={preflight.data}
				options={options}
				onTriggered={onTriggered}
				onState={onState}
				onManage={setManage}
				presetSelect={presetSelect}
				created={created}
				onCreatedApplied={() => setCreated(null)}
			/>
			{/* 在表单外面：对话框里的提交事件会沿 React 树冒泡到外层的 <form>，不能让它触发运行。 */}
			<RunPresetsDialog
				scenario={{ id: orchestrationId, name: scenarioName }}
				open={manage !== null}
				onOpenChange={(open) => !open && setManage(null)}
				returnFocus={presetSelect}
				openingView={manage ?? undefined}
				onCreated={(preset) => {
					setManage(null);
					setCreated(preset);
				}}
			/>
		</>
	);
}

function ParamsForm({
	orchestrationId,
	formId,
	preflight,
	options,
	onTriggered,
	onState,
	onManage,
	presetSelect,
	created,
	onCreatedApplied,
}: {
	orchestrationId: string;
	formId: string;
	preflight: Preflight;
	options: TriggerOptions;
	onTriggered: (run: RunView) => void;
	onState: (state: { canSubmit: boolean; pending: boolean; version: number | null }) => void;
	/** 打开管理预设的对话框。 */
	onManage: (view: OpeningView) => void;
	/** 预设选择框；对话框关闭后焦点回到它。 */
	presetSelect: React.RefObject<HTMLSelectElement | null>;
	/** 「存为预设」刚新建的预设：选上它（预填预设参数），写一句「已存为预设」，然后 `onCreatedApplied`（#1086）。 */
	created: PresetView | null;
	onCreatedApplied: () => void;
}) {
	const queryClient = useQueryClient();
	const identity = useIdentity();
	const canListSecrets = useCanListSecrets();
	const decls = preflight.params;
	const [presetId, setPresetId] = useState<string | null>(() =>
		initialPresetId(preflight.presets, readLastPreset(orchestrationId), options.rerunOf),
	);
	// 失效的运行预设不能用：选中之后预设才失效（预检刷新）或被删除时，当作没有选。
	const preset = usablePreset(preflight.presets, presetId);
	// 预设里引用了项目密钥的参数，本次运行切到「改用其他项目密钥」时记在这里：参数名 → 密钥名。
	const [refOverrides, setRefOverrides] = useState<Record<string, string>>(() =>
		initialRefOverrides(preset, options.rerunOf),
	);
	const [submitted, setSubmitted] = useState(false);
	// 检查清单按现在的选择显示（默认值或选中的预设有没有 secret 参数太大的问题）。
	const checks = preflightChecks(preflight, options, { presetId: preset?.id ?? null });
	const presetParams = new Map(preset?.params.map((q) => [q.name, q]));
	// 预设里引用了项目密钥的参数按 secret 显示（普通参数在预设里引用密钥时同样留空沿用预设密钥、布尔用三态下拉）。
	const shown = preset ? declsForPreset(decls, preset) : decls;
	const trigger = useMutation({
		mutationFn: (body: {
			params: Record<string, unknown>;
			preset?: string;
			secret_refs?: Record<string, string>;
		}) => callApi(runsApi.trigger, { params: { id: orchestrationId }, body }),
		onSuccess: (run, body) => {
			rememberPreset(orchestrationId, body.preset ?? null);
			writeRunView(queryClient, run);
			// 运行列表与场景卡片上的最近运行。
			void queryClient.invalidateQueries({ queryKey: domainKey(runsApi.get) });
			void queryClient.invalidateQueries({ queryKey: domainKey(orchestrationsApi.list) });
			onTriggered(run);
		},
	});
	const masked = maskedRerunParams(decls, options.rerunOf?.params);
	const formElement = useRef<HTMLFormElement>(null);
	const form = useForm({
		// 字段名是加了前缀的参数名（paramField，#917），进出表单时换回参数名。
		defaultValues: toParamFields(initialFormValues(decls, preset, options.rerunOf)),
		// 第一次提交之前不打扰；提交过一次之后随输入重新校验。
		validationLogic: revalidateLogic(),
		validators: { onDynamic: paramsSchema(decls, paramField, preset, refOverrides) },
		onSubmit: ({ value }) => {
			if (checks.blocked) return;
			const hasRefErr = Object.values(refOverrides).some(
				(ref) => refOverrideError(ref) !== undefined,
			);
			if (hasRefErr) {
				requestAnimationFrame(() =>
					formElement.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
				);
				return;
			}
			trigger.mutate(toTriggerBody(decls, fromParamFields(value), preset, refOverrides));
		},
		// 校验没通过：把焦点放到第一个出错的字段（等错误渲染出来再找），读屏用户知道错在哪里。
		onSubmitInvalid: () => {
			requestAnimationFrame(() =>
				formElement.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
			);
		},
	});

	// 换预设：新预设的参数预填新预设的值，离开旧预设的参数回到默认值，其余非预设参数保留已经填的值（见 switchPreset）。
	const prevPresetRef = useRef<PresetView | undefined>(preset);
	const selectPreset = (id: string | null) => {
		const next = usablePreset(preflight.presets, id);
		const current = fromParamFields(form.state.values);
		const values = switchPreset(decls, current, preset, next);
		for (const p of decls) {
			const value = own(values, p.name);
			if (value !== undefined && value !== own(current, p.name)) {
				form.setFieldValue(paramField(p.name), value);
			}
		}
		prevPresetRef.current = next;
		setRefOverrides(table());
		setPresetId(next?.id ?? null);
	};

	// 抽屉开着时如果选中的预设被外部删除/失效或在「管理预设…」里被编辑（非用户主动切换选择框）：同步表单字段。
	// biome-ignore lint/correctness/useExhaustiveDependencies: 只在当前生效的预设对象变化（删除/失效/刷新）时同步表单字段。
	useEffect(() => {
		const prev = prevPresetRef.current;
		prevPresetRef.current = preset;
		if (prev === preset) return;
		if (prev && !preset) {
			// 之前选中的预设被删除或失效：若是再次运行且它正是上次运行用的预设，回到上次运行的值；否则回到默认值。
			const fallback =
				options.rerunOf?.preset?.id === prev.id
					? initialValues(decls, options.rerunOf.params)
					: null;
			const prevNames = new Set(prev.params.map((q) => q.name));
			for (const p of decls) {
				if (!prevNames.has(p.name)) continue;
				form.setFieldValue(
					paramField(p.name),
					fallback ? (own(fallback, p.name) ?? defaultFieldValue(p)) : defaultFieldValue(p),
				);
			}
			setRefOverrides(table());
			return;
		}
		if (prev && preset && prev.id === preset.id) {
			// 同一个预设在管理弹窗里被编辑：未曾被用户改过的预设参数同步为新预设的值。
			const current = fromParamFields(form.state.values);
			const prevMap = new Map(prev.params.map((q) => [q.name, q]));
			const nextMap = new Map(preset.params.map((q) => [q.name, q]));
			for (const p of decls) {
				const oldQ = prevMap.get(p.name);
				const newQ = nextMap.get(p.name);
				if (
					newQ &&
					(!oldQ ||
						!isPresetParamOverridden(p, oldQ, own(current, p.name), own(refOverrides, p.name)))
				) {
					form.setFieldValue(paramField(p.name), presetFieldValue(p, newQ));
				} else if (oldQ && !newQ) {
					form.setFieldValue(paramField(p.name), defaultFieldValue(p));
				}
			}
		}
	}, [preset]);

	// 新建的预设到了预检结果里就选上它：新建时已经等预检重新读完，一般第一次渲染就在。
	// biome-ignore lint/correctness/useExhaustiveDependencies: 只跟着新建的预设和预检里的预设走；selectPreset 每次渲染都是新的。
	useEffect(() => {
		if (created === null || !preflight.presets.some((p) => p.id === created.id)) return;
		selectPreset(created.id);
		notify.success([fixed`已存为预设「`, member("preset.name", created.name), fixed`」`]);
		onCreatedApplied();
	}, [created, preflight.presets]);

	// 「再次运行」原来的预设选不了（已删除、已失效）：写明原因。预设之后被修好或删除，提示随之更新。
	const rerunNotice = unusablePresetNotice(preflight.presets, options.rerunOf?.preset ?? null);
	const blocked = checks.blocked;
	const pending = trigger.isPending;
	useEffect(() => {
		onState({ canSubmit: !blocked, pending, version: preflight.version });
	}, [blocked, pending, preflight.version, onState]);

	return (
		<form
			ref={formElement}
			id={formId}
			noValidate
			onSubmit={(e) => {
				e.preventDefault();
				setSubmitted(true);
				void form.handleSubmit();
			}}
		>
			<RunningNotice orchestrationId={orchestrationId} />
			{rerunNotice && (
				// 句子里拼着运行预设的名称（成员写的）：标题和读屏名称都是纯文字，写成看得见的样子。
				<Banner tone="warn" title={untrustedPartsPlain(rerunNotice)} announce className="mb-3" />
			)}
			<form.Subscribe selector={(state) => state.values}>
				{(rawValues) => {
					const currentValues = fromParamFields(rawValues);
					const overriddenCount = preset
						? decls.filter((p) => {
								const q = presetParams.get(p.name);
								return (
									q !== undefined &&
									isPresetParamOverridden(
										p,
										q,
										own(currentValues, p.name),
										own(refOverrides, p.name),
									)
								);
							}).length
						: 0;
					return (
						<>
							{(decls.length > 0 || preflight.presets.length > 0) && (
								<PresetSelect
									presets={preflight.presets}
									value={preset?.id ?? null}
									hasOverrides={overriddenCount > 0}
									onChange={selectPreset}
									onManage={() => onManage({ kind: "list" })}
									onSaveAs={() =>
										onManage({
											kind: "form",
											draft: draftFromFormValues(decls, currentValues, preset, refOverrides),
										})
									}
									selectRef={presetSelect}
								/>
							)}
							{preset && presetParams.size > 0 && (
								<p
									data-testid="preset-summary"
									className="m-0 -mt-1 mb-3 text-meta text-muted-foreground"
								>
									<UntrustedParts
										parts={[
											fixed`已预填 `,
											untrusted(String(presetParams.size)),
											fixed` 个预设参数：`,
											...joinParts(
												[...presetParams.keys()].map((name) => [member("param.name", name)]),
												fixed`、`,
											),
											fixed`（可直接修改，仅本次运行生效`,
											...(overriddenCount > 0
												? [fixed`；已临时修改 `, untrusted(String(overriddenCount)), fixed` 个`]
												: []),
											fixed`）`,
										]}
									/>
								</p>
							)}
						</>
					);
				}}
			</form.Subscribe>
			<SectionTitle first>
				入口参数
				{decls.length > 0 && (
					<span className="ml-auto font-normal text-muted-foreground">{decls.length} 个</span>
				)}
			</SectionTitle>
			{/* 没有入口参数时只写一句（#1086），小标题不写「0 个」。 */}
			{decls.length === 0 && (
				<p className="m-0 mb-3 text-meta text-muted-foreground">这个场景没有入口参数。</p>
			)}
			{/* 标签列的宽度在这里定一次，所有参数共用：输入框的左右沿对齐 */}
			<div className="mb-3 grid grid-cols-[fit-content(40%)_minmax(0,1fr)] items-start gap-x-2.5 gap-y-3">
				{shown.map((p) => {
					const presetParam = presetParams.get(p.name);
					const presetRef =
						presetParam && "secret_ref" in presetParam ? presetParam.secret_ref : undefined;
					const refOverride = own(refOverrides, p.name);
					const usingRefOverride = presetRef !== undefined && refOverride !== undefined;
					const refError =
						submitted && usingRefOverride ? refOverrideError(refOverride) : undefined;
					return (
						<form.Field key={p.name} name={paramField(p.name)}>
							{(field) => {
								const overridden =
									presetParam !== undefined &&
									isPresetParamOverridden(p, presetParam, field.state.value, refOverride);
								const resetPreset = presetParam
									? () => {
											field.handleChange(presetFieldValue(p, presetParam));
											if (usingRefOverride) {
												setRefOverrides((prev) => copyTable(prev, p.name));
											}
										}
									: undefined;
								const help = usingRefOverride
									? SECRET_NAME_HELP[canListSecrets ? "manage" : "other"]
									: masked.has(p.name)
										? MASKED_RERUN_HELP
										: presetRef !== undefined
											? [
													fixed`来自预设「`,
													member("preset.name", preset?.name ?? ""),
													fixed`」（密钥 `,
													member("secret.name", presetRef),
													fixed`）；留空沿用预设，输入临时值或改用其他项目密钥仅本次生效`,
												]
											: presetParam !== undefined
												? [
														fixed`来自预设「`,
														member("preset.name", preset?.name ?? ""),
														fixed`」，修改仅本次运行生效`,
													]
												: undefined;
								return (
									<ParamField
										param={p}
										value={field.state.value}
										error={usingRefOverride ? refError : errorText(field.state.meta.errors)}
										onChange={(v) => field.handleChange(v)}
										onBlur={field.handleBlur}
										blankUsesDefault
										presetRef={usingRefOverride ? undefined : presetRef}
										overridden={overridden}
										onResetPreset={resetPreset}
										help={help}
										refControl={
											usingRefOverride
												? (aria) => (
														<SecretNameInput
															aria={aria}
															value={refOverride}
															canList={canListSecrets}
															onChange={(name) =>
																setRefOverrides((prev) => withOwn(prev, p.name, name))
															}
														/>
													)
												: undefined
										}
										extra={
											presetRef !== undefined ? (
												<RefToggle
													name={p.name}
													label="改用其他项目密钥"
													checked={usingRefOverride}
													onChange={(on) => {
														if (on) {
															field.handleChange("");
															setRefOverrides((prev) => withOwn(prev, p.name, ""));
														} else {
															setRefOverrides((prev) => copyTable(prev, p.name));
														}
													}}
												/>
											) : undefined
										}
									/>
								);
							}}
						</form.Field>
					);
				})}
			</div>
			<SectionTitle>触发前检查</SectionTitle>
			<ul
				aria-label="触发前检查"
				className="m-0 mb-3.5 list-none overflow-hidden rounded-lg border border-border p-0"
			>
				{checks.rows.map((row) => (
					<CheckItem
						key={`${row.key}:${partsText(row.title)}`}
						orchestrationId={orchestrationId}
						row={row}
						onLocate={options.onLocate}
					/>
				))}
			</ul>
			{trigger.error && <TriggerError error={trigger.error} onLocate={options.onLocate} />}
			<p className="m-0 text-meta text-muted-foreground">
				{/* 还没有保存过版本时没有版本号可写（不写「v0」，#1087），检查那一行写了原因。 */}
				{preflight.version > 0 && (
					<>
						运行使用最新保存的版本 <span className="font-mono">v{preflight.version}</span>。
					</>
				)}
				{/* 触发人是登录的用户（显示名）；页面刚打开、还没问到身份时不写。 */}
				{identity.status === "user" && (
					<>
						触发人：
						<MemberText field="account.name" text={identity.user.display_name} />
					</>
				)}
			</p>
		</form>
	);
}

const MASKED_RERUN_HELP = "上一次的值里含有 secret 值，读不回来，请重新填写";

/** 字段错误：zod 的 issue（表单级 schema 分发到字段）或字符串。 */
function errorText(errors: unknown[]): string | undefined {
	const first = errors.find(Boolean);
	if (!first) return undefined;
	if (typeof first === "string") return first;
	return (first as { message?: string }).message;
}

/** 该场景已有运行中的运行：提示并给出查看入口。 */
function RunningNotice({ orchestrationId }: { orchestrationId: string }) {
	const project = useProject();
	const running = useQuery(
		apiQuery(runListApi.list, {
			params: { project },
			query: { status: "running", orchestration_id: orchestrationId, limit: 5 },
		}),
	);
	const runs = running.data?.runs ?? [];
	const first = runs[0];
	if (!first) return null;
	return (
		<output className="mb-3 flex items-center gap-2 rounded-lg border border-running bg-running-bg px-2.5 py-2 text-body text-running">
			<StatusPill kind="running">
				<span className="sr-only">运行中</span>
			</StatusPill>
			<span>
				该场景已有 {runs.length} 个运行中的运行{" "}
				<span className="font-mono">{shortId(first.id)}</span>
			</span>
			<Link
				to="/p/$project/runs/$id"
				params={{ project, id: first.id }}
				className={cn("ml-auto", INLINE_LINK)}
			>
				查看
			</Link>
		</output>
	);
}

const CHECK_ICON: Record<
	CheckRow["state"],
	{ icon: React.ReactNode; className: string; label: string }
> = {
	ok: { icon: <CheckIcon />, className: "bg-ok-bg text-ok", label: "通过" },
	warn: { icon: <TriangleAlertIcon />, className: "bg-warn-bg text-warn", label: "提醒" },
	blocked: { icon: <XIcon />, className: "bg-danger-bg text-danger", label: "不通过" },
};

function CheckItem({
	orchestrationId,
	row,
	onLocate,
}: {
	orchestrationId: string;
	row: CheckRow;
	onLocate?: (nodeId: string) => void;
}) {
	const icon = CHECK_ICON[row.state];
	return (
		<li
			data-state={row.state}
			className="flex items-start gap-2.5 border-b border-border px-3 py-2 text-body last:border-b-0"
		>
			<span
				className={cn(
					"mt-0.5 grid size-5 flex-none place-items-center rounded-full [&_svg]:size-4",
					icon.className,
				)}
			>
				{icon.icon}
				<span className="sr-only">{icon.label}：</span>
			</span>
			<div className="min-w-0 flex-1">
				<div>
					<UntrustedParts parts={row.title} />
				</div>
				{row.detail && (
					<div className="text-meta text-muted-foreground">
						<UntrustedParts parts={row.detail} />
					</div>
				)}
				{row.openEditor && <OpenEditorLink orchestrationId={orchestrationId} />}
				{row.problems.length > 0 && (
					<ProblemList
						orchestrationId={orchestrationId}
						problems={row.problems}
						onLocate={onLocate}
					/>
				)}
			</div>
		</li>
	);
}

/** 还没有保存过版本时检查那一行的下一步：去编排画布里保存（#1087）。 */
function OpenEditorLink({ orchestrationId }: { orchestrationId: string }) {
	const project = useProject();
	return (
		<Link
			to="/p/$project/orchestrations/$id"
			params={{ project, id: orchestrationId }}
			className={cn("text-meta", INLINE_LINK)}
		>
			打开编排画布，保存后再运行
		</Link>
	);
}

/** 预检的警告：运行通知要发给的机器人没有登记（句子里写着机器人名称）。 */
const RUN_NOTIFICATION_BOT_WARNING = "run_notification_bot_not_registered";

/**
 * 预检的一句问题。运行通知的机器人没有登记的警告是控制面写好的整句，里面的机器人名称按场景设置里的机器人拆成自己一段
 * （`feishuBotParts`，#714）：场景还没读到、对不上时整句一段。其余的整句显示。
 */
function ProblemMessage({
	orchestrationId,
	problem,
}: {
	orchestrationId: string | undefined;
	problem: PreflightProblem;
}) {
	const botWarning = problem.code === RUN_NOTIFICATION_BOT_WARNING && orchestrationId !== undefined;
	const scenario = useQuery({
		...apiQuery(orchestrationsApi.get, { params: { id: orchestrationId ?? "" } }),
		enabled: botWarning,
	});
	const bot = botWarning ? scenario.data?.run_notification.bot : null;
	return bot ? (
		<UntrustedParts parts={shownParts(feishuBotParts(problem.message, bot))} />
	) : (
		<UntrustedText text={problem.message} mode="text" />
	);
}

function ProblemList({
	orchestrationId,
	problems,
	onLocate,
}: {
	/** 有场景时，运行通知的机器人没有登记的警告里的机器人名称拆成自己一段（{@link ProblemMessage}）。 */
	orchestrationId?: string;
	problems: PreflightProblem[];
	onLocate?: (nodeId: string) => void;
}) {
	return (
		<ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0 text-meta text-ink-subtle">
			{problems.map((p) => (
				<li key={`${p.code}:${p.node_id ?? ""}:${p.message}`} className="flex items-baseline gap-2">
					<span className="min-w-0 flex-1 whitespace-pre-line">
						<ProblemMessage orchestrationId={orchestrationId} problem={p} />
					</span>
					{p.node_id && onLocate && (
						<Button
							variant="link"
							size="sm"
							className="flex-none text-meta"
							onClick={() => onLocate(p.node_id as string)}
						>
							{/* 显示用转写后的节点 ID，定位用原值（onLocate 的参数）。 */}
							前往{" "}
							<span className="font-mono">
								<MemberText field="node.id" text={p.node_id} />
							</span>
						</Button>
					)}
				</li>
			))}
		</ul>
	);
}

function TriggerError({ error, onLocate }: { error: Error; onLocate?: (nodeId: string) => void }) {
	const problems =
		error instanceof ApiError &&
		error.code === "invalid_orchestration" &&
		Array.isArray(error.details)
			? (error.details as PreflightProblem[])
			: null;
	return (
		<div
			role="alert"
			className="mb-3.5 whitespace-pre-line rounded-lg border border-danger bg-danger-bg px-3 py-2 text-body text-danger"
		>
			触发失败：{problems ? "预检没有通过（场景刚刚被修改过）" : <ErrorMessage error={error} />}
			{problems && <ProblemList problems={problems} onLocate={onLocate} />}
		</div>
	);
}
