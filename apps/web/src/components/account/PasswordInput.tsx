import { useState } from "react";
import { cn } from "#/lib/cn";
import { Button } from "@/components/ui/button";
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
			<Button
				type="button"
				variant="ghost"
				size="icon-sm"
				aria-label={shown ? "隐藏输入内容" : "显示输入内容"}
				aria-pressed={shown}
				title={shown ? "隐藏" : "显示"}
				onClick={() => setShown((v) => !v)}
				className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground hover:text-foreground"
			>
				{shown ? (
					<EyeIcon aria-hidden className="size-4" />
				) : (
					<EyeOffIcon aria-hidden className="size-4" />
				)}
			</Button>
		</div>
	);
}
