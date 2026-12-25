import { Input as InputPrimitive } from "@base-ui/react/input";
import { SearchIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "#/lib/cn";

/**
 * 单行输入的统一外观（SPEC 5.3）：高 36 · r-md 10 · 边 1px border-field · 内边距 12 · 14/22 fg-1。
 * 默认 raised 底，悬浮 raised-2；聚焦时边 focus + 3px focus-halo 柔光环；禁用用 disabled-bg / disabled-border / disabled-fg 三 token，
 * 不降整块不透明度。多行输入（Textarea）、等宽输入（MonoInput）、搜索（SearchInput）、原生下拉（NativeSelect）共用这一串。
 */
export const inputClass =
	"h-9 w-full min-w-0 rounded-md border border-input bg-secondary px-3 text-body text-foreground transition-colors outline-none placeholder:text-muted-foreground hover:bg-muted focus:border-ring focus:outline-hidden focus:focus-glow disabled:cursor-not-allowed disabled:border-border disabled:bg-disabled-bg disabled:text-disabled-fg disabled:placeholder:text-disabled-fg disabled:hover:bg-disabled-bg aria-invalid:border-danger";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
	return (
		<InputPrimitive
			type={type}
			data-slot="input"
			className={cn(inputClass, className)}
			{...props}
		/>
	);
}

/** 等宽输入（URL / 数字 / 表达式）：Geist Mono 13/21，字色 fg-1（SPEC 5.3）。 */
function MonoInput({ className, type = "text", ...props }: React.ComponentProps<"input">) {
	return (
		<InputPrimitive
			type={type}
			data-slot="input-mono"
			className={cn(inputClass, "font-mono text-mono", className)}
			{...props}
		/>
	);
}

/** 搜索框：左侧 search 图标 15 fg-3 + 间距 8（SPEC 5.3）。 */
function SearchInput({ className, ...props }: React.ComponentProps<"input">) {
	return (
		<div data-slot="search-input" className="relative w-full min-w-0">
			<SearchIcon
				aria-hidden="true"
				className="pointer-events-none absolute top-1/2 left-3 size-3.75 -translate-y-1/2 text-muted-foreground"
			/>
			<InputPrimitive
				type="search"
				data-slot="input-search"
				className={cn(inputClass, "pl-9.5", className)}
				{...props}
			/>
		</div>
	);
}

export { Input, MonoInput, SearchInput };
