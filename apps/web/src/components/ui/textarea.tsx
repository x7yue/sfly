import type * as React from "react";
import { cn } from "#/lib/cn";
import { inputClass } from "@/components/ui/input";

/** 多行输入框，样式与 Input 一致（--secondary 底，聚焦时 ring 描边 + 3px 光晕；禁用用 disabled-* 两 token）。 */
function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
	return (
		<textarea
			data-slot="textarea"
			className={cn(inputClass, "h-auto min-h-16 resize-y py-2", className)}
			{...props}
		/>
	);
}

export { Textarea };
