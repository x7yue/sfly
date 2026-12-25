import type * as React from "react";
import { cn } from "#/lib/cn";
import { CheckIcon } from "@/components/ui/icon";

/**
 * 勾选框：原生 `<input type="checkbox">`（label、表单提交、键盘操作都是浏览器自带的）换上设计体系的外观——
 * 16 × 16、r-sm 4、`--secondary` 底、`--input` 描边；勾选后是 --primary 底、--primary-foreground 对勾。
 * 焦点环沿用全局 :focus-visible。禁用用 disabled-bg / disabled-fg 两 token（对勾一起退），不降整块不透明度。
 * `ref` 与其余属性都给 input，`className` 给外层。
 */
function Checkbox({ className, ...props }: Omit<React.ComponentProps<"input">, "type">) {
	return (
		<span
			data-slot="checkbox"
			className={cn(
				"group/checkbox relative inline-grid size-4 flex-none place-items-center text-disabled-fg",
				className,
			)}
		>
			<input
				type="checkbox"
				className="peer m-0 size-4 cursor-pointer appearance-none rounded-sm border border-input bg-secondary transition-colors outline-none hover:bg-muted checked:border-primary checked:bg-primary disabled:cursor-not-allowed disabled:border-border disabled:bg-disabled-bg disabled:hover:bg-disabled-bg"
				{...props}
			/>
			<CheckIcon
				aria-hidden
				className="pointer-events-none absolute size-4 text-primary-foreground opacity-0 peer-checked:opacity-100 peer-disabled:text-disabled-fg"
			/>
		</span>
	);
}

export { Checkbox };
