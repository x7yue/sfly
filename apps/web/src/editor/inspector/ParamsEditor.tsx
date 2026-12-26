import type { OrchestrationNode } from "@sfly/schema";
import { useId, useState } from "react";
import { MemberText } from "#/components/untrusted-text";
import { TERM } from "#/lib/copy";
import { memberPlain } from "#/lib/member-fields";
import { SECRET_NAME_HELP, SecretNameInput, useCanListSecrets } from "#/presets/SecretNameInput";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { PlusIcon, TrashIcon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { draftKey, useClearFieldDrafts, useParsedField, useTouchFields } from "../field-drafts";
import type { FieldError } from "../validation";
import { ReferenceEditor } from "./ReferenceEditor";
import { ZoomEditor } from "./ZoomEditor";

type Param = Extract<OrchestrationNode, { kind: "entry" }>["params"][number];
type ParamType = Param["type"];

/**
 * 入口节点 / 子流程入口节点的参数声明：名称、类型、说明、默认值、必填、secret。
 * 说明是一行文字，触发表单、子流程参数映射表单和命令行的参数表里显示；不影响执行。
 * secret 参数没有默认值输入框：默认值只能引用项目密钥，这里填密钥名（`secret_ref`），留空表示没有默认值。
 * 普通参数改成 secret 时默认值会去掉；secret 改成普通参数时引用会去掉，取消「secret」都需要二次确认。
 * 名称不合法、重复（errors）与默认值解析失败（字段草稿）都会阻止保存。
 */
export function ParamsEditor({
	nodeId,
	params,
	errors,
	onChange,
}: {
	nodeId: string;
	params: Param[];
	errors: FieldError[];
	onChange(params: Param[]): void;
}) {
	const update = (index: number, patch: Partial<Param>) =>
		onChange(params.map((p, i) => (i === index ? { ...p, ...patch } : p)));
	// 取消 secret 标记（unsecret）和把带默认值的普通参数改成 secret（secret）都要先确认。
	const [confirming, setConfirming] = useState<{
		index: number;
		kind: "unsecret" | "secret";
	} | null>(null);
	const clearDrafts = useClearFieldDrafts();
	const touch = useTouchFields();
	const fieldId = useId();
	const pending = confirming === null ? undefined : params[confirming.index];
	const makeSecret = (index: number) => {
		// 默认值字段换成了密钥名输入框，旧的默认值草稿一并清掉。
		clearDrafts(draftKey(nodeId, `params.${index}.default`));
		update(index, { secret: true, default: undefined });
	};

	return (
		<div className="flex flex-col gap-2">
			{params.length === 0 && <p className="m-0 text-meta text-muted-foreground">还没有参数。</p>}
			{params.map((param, index) => {
				const nameKey = draftKey(nodeId, `params.${index}.name`);
				const nameError = errors.find((e) => e.field === `params.${index}.name`)?.message;
				const descriptionKey = draftKey(nodeId, `params.${index}.description`);
				const descriptionError = errors.find(
					(e) => e.field === `params.${index}.description`,
				)?.message;
				return (
					<fieldset
						// biome-ignore lint/suspicious/noArrayIndexKey: 参数名可以编辑，没有稳定的键
						key={index}
						aria-label={`参数 ${memberPlain("param.name", param.name)}`}
						className="m-0 flex flex-col gap-3 rounded-lg border border-border bg-card p-3"
					>
						{/* 标签置顶、输入全宽（1920×1080 检查器改造）：名称与类型各自带一行小标签，删除按钮贴着输入框底边。 */}
						<div className="flex items-end gap-2">
							<label
								htmlFor={`${fieldId}-${index}-name`}
								className="flex min-w-0 flex-1 flex-col gap-1"
							>
								<span className="text-meta text-ink-subtle">名称</span>
								<Input
									id={`${fieldId}-${index}-name`}
									aria-label="参数名称"
									aria-invalid={nameError ? true : undefined}
									aria-describedby={nameError ? `${nameKey}-error` : undefined}
									data-field-key={nameKey}
									className="font-mono text-mono"
									value={param.name}
									placeholder="名称"
									spellCheck={false}
									onChange={(e) => update(index, { name: e.target.value })}
									onBlur={() => touch(nameKey)}
								/>
							</label>
							<label
								htmlFor={`${fieldId}-${index}-type`}
								className="flex w-28 flex-none flex-col gap-1"
							>
								<span className="text-meta text-ink-subtle">类型</span>
								<NativeSelect
									id={`${fieldId}-${index}-type`}
									aria-label="参数类型"
									className="w-28 flex-none"
									value={param.type}
									onChange={(e) =>
										update(index, { type: e.target.value as ParamType, default: undefined })
									}
								>
									{(["string", "number", "boolean", "json"] as const).map((t) => (
										<NativeSelectOption key={t} value={t}>
											{t}
										</NativeSelectOption>
									))}
								</NativeSelect>
							</label>
							<Button
								variant="ghost"
								size="icon"
								className="flex-none"
								aria-label={`删除参数 ${memberPlain("param.name", param.name)}`}
								onClick={() => {
									// 草稿按参数序号记录，删除后序号变了，一并清掉。
									clearDrafts(draftKey(nodeId, "params."));
									onChange(params.filter((_, i) => i !== index));
								}}
							>
								<TrashIcon />
							</Button>
						</div>
						{nameError && (
							<p id={`${nameKey}-error`} className="m-0 text-meta text-danger">
								{nameError}
							</p>
						)}
						<label htmlFor={`${fieldId}-${index}-description`} className="flex flex-col gap-1">
							<span className="text-meta text-ink-subtle">说明</span>
							<Input
								id={`${fieldId}-${index}-description`}
								aria-label="说明"
								aria-invalid={descriptionError ? true : undefined}
								aria-describedby={descriptionError ? `${descriptionKey}-error` : undefined}
								data-field-key={descriptionKey}
								value={param.description ?? ""}
								placeholder="说明（可选，一行）"
								onChange={(e) =>
									update(index, { description: e.target.value === "" ? undefined : e.target.value })
								}
							/>
						</label>
						{descriptionError && (
							<p id={`${descriptionKey}-error`} className="m-0 text-meta text-danger">
								{descriptionError}
							</p>
						)}
						{param.secret ? (
							<SecretRefField
								fieldKey={draftKey(nodeId, `params.${index}.secret_ref`)}
								param={param}
								onChange={(name) => update(index, { secret_ref: name })}
							/>
						) : (
							<DefaultValue
								// 换类型时重建输入框（旧的文本和草稿不再适用）
								key={param.type}
								fieldKey={draftKey(nodeId, `params.${index}.default`)}
								param={param}
								onChange={(value) => update(index, { default: value })}
							/>
						)}
						<div className="flex items-center gap-4">
							<Switch
								label="必填"
								checked={param.required}
								onCheckedChange={(required) => update(index, { required })}
							/>
							<Switch
								label={TERM.secret}
								checked={param.secret}
								onCheckedChange={(secret) => {
									if (!secret) setConfirming({ index, kind: "unsecret" });
									else if (param.default !== undefined) setConfirming({ index, kind: "secret" });
									else makeSecret(index);
								}}
							/>
						</div>
					</fieldset>
				);
			})}
			<Button
				size="sm"
				className="self-start"
				onClick={() =>
					onChange([
						...params,
						{ name: uniqueParamName(params), type: "string", required: false, secret: false },
					])
				}
			>
				<PlusIcon />
				添加参数
			</Button>
			<Dialog open={pending !== undefined} onOpenChange={(open) => !open && setConfirming(null)}>
				<DialogContent>
					{confirming?.kind === "secret" ? (
						<>
							<DialogHeader>
								<DialogTitle>
									把参数 <MemberText field="param.name" text={pending?.name ?? ""} /> 设为「
									{TERM.secret}」？
								</DialogTitle>
								<DialogDescription>
									它现在的默认值会去掉：{TERM.secret} 参数的默认值只能引用项目密钥。
									要用默认值的话，先在项目密钥里设好，再在这里填密钥名。
								</DialogDescription>
							</DialogHeader>
							<DialogFooter>
								<Button variant="ghost" onClick={() => setConfirming(null)}>
									保持普通参数
								</Button>
								<Button
									variant="danger"
									onClick={() => {
										if (confirming !== null) makeSecret(confirming.index);
										setConfirming(null);
									}}
								>
									设为 {TERM.secret}
								</Button>
							</DialogFooter>
						</>
					) : (
						<>
							<DialogHeader>
								<DialogTitle>
									取消参数 <MemberText field="param.name" text={pending?.name ?? ""} /> 的「
									{TERM.secret}」标记？
								</DialogTitle>
								<DialogDescription>
									取消后，每次运行传入的值会在编辑器、触发表单、运行监控和日志里明文显示。
									{pending?.secret_ref !== undefined && (
										<>
											默认值引用的密钥 <MemberText field="secret.name" text={pending.secret_ref} />{" "}
											会去掉。
										</>
									)}
								</DialogDescription>
							</DialogHeader>
							<DialogFooter>
								<Button variant="ghost" onClick={() => setConfirming(null)}>
									保留 {TERM.secret} 标记
								</Button>
								<Button
									variant="danger"
									onClick={() => {
										if (confirming !== null) {
											update(confirming.index, { secret: false, secret_ref: undefined });
										}
										setConfirming(null);
									}}
								>
									取消 {TERM.secret} 标记
								</Button>
							</DialogFooter>
						</>
					)}
				</DialogContent>
			</Dialog>
		</div>
	);
}

function uniqueParamName(params: Param[]): string {
	const names = new Set(params.map((p) => p.name));
	for (let i = 1; ; i++) {
		if (!names.has(`param_${i}`)) return `param_${i}`;
	}
}

const formatDefault = (type: ParamType) => (value: unknown) =>
	value === undefined ? "" : type === "string" ? String(value) : JSON.stringify(value);

const parseDefault =
	(type: ParamType) =>
	(raw: string): { value: unknown } | { error: string } => {
		if (raw === "") return { value: undefined };
		if (type === "string") return { value: raw };
		if (type === "number") {
			const n = Number(raw);
			return raw.trim() === "" || Number.isNaN(n) ? { error: "需要数字" } : { value: n };
		}
		try {
			return { value: JSON.parse(raw) };
		} catch {
			return { error: "不是合法的 JSON" };
		}
	};

/**
 * 默认值：留空表示没有默认值。和参数输入用同一个输入框（ReferenceEditor），但默认值是字面量、不能写引用，
 * 所以没有补全和引用高亮；字符串和 JSON 可以放大编辑。secret 参数不走这里（{@link SecretRefField}）。
 */
function DefaultValue({
	fieldKey,
	param,
	onChange,
}: {
	fieldKey: string;
	param: Param;
	onChange(value: unknown): void;
}) {
	const errorId = useId();
	const field = useParsedField({
		key: fieldKey,
		value: param.default,
		format: formatDefault(param.type),
		parse: parseDefault(param.type),
		onChange,
	});

	if (param.type === "boolean") {
		return (
			<div className="flex flex-col gap-1">
				<span className="text-meta text-ink-subtle">默认值</span>
				<NativeSelect
					aria-label="默认值"
					value={param.default === undefined ? "" : String(param.default)}
					onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value === "true")}
				>
					<NativeSelectOption value="">没有默认值</NativeSelectOption>
					<NativeSelectOption value="true">true</NativeSelectOption>
					<NativeSelectOption value="false">false</NativeSelectOption>
				</NativeSelect>
			</div>
		);
	}
	const placeholder = param.type === "json" ? "默认值（JSON，可选）" : "默认值（可选）";
	const label = `参数 ${memberPlain("param.name", param.name)} 的默认值`;
	const control = {
		"aria-invalid": field.error ? true : undefined,
		"aria-describedby": field.error ? errorId : undefined,
		"data-field-key": fieldKey,
	} as const;
	return (
		<div className="flex flex-col gap-1">
			<span className="text-meta text-ink-subtle">默认值</span>
			<div className="flex gap-2">
				<div className="relative min-w-0 flex-1">
					<ReferenceEditor
						control={control}
						label="默认值"
						value={field.text}
						choices={null}
						placeholder={placeholder}
						minLines={param.type === "json" ? 3 : 1}
						onChange={field.change}
						onBlur={field.blur}
					/>
				</div>
				{param.type !== "number" && (
					<ZoomEditor
						name={param.name}
						label={label}
						value={field.text}
						choices={null}
						placeholder={placeholder}
						invalid={field.error !== undefined}
						error={field.error}
						onChange={field.change}
						onTouch={field.blur}
					/>
				)}
			</div>
			{field.error && (
				<p id={errorId} className="m-0 text-meta text-danger">
					{field.error}
				</p>
			)}
		</div>
	);
}

/**
 * secret 参数的默认值：引用的项目密钥名，写进 `secret_ref`；留空表示没有默认值。
 * 有「管理」范围的人可以从项目里已有的密钥里选，其他人照管理员告诉的名字填。密钥在不在项目里，保存时由控制面提醒。
 */
function SecretRefField({
	fieldKey,
	param,
	onChange,
}: {
	fieldKey: string;
	param: Param;
	onChange(name: string | undefined): void;
}) {
	const helpId = useId();
	const canList = useCanListSecrets();
	return (
		<div className="flex flex-col gap-1">
			<span className="text-meta text-ink-subtle">默认值</span>
			<SecretNameInput
				aria={{
					"aria-label": "默认值引用的项目密钥",
					"aria-describedby": helpId,
					"data-field-key": fieldKey,
					placeholder: "默认值引用的项目密钥（可选）",
				}}
				value={param.secret_ref ?? ""}
				canList={canList}
				onChange={(name) => onChange(name === "" ? undefined : name)}
			/>
			<p id={helpId} className="m-0 text-meta text-muted-foreground">
				{SECRET_NAME_HELP[canList ? "manage" : "other"]}
			</p>
		</div>
	);
}
