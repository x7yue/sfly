import type { ParamDeclView } from "@sfly/schema";
import { useEffect, useId, useState } from "react";
import { MemberText, UntrustedParts } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { TERM } from "#/lib/copy";
import { MEMBER_FIELD, member, memberPlain } from "#/lib/member-fields";
import { fixed, isPlainText, type TextPart, untrustedPartsPlain } from "#/lib/untrusted-text";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EyeIcon, EyeOffIcon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { type FieldValue, hasSecretRef, sameAsDefault } from "./trigger-form";

/** secret 参数临时显示的时长。 */
const REVEAL_MS = 5000;

/** 只在下划线后断行，不在单词中间断开；用 <wbr>，它不进读屏名称与复制的文字。 */
// 参数名是成员写的（字段表的 `param.name`）：有要写出来的字符时整个名字经 `MemberText`，在名字自己的边界上处理，
// 不按下划线拆开（拆开的每一段会各自从头算位置）；普通的名字才在下划线后面允许换行。
const breakableName = (name: string) =>
	!isPlainText(name, MEMBER_FIELD["param.name"]) ? (
		<MemberText field="param.name" text={name} />
	) : (
		name.split("_").map((part, i, parts) => (
			// biome-ignore lint/suspicious/noArrayIndexKey: 参数名按下划线切成的片段，位置就是身份
			<span key={i}>
				{part}
				{i < parts.length - 1 && (
					<>
						_<wbr />
					</>
				)}
			</span>
		))
	);

const defaultHelp = (param: ParamDeclView, value: FieldValue | undefined): string | null =>
	param.secret
		? "界面和日志中都会打码"
		: param.default !== undefined && param.type !== "boolean" && !sameAsDefault(param, value)
			? `默认 ${JSON.stringify(param.default)}`
			: null;

/**
 * 一个入口参数的表单行：标签（名称、类型、是否 secret）与按类型渲染的控件，下面依次是临时修改标记、
 * 附加控件、错误、参数的说明和帮助文字。运行抽屉和运行预设的编辑表单共用。外层是网格，
 * 这一行占满整行（subgrid）：标签列、控件列，给了 `leading` 时最前面再多一列，外层网格要按列数排好。
 */
