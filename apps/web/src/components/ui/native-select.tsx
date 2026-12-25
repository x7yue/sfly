import { ChevronDownIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "#/lib/cn";

/**
 * 原生下拉（shadcn/ui base-nova 拉取后按设计体系改写，外观同 Input，SPEC 5.3：高 36 · r-md · raised + border-field，chev 14 fg-3 右侧 12）。
 * 原生 select 不是模态浮层：打开时不锁定页面滚动、不拦截画布的缩放与拖拽，所以画布上的检查器里用它而不是 Base UI Select。
 * 禁用用 disabled-bg / disabled-border / disabled-fg 三 token（chevron 跟着文字一起退），不降整块不透明度。
 */
function NativeSelect({
	className,
	...props
}: Omit<React.ComponentProps<"select">, "size"> & { className?: string }) {
	return (
		<div
			data-slot="native-select-wrapper"
			className={cn("relative w-full has-[select:disabled]:text-disabled-fg", className)}
		>
			<select
				data-slot="native-select"
				className="h-9 w-full min-w-0 cursor-pointer appearance-none rounded-md border border-input bg-secondary pr-8 pl-3 text-body text-foreground transition-colors outline-none hover:bg-muted focus:border-ring focus:outline-hidden focus:focus-glow disabled:cursor-not-allowed disabled:border-border disabled:bg-disabled-bg disabled:text-disabled-fg disabled:hover:bg-disabled-bg aria-invalid:border-danger"
				{...props}
			/>
			<ChevronDownIcon
				aria-hidden="true"
				className="pointer-events-none absolute top-1/2 right-3 size-3.5 -translate-y-1/2 text-muted-foreground group-has-[select:disabled]:text-disabled-fg in-data-[slot=native-select-wrapper]:text-muted-foreground"
			/>
		</div>
	);
}

function NativeSelectOption(props: React.ComponentProps<"option">) {
	return <option data-slot="native-select-option" className="bg-secondary text-foreground" {...props} />;
}

export { NativeSelect, NativeSelectOption };
