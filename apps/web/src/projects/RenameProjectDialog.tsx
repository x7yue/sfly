import { domainKey, ProjectDisplayName, projectsApi } from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { notify } from "#/components/feedback/notify";
import { callApi } from "#/lib/api";
import { PROJECTS } from "#/lib/copy";
import { errorText } from "#/lib/format";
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
import { FormAlert, FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";

/** 改项目的显示名（标识不可改）。成功后项目切换、设置页的标题跟着变。 */
export function RenameProjectDialog({
	project,
	displayName,
	open,
	onOpenChange,
}: {
	project: string;
	displayName: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [name, setName] = useState(displayName);
	const [submitted, setSubmitted] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const queryClient = useQueryClient();
	const rename = useMutation({
		mutationFn: (display_name: string) =>
			callApi(projectsApi.rename, { params: { project }, body: { display_name } }),
		onSuccess: async (saved) => {
			onOpenChange(false);
			notify.success(`项目的显示名改成了「${saved.display_name}」`);
			await queryClient.invalidateQueries({ queryKey: domainKey(projectsApi.list) });
		},
	});
	useEffect(() => {
		if (open) {
			setName(displayName);
			setSubmitted(false);
			rename.reset();
		}
	}, [open, displayName, rename.reset]);
	const parsed = ProjectDisplayName.safeParse(name);
	const problem = parsed.success ? undefined : parsed.error.issues[0]?.message;
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (!parsed.success) input.current?.focus();
						else rename.mutate(parsed.data);
					}}
				>
					<DialogHeader>
						<DialogTitle>{PROJECTS.rename}</DialogTitle>
						<DialogDescription>
							显示名出现在项目切换和页面上；项目标识 <span className="font-mono">{project}</span>{" "}
							在地址、命令行和接口里用，不能改。
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<FormField label="显示名" required error={submitted ? problem : undefined}>
							{(control) => (
								<Input
									{...control}
									ref={input}
									autoFocus
									value={name}
									onChange={(e) => setName(e.target.value)}
								/>
							)}
						</FormField>
						{rename.isError && <FormAlert>{`没有改：${errorText(rename.error)}`}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={rename.isPending}>
							保存
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
