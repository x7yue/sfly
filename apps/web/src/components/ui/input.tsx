import { Input as InputPrimitive } from "@base-ui/react/input";
import type * as React from "react";
import { cn } from "#/lib/cn";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
	return (
		<InputPrimitive
			type={type}
			data-slot="input"
			className={cn(
				"h-7.5 w-full min-w-0 rounded-md border border-border-field bg-sunk px-2.25 text-body text-fg-1 transition-colors outline-none placeholder:text-fg-3 focus:border-focus focus:outline-hidden focus:focus-glow disabled:cursor-not-allowed disabled:opacity-40 aria-invalid:border-danger",
				className,
			)}
			{...props}
		/>
	);
}

export { Input };
