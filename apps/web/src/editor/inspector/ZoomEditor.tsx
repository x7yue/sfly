import { type ReactNode, type RefObject, useRef, useState } from "react";
import { UntrustedText } from "#/components/untrusted-text";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { MaximizeIcon } from "@/components/ui/icon";
import {
	InsertReferenceButton,
	InsertReferenceGlyph,
	ReferenceEditor,
	type ReferenceEditorHandle,
} from "./ReferenceEditor";
import { type ReferenceChoice, referenceRanges } from "./reference-completion";

/**
 * 字符串、JSON 字段旁的「放大编辑」按钮：打开一个等宽字体的大弹窗，里面是同一个 ReferenceEditor（补全、引用高亮）。
 * 弹窗里的每次修改都直接走字段自己的 onChange，和在检查器里输入完全一样（撤销历史、本地草稿、字段校验），
 * 所以没有「保存 / 放弃」，关闭后检查器里已经是同一个值。
 */
interface ZoomEditorProps {
	/** 字段名：用在按钮的无障碍名称和弹窗标题里。节点包的输入名由调用方先写成纯文字（`untrustedPlain`），标题里再隔离方向。 */
	name: string;
	/** 检查器里这个输入框的无障碍名称；弹窗里的输入框在后面加「（放大编辑）」。 */
	label: string;
	value: string;
	/** null：这个字段不能写引用。 */
	choices: readonly ReferenceChoice[] | null;
	placeholder?: string;
	invalid?: boolean;
	/** 显示在输入框下面的错误与警告。 */
	error?: ReactNode;
	onChange(value: string): void;
	/** 输入框失去焦点、或弹窗关闭：这个字段交互完了，错误可以显示。 */
	onTouch?(): void;
}

export function ZoomEditor({
	name,
	label,
	value,
	choices,
	placeholder,
	invalid,
	error,
	onChange,
	onTouch,
}: ZoomEditorProps) {
	const [open, setOpen] = useState(false);
	const body = useRef<HTMLDivElement>(null);
	const editor = useRef<ReferenceEditorHandle>(null);
	return (
		<>
			<Button
				variant="ghost"
				size="icon"
				className="flex-none"
				aria-label={`放大编辑 ${name}`}
				title="放大编辑"
				onClick={() => setOpen(true)}
			>
				<MaximizeIcon />
			</Button>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					if (!next) onTouch?.();
				}}
			>
				<DialogContent
					// 补全列表在输入框下方展开，可以超出弹窗的下边缘。
					className="top-[8vh] max-h-none w-[960px] overflow-visible"
					initialFocus={() => body.current?.querySelector<HTMLElement>('[role="combobox"]') ?? true}
					// 弹窗在 React 树里是检查器的后代：不让这里的按键（Esc）冒泡成「离开检查器」。
					onKeyDown={(e) => e.stopPropagation()}
				>
					<DialogHeader>
						<DialogTitle>
							编辑{" "}
							<span className="font-mono">
								<UntrustedText text={name} />
							</span>
						</DialogTitle>
						<DialogDescription>
							修改立即生效，可以撤销。
							{choices && (
								<>
									输入 $ 或点 <InsertReferenceGlyph /> 插入引用。
								</>
							)}
						</DialogDescription>
					</DialogHeader>
					{/* 补全列表要能超出弹窗的下边缘，主体不滚动、不裁剪。 */}
					<DialogBody className="overflow-visible">
						<div ref={body} className="flex min-w-0 items-start gap-2">
							<div className="relative min-w-0 flex-1">
								<ReferenceEditor
									ref={editor}
									label={`${label}（放大编辑）`}
									value={value}
									choices={choices}
									placeholder={placeholder}
									invalid={invalid}
									minLines={18}
									maxLines={26}
									className="text-body"
									onChange={onChange}
									onBlur={onTouch}
								/>
							</div>
							{choices && <InsertReferenceButton name={name} editor={editor} />}
						</div>
						{error && <div className="text-meta text-danger">{error}</div>}
					</DialogBody>
					<DialogFooter>
						<Button onClick={() => setOpen(false)}>完成</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}

/**
 * 能写引用的文本字段（字符串、JSON 参数，子流程参数的映射）右侧的按钮：「插入引用」，再加上「放大编辑」
 * （`zoom` 为 false 时不给，例如映射到数字参数）。放大编辑用的是字段自己的值和 onChange。
 */
export function ReferenceActions({
	editor,
	zoom = true,
	...field
}: ZoomEditorProps & {
	/** 字段里的输入框：「插入引用」把引用插在它的光标处。 */
	editor: RefObject<ReferenceEditorHandle | null>;
	zoom?: boolean;
}) {
	return (
		<>
			<InsertReferenceButton
				name={field.name}
				editor={editor}
				active={referenceRanges(field.value).length > 0}
			/>
			{zoom && <ZoomEditor {...field} />}
		</>
	);
}