export function ParamField({
	param,
	value,
	error,
	onChange,
	onBlur,
	disabled = false,
	help = defaultHelp(param, value),
	leading,
	refControl,
	extra,
	blankUsesDefault = false,
	presetRef,
	overridden = false,
	onResetPreset,
}: {
	param: ParamDeclView;
	value: FieldValue | undefined;
	/** 错误：控制台自己检查的一句话，或者拼着成员写的值、控制面写的原因的一句话（分段，各段在自己的边界上处理）。 */
	error?: string | TextPart[] | undefined;
	onChange?: (value: FieldValue) => void;
	onBlur?: () => void;
	/** 不能编辑（预设编辑表单里没有勾选的参数）。 */
	disabled?: boolean;
	/** 代替默认的帮助文字（默认值或打码说明；默认值只在现在的值和它不同时写）；null 不显示。 */
	help?: string | TextPart[] | null;
	/** 标签前面的一格，例如预设编辑表单的「预设」勾选框。 */
	leading?: React.ReactNode;
	/** 代替按类型渲染的控件：预设编辑表单或运行抽屉里引用项目密钥的参数，控件是填密钥名的输入框。 */
	refControl?: ((aria: Record<string, unknown>) => React.ReactNode) | undefined;
	/** 控件下面、错误之前的一块：预设编辑表单的「引用项目密钥」开关，或运行抽屉的「改用其他项目密钥」开关。 */
	extra?: React.ReactNode;
	/**
	 * 留空时由控制面按默认值填入（运行抽屉）：secret 参数的默认值引用了项目密钥时，输入框里用占位文字写明密钥名，
	 * 布尔参数是三选一的下拉（使用默认值 / true / false），看得出「没动过」和「选了关」的区别。
	 * 运行预设的编辑表单不是这样：预设保存一个值，secret 的布尔参数要选 true 或 false。
	 */
	blankUsesDefault?: boolean;
	/** 运行预设里引用了这个项目密钥（运行抽屉）：留空时沿用预设密钥，输入临时值则覆盖本次运行。 */
	presetRef?: string | undefined;
	/** 该预设参数已在本次运行抽屉里被临时修改：显示「已临时修改」标记与「恢复预设值」按钮。 */
	overridden?: boolean;
	/** 点击「恢复预设值」时调用，将该参数恢复为预设保存的值或密钥引用。 */
	onResetPreset?: () => void;
}) {
	const id = useId();
	const labelId = `${id}-label`;
	const helpId = `${id}-help`;
	const descriptionId = `${id}-description`;
	const errorId = `${id}-error`;
	const [revealed, setRevealed] = useState(false);
	useEffect(() => {
		if (!revealed) return;
		const timer = setTimeout(() => setRevealed(false), REVEAL_MS);
		return () => clearTimeout(timer);
	}, [revealed]);

	const helpText = help;
	const description = param.description ?? null;
	const describedBy = [
		error ? errorId : null,
		description ? descriptionId : null,
		helpText ? helpId : null,
	]
		.filter(Boolean)
		.join(" ");
	const aria = {
		id,
		"aria-invalid": error ? true : undefined,
		"aria-describedby": describedBy || undefined,
		"aria-required": (param.required && presetRef === undefined) || undefined,
	};
	const change = (next: FieldValue) => onChange?.(next);
	const blur = () => onBlur?.();
	const hidden = param.secret && !revealed;
	// 预设引用了项目密钥时留空沿用预设密钥；否则 secret 参数的默认值引用了项目密钥时留空用默认密钥。
	const keptPlaceholder =
		presetRef !== undefined
			? `留空沿用预设密钥 ${memberPlain("secret.name", presetRef)}`
			: blankUsesDefault && hasSecretRef(param)
				? `留空使用密钥 ${memberPlain("secret.name", param.secret_ref ?? "")}`
				: undefined;
	// secret 的布尔参数（或预设引用了项目密钥的布尔参数）没有可显示的值：开关只有开和关，没有「没选」，所以用下拉。
	const choice =
		param.type === "boolean" &&
		(presetRef !== undefined || (param.secret && (blankUsesDefault ? hasSecretRef(param) : true)));
	let control: React.ReactNode;
	if (refControl) {
		control = refControl(aria);
	} else if (choice) {
		control = (
			<NativeSelect
				{...aria}
				value={value === true ? "true" : value === false ? "false" : ""}
				disabled={disabled}
				onChange={(e) => change(e.target.value === "" ? "" : e.target.value === "true")}
				onBlur={blur}
			>
				<NativeSelectOption value="">
					{presetRef !== undefined
						? `沿用预设（密钥 ${memberPlain("secret.name", presetRef)}）`
						: blankUsesDefault
							? `使用默认值（密钥 ${memberPlain("secret.name", param.secret_ref ?? "")}）`
							: "请选择"}
				</NativeSelectOption>
				<NativeSelectOption value="true">true</NativeSelectOption>
				<NativeSelectOption value="false">false</NativeSelectOption>
			</NativeSelect>
		);
	} else if (param.type === "boolean") {
		control = (
			<div className="flex h-7.5 items-center gap-2">
				<Switch
					{...aria}
					aria-labelledby={labelId}
					checked={value === true}
					disabled={disabled}
					onCheckedChange={(checked) => change(checked)}
					onBlur={blur}
				/>
				<span className="font-mono text-mono text-ink-subtle">
					{value === true ? "true" : "false"}
				</span>
			</div>
		);
	} else if (param.type === "json") {
		control = (
			<Textarea
				{...aria}
				rows={3}
				spellCheck={false}
				className="font-mono text-mono"
				placeholder={keptPlaceholder}
				value={String(value ?? "")}
				disabled={disabled}
				onChange={(e) => change(e.target.value)}
				onBlur={blur}
			/>
		);
	} else {
		control = (
			<div className="flex gap-1.5">
				<Input
					{...aria}
					type={hidden ? "password" : "text"}
					inputMode={param.type === "number" ? "decimal" : undefined}
					autoComplete="off"
					spellCheck={false}
					className={cn((param.type === "number" || param.secret) && "font-mono")}
					value={String(value ?? "")}
					placeholder={keptPlaceholder}
					disabled={disabled}
					onChange={(e) => change(e.target.value)}
					onBlur={blur}
				/>
				{param.secret && !disabled && (
					<Button
						type="button"
						variant="ghost"
						size="icon"
						aria-label={untrustedPartsPlain(
							revealed
								? [fixed`隐藏 `, member("param.name", param.name)]
								: [fixed`临时显示 `, member("param.name", param.name), fixed` 5 秒`],
						)}
						title={revealed ? "隐藏" : "临时显示 5 秒"}
						onClick={() => setRevealed((r) => !r)}
					>
						{revealed ? <EyeOffIcon /> : <EyeIcon />}
					</Button>
				)}
			</div>
		);
	}
	return (
		<div className="col-span-full grid grid-cols-subgrid items-start">
			{leading}
			<label
				id={labelId}
				htmlFor={id}
				className="min-w-0 pt-1.5 text-body wrap-anywhere text-ink-subtle"
			>
				<span className="font-mono">{breakableName(param.name)}</span>
				{param.required && (
					<span aria-hidden className="ml-0.5 text-ink-subtle">
						*
					</span>
				)}
				<span className="block font-mono text-mono text-muted-foreground">
					{param.type}
					{param.secret && ` · ${TERM.secret}`}
				</span>
			</label>
			<div className="flex min-w-0 flex-col gap-1.25">
				{control}
				{overridden && (
					<div className="flex items-center gap-2 text-meta">
						<Badge variant="warn">已临时修改</Badge>
						{onResetPreset && (
							<Button
								type="button"
								variant="link"
								size="sm"
								className="h-auto p-0 text-meta"
								aria-label={untrustedPartsPlain([
									fixed`恢复预设值（`,
									member("param.name", param.name),
									fixed`）`,
								])}
								onClick={onResetPreset}
							>
								恢复预设值
							</Button>
						)}
					</div>
				)}
				{extra}
				{error && (
					<p id={errorId} className="m-0 text-meta text-danger">
						{typeof error === "string" ? error : <UntrustedParts parts={error} />}
					</p>
				)}
				{description && (
					<p id={descriptionId} className="m-0 text-meta text-muted-foreground">
						<MemberText field="param.description" text={description} />
					</p>
				)}
				{helpText && (
					<p id={helpId} className="m-0 text-meta text-muted-foreground">
						{typeof helpText === "string" ? helpText : <UntrustedParts parts={helpText} />}
					</p>
				)}
			</div>
		</div>
	);
}
