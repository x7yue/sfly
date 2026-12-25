import { useState } from "react";
import { cn } from "#/lib/cn";
import { EyeIcon, EyeOffIcon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";

/**
 * 密码输入框：右侧一个图标按钮切换明文/掩码（默认掩码）。
 * 按钮的可访问名称不含「密码」二字，免得和「密码」字段的标签撞名（表单可以按标签找到唯一的输入框）。
 */
export function PasswordInput({ className, ref, ...props }: React.ComponentProps<"input">) {
	const [shown, setShown] = useState(false);
	return (
		<div className="relative">
			<Input
				{...props}
				ref={ref}
				type={shown ? "text" : "password"}
				className={cn("pr-10", className)}
			/>
			<button
				type="button"
				aria-label={shown ? "隐藏输入内容" : "显示输入内容"}
				aria-pressed={shown}
				title={shown ? "隐藏" : "显示"}
				onClick={() => setShown((v) => !v)}
				className="absolute top-1/2 right-1 grid size-7 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
			>
				{shown ? (
					<EyeIcon aria-hidden className="size-4" />
				) : (
					<EyeOffIcon aria-hidden className="size-4" />
				)}
			</button>
		</div>
	);
}
