import { type RunView, runsApi } from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { notify } from "#/components/feedback/notify";
import { callApi } from "#/lib/api";
import { shortId } from "#/lib/format";
import { useProject } from "#/lib/project";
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
import { queueCancelModel } from "./queue-cancel";

/**
 * 02-C 的「取消排队」按钮与确认弹窗（#1403 切片 2）：复用取消运行的确认件（样式与焦点规则同 CancelRunDialog：
 * 打开时焦点在安全的「继续排队」上，误按 Enter 不会取消）。排队中的运行还没开始，确认后调现有的取消接口并回到运行记录。
 */
export function CancelQueueButton({ run }: { run: RunView }) {
	const project = useProject();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { label, title, description, keep: keepLabel, confirm } = queueCancelModel(shortId(run.id));
	const [open, setOpen] = useState(false);
	const keep = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (open) keep.current?.focus();
	}, [open]);
	const cancel = useMutation({
		mutationFn: () => callApi(runsApi.cancel, { params: { id: run.id } }),
		onSuccess: () => {
			void queryClient.invalidateQueries();
			notify.info("已取消排队");
			setOpen(false);
			void navigate({ to: "/p/$project/runs", params: { project } });
		},
		onError: (error) => notify.error("取消失败", { description: error.message }),
	});
	return (
		<>
			<Button variant="danger" onClick={() => setOpen(true)}>
				{label}
			</Button>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent className="w-[480px]" initialFocus={keep}>
					<DialogHeader>
						<DialogTitle>{title}</DialogTitle>
						<DialogDescription>{description}</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<p className="m-0 text-body text-ink-subtle">
							取消后这次运行不会开始，也不会占用 Agent 槽位；之后可以重新运行。
						</p>
					</DialogBody>
					<DialogFooter>
						<Button ref={keep} variant="ghost" onClick={() => setOpen(false)}>
							{keepLabel}
						</Button>
						<Button variant="danger" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
							{confirm}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</>
	);
}
