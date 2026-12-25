import { type ComponentProps, Fragment, type ReactNode, useId } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";
import { untrustedPlain } from "#/lib/untrusted-text";
import type { FieldControlProps } from "@/components/ui/form-field";
import { useTouchFields } from "../field-drafts";
import { useInspectorReadOnly } from "./read-only";

/**
 * 检查器里一组字段的容器（1920×1080 检查器改造）：字段统一「标签置顶、控件全宽」。
 * 两条轨道：控件（minmax(0,1fr)）与右侧行内按钮（auto，`ƒ` 引用、放大编辑）。
 * 字段本身是子网格（subgrid），所以必须是它的直接子元素；其余子元素（小节标题、说明、警告）占满整行。
 * 直接把这组类名放在页签面板上，或者用 `FieldList`。
 */
export const FIELD_LIST_CLASS =
	"grid grid-cols-[minmax(0,1fr)_auto] content-start [&>*]:col-span-full";

export function FieldList({ className, children, ...props }: ComponentProps<"div">) {
	return (
		<div className={cn(FIELD_LIST_CLASS, className)} {...props}>
			{children}
		</div>
	);
}

/** 交给字段里控件的属性（与 `FormField` 的一致）；`data-field-key` 让保存被拦下时找到出错的输入框。 */
export type FieldControl = FieldControlProps & {
	"data-field-key"?: string | undefined;
	/** 只读快照里控件禁用（01-C：原生 disabled + aria-disabled，不进入 Tab 顺序）。 */
	disabled?: boolean;
	"aria-disabled"?: true | undefined;
};

/** 名称末尾这几个字符与必填星号绑在一起不折行，折行时星号不会落单。 */
const CHARS_KEPT_WITH_STAR = 3;

function Breakable({ text }: { text: string }) {
	let offset = 0;
	return text.split(/(?<=[_.-])/).map((part) => {
		const start = offset;
		offset += part.length;
		return (
			<Fragment key={start}>
				{start > 0 && <wbr />}
				{part}
			</Fragment>
		);
	});
}

/** 名称可能是节点包的输入键（别人写的）：先写出看不见的字符再拆，方向隔离在 `<bdi dir="ltr">` 里（基准方向一律从左到右，和 `UntrustedText` 一样），不影响旁边的星号和类型。 */
function LabelText({ text, required }: { text: string; required: boolean | undefined }) {
	const safe = untrustedPlain(text);
	const head = safe.slice(0, -CHARS_KEPT_WITH_STAR);
	const tail = safe.slice(-CHARS_KEPT_WITH_STAR);
	return (
		<bdi dir="ltr">
			<Breakable text={head} />
			<span className="whitespace-nowrap">
				{tail}
				{required && <span className="ml-1 text-ink-subtle">*</span>}
			</span>
		</bdi>
	);
}

/**
 * 检查器里的一个字段：名称置顶（必填星号、类型），下面是全宽的控件与行内按钮（`aside`，例如 ƒ 引用切换），
 * 再下面是错误与说明。必须放在 `FieldList` 里。
 *
 * 控件由使用方渲染，把收到的属性原样传上去：
 *
 *   <Field label="timeout" error={error} help="…">
 *     {(control) => <Input {...control} value={…} />}
 *   </Field>
 *
 * 名称元素的 id 是 `${control.id}-label`（控件自己没有 aria-label 时用 `aria-labelledby` 指过来，例如开关）。
 * `error` 只传要给用户看的错误：输入到一半的错误等字段交互过再给（field-drafts.tsx）。
 * `id` 默认自动生成；使用方要在别处找到控件时自己传。
 */
export function Field({
	label,
	mono,
	required,
	type,
	error,
	help,
	aside,
	id: given,
	fieldKey,
	children,
}: {
	label: string;
	mono?: boolean;
	required?: boolean;
	type?: string;
	error?: ReactNode;
	help?: ReactNode;
	aside?: ReactNode;
	id?: string;
	fieldKey?: string;
	children: ReactNode | ((control: FieldControl) => ReactNode);
}) {
	const generated = useId();
	const touch = useTouchFields();
	const readOnly = useInspectorReadOnly();
	const id = given ?? generated;
	const errorId = `${id}-error`;
	const helpId = `${id}-help`;
	const describedBy = [error ? errorId : null, help ? helpId : null].filter(Boolean).join(" ");
	const control: FieldControl = {
		id,
		"aria-invalid": error ? true : undefined,
		"aria-describedby": describedBy || undefined,
		"aria-required": required || undefined,
		"data-field-key": fieldKey,
		disabled: readOnly || undefined,
		"aria-disabled": readOnly ? true : undefined,
	};
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: 只记录里面的控件失焦（字段交互过，错误可以显示了），元素本身不可操作
		<div
			data-slot="field"
			onBlur={fieldKey ? () => touch(fieldKey) : undefined}
			className="relative mb-3 grid grid-cols-subgrid items-start gap-x-2 gap-y-1"
		>
			<label
				id={`${id}-label`}
				htmlFor={id}
				className={cn(
					"col-span-full min-w-0 text-meta wrap-anywhere text-ink-subtle",
					mono && "font-mono",
				)}
			>
				<LabelText text={label} required={required} />
				{/* 类型写在名称后面同一行（mono 小字），不再单独占一行 */}
				{type && (
					<span className="ml-2 font-mono text-mono-sm font-normal text-muted-foreground">
						<UntrustedText text={type} />
					</span>
				)}
			</label>
			<div className={cn("min-w-0", !aside && "col-span-full")}>
				{typeof children === "function" ? children(control) : children}
			</div>
			{aside && <div className="flex flex-none items-center gap-1">{aside}</div>}
			{(error || help) && (
				<div className="col-span-full flex min-w-0 flex-col gap-1">
					{error && (
						<p id={errorId} className="m-0 text-meta text-danger">
							{error}
						</p>
					)}
					{help && (
						<p
							id={helpId}
							className="m-0 text-meta wrap-anywhere whitespace-pre-line text-muted-foreground"
						>
							{typeof help === "string" ? <UntrustedText text={help} mode="text" /> : help}
						</p>
					)}
				</div>
			)}
		</div>
	);
}

/**
 * 把焦点放到某个字段的控件上。字段所在的节点和页签可能刚刚才渲染，找不到时等几帧再找；返回取消函数。
 * `select`：输入框里的文字整段选中（新建注释框后直接输入就替换掉默认标题）。
 */
export function focusField(key: string, { select = false } = {}): () => void {
	let frame = 0;
	let tries = 0;
	const tick = () => {
		const el = document.querySelector<HTMLElement>(`[data-field-key="${CSS.escape(key)}"]`);
		if (el) {
			el.focus();
			if (select && el instanceof HTMLInputElement) el.select();
		} else if (++tries < 20) {
			frame = requestAnimationFrame(tick);
		}
	};
	frame = requestAnimationFrame(tick);
	return () => cancelAnimationFrame(frame);
}

/** 检查器里的小节标题。 */
export function SectionTitle({ children }: { children: ReactNode }) {
	return (
		<h3 className="mt-4 mb-2 flex items-center gap-2 text-caption font-medium text-muted-foreground first:mt-0">
			{children}
		</h3>
	);
}
