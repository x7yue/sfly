import { CheckIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "#/lib/cn";

/**
 * 勾选框：原生 `<input type="checkbox">`（label、表单提交、键盘操作都是浏览器自带的）换上设计体系的外观——
 * 16 × 16、`raised` 底、控件描边；勾选后是 accent 底、accent-fg 对勾。
 * 焦点环沿用全局 :focus-visible。禁用用 disabled-bg / disabled-border / disabled-fg 三 token（对勾一起退），不降整块不透明度。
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
				className="peer m-0 size-4 cursor-pointer appearance-none rounded-sm border border-border-field bg-raised transition-colors outline-none hover:bg-raised-2 checked:border-accent checked:bg-accent disabled:cursor-not-allowed disabled:border-disabled-border disabled:bg-disabled-bg disabled:hover:bg-disabled-bg"
				{...props}
			/>
			<CheckIcon
				aria-hidden
				className="pointer-events-none absolute size-3.5 text-accent-fg opacity-0 peer-checked:opacity-100 peer-disabled:text-disabled-fg"
			/>
		</span>
	);
}

export { Checkbox };
