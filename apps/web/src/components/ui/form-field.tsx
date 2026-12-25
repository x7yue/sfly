import { Children, useId } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { cn } from "#/lib/cn";

/**
 * 表单字段：标签、控件、帮助文字、错误（docs/DESIGN-SYSTEM.md §6.4「表单与校验」，docs/DESIGN-SYSTEM.md §5 + vibedesign 028）。
 * 错误与帮助用 `aria-describedby` 关联到控件，出错时控件带 `aria-invalid`（红色描边）。控件由使用方渲染，把收到的属性原样传上去：
 *
 *   <FormField label="场景名称" required error={submitted ? nameError : undefined}>
 *     {(control) => <Input {...control} value={name} onChange={…} />}
 *   </FormField>
 *
 * 布局不跳动（028）：标签、控件之间 8（gap-2）；说明 / 错误的行位始终预留（min-h-5，13/20），没有消息时是空行——
 * 错误出现时只替换同一位置的文字，下面的字段不挪位。
 *
 * 校验的时机：提交按钮只在提交进行中禁用，不用来拦校验；第一次提交前不显示错误，提交失败后把焦点放到第一个出错的
 * 字段，之后随输入更新错误。服务端返回的错误用 `FormAlert` 写在弹窗里，不发通知。
 */
export interface FieldControlProps {
	id: string;
	"aria-invalid": true | undefined;
	"aria-describedby": string | undefined;
	"aria-required": true | undefined;
}

export function FormField({
	label,
	required = false,
	help,
	error,
	className,
	children,
}: {
	label: React.ReactNode;
	/** 必填：标签后加一个中性的 *，控件带 aria-required。 */
	required?: boolean;
	help?: React.ReactNode;
	/** 已经该让用户看到的错误（第一次提交之前不传）。 */
	error?: string | undefined;
	className?: string;
	children: (control: FieldControlProps) => React.ReactNode;
}) {
	const id = useId();
	const helpId = `${id}-help`;
	const errorId = `${id}-error`;
	const describedBy = [error ? errorId : null, help ? helpId : null].filter(Boolean).join(" ");
	return (
		<div data-slot="form-field" className={cn("flex flex-col gap-2", className)}>
			<label htmlFor={id} className="text-meta text-ink-subtle">
				{label}
				{required && (
					<span aria-hidden className="ml-1 text-muted-foreground">
						*
					</span>
				)}
			</label>
			{children({
				id,
				"aria-invalid": error ? true : undefined,
				"aria-describedby": describedBy || undefined,
				"aria-required": required || undefined,
			})}
			<div data-slot="form-field-message" className="min-h-5 text-meta">
				{error ? (
					<p id={errorId} className="m-0 text-meta text-danger">
						{error}
					</p>
				) : help ? (
					<p id={helpId} className="m-0 text-meta text-muted-foreground">
						{help}
					</p>
				) : null}
			</div>
		</div>
	);
}

/**
 * 提交失败（服务端错误）：写在弹窗或表单里、提交按钮上方，出现时读屏读一次。**里面的文字（字符串）一律经 `UntrustedText`**（#699）：
 * 接口的错误信息里可能拼着 Agent 报的原文（名称、原因），而这一句是读屏立刻读的；不再逐条判断哪条里有别人的文字。
 */
export function FormAlert({
	children,
	className,
}: {
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<p role="alert" data-slot="form-alert" className={cn("m-0 text-body text-danger", className)}>
			{Children.map(children, (child) =>
				typeof child === "string" ? <UntrustedText text={child} mode="text" /> : child,
			)}
		</p>
	);
}
