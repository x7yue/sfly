import { Input as InputPrimitive } from "@base-ui/react/input";
import type * as React from "react";
import { cn } from "#/lib/cn";
import { SearchIcon } from "@/components/ui/icon";

/**
 * 单行输入的统一外观（shadcn base-nova 风格，docs/DESIGN-SYSTEM.md §5）：高 36（h-9）· r-md 8 · 边 1px --input · 内边距 12（px-3）· 14/20 前景字。
 * 默认 --secondary 底，悬浮 --muted；聚焦时边 --ring + 3px focus-halo 柔光环；禁用用 disabled-bg / disabled-fg（边框回退到默认 border），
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

/** 等宽输入（URL / 数字 / 表达式）：Geist Mono 13/20。 */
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

/** 搜索框：左侧 search 图标 16 + 输入框左内边距 40（pl-10，原 38 对齐 4px 网格）。 */
function SearchInput({ className, ...props }: React.ComponentProps<"input">) {
	return (
		<div data-slot="search-input" className="relative w-full min-w-0">
			<SearchIcon
				aria-hidden="true"
				className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
			/>
			<InputPrimitive
				type="search"
				data-slot="input-search"
				className={cn(inputClass, "pl-10", className)}
				{...props}
			/>
		</div>
	);
}

export { Input, MonoInput, SearchInput };
