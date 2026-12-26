import type { Annotation } from "@sfly/schema";
import { MemberText, UntrustedText } from "#/components/untrusted-text";
import {
	ContextMenuItem,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import { hasMember } from "./annotations";

/** 节点菜单里和注释框有关的操作（编辑模式）。新建注释框只在多选的浮动工具条上（#818）。 */
export interface AnnotationMenuActions {
	annotations: readonly Annotation[];
	onJoin(annotationId: string): void;
	onLeave(annotationId: string): void;
}

function AnnotationLabel({ annotation }: { annotation: Annotation }) {
	return (
		<>
			<span className="min-w-0 truncate">
				<UntrustedText text={annotation.title} />
			</span>
			<span className="ml-auto flex-none pl-4 font-mono text-mono text-muted-foreground">
				<MemberText field="annotation.id" text={annotation.id} />
			</span>
		</>
	);
}

/**
 * 节点菜单的「加入注释框 ▸」「移出注释框 ▸」。加入列出还不包含这个节点的注释框；
 * 移出列出包含它的注释框，它是最后一个成员时注释框留下（没有成员，在检查器里删除，#818）。
 */
export function AnnotationMenuItems({
	nodeId,
	actions,
}: {
	nodeId: string;
	actions: AnnotationMenuActions;
}) {
	const joinable = actions.annotations.filter((a) => !hasMember(a, nodeId));
	const containing = actions.annotations.filter((a) => hasMember(a, nodeId));
	return (
		<>
			<ContextMenuSub>
				<ContextMenuSubTrigger disabledReason={joinable.length > 0 ? null : "没有可以加入的注释框"}>
					加入注释框
				</ContextMenuSubTrigger>
				<ContextMenuSubContent aria-label="加入注释框">
					{joinable.map((a) => (
						<ContextMenuItem key={a.id} onClick={() => actions.onJoin(a.id)}>
							<AnnotationLabel annotation={a} />
						</ContextMenuItem>
					))}
				</ContextMenuSubContent>
			</ContextMenuSub>
			<ContextMenuSub>
				<ContextMenuSubTrigger
					disabledReason={containing.length > 0 ? null : "这个节点不在注释框里"}
				>
					移出注释框
				</ContextMenuSubTrigger>
				<ContextMenuSubContent aria-label="移出注释框">
					{containing.map((a) => (
						<ContextMenuItem key={a.id} onClick={() => actions.onLeave(a.id)}>
							<AnnotationLabel annotation={a} />
						</ContextMenuItem>
					))}
				</ContextMenuSubContent>
			</ContextMenuSub>
		</>
	);
}
