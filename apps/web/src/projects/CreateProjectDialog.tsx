import { domainKey, LoginName, ProjectDisplayName, ProjectIdText, projectsApi } from "@sfly/schema";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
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

/**
 * 建项目（`POST /projects`，#499 G）：只有平台管理员看得到入口（项目切换里的「建项目」，服务端照样只认平台管理员）。
 * 标识建好不能改；第一位项目管理员按登录名，不填就是自己。建好之后跳到新项目，项目切换里随之出现它。
 */
export function CreateProjectDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [id, setId] = useState("");
	const [name, setName] = useState("");
	const [admin, setAdmin] = useState("");
	const [submitted, setSubmitted] = useState(false);
	const idInput = useRef<HTMLInputElement>(null);
	const nameInput = useRef<HTMLInputElement>(null);
	const adminInput = useRef<HTMLInputElement>(null);
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const create = useMutation({
		mutationFn: (body: { id: string; display_name: string; admin?: string }) =>
			callApi(projectsApi.create, { body }),
		onSuccess: async (created) => {
			onOpenChange(false);
			notify.success(`已建项目「${created.display_name}」`);
			await queryClient.invalidateQueries({ queryKey: domainKey(projectsApi.list) });
			void navigate({ to: "/p/$project/settings", params: { project: created.id } });
		},
	});
	useEffect(() => {
		if (open) {
			setId("");
			setName("");
			setAdmin("");
			setSubmitted(false);
			create.reset();
		}
	}, [open, create.reset]);
	const idCheck = ProjectIdText.safeParse(id.trim());
	const nameCheck = ProjectDisplayName.safeParse(name);
	const adminCheck = admin.trim() === "" ? undefined : LoginName.safeParse(admin.trim());
	const problems = {
		id:
			id.trim() === ""
				? "填写项目标识"
				: idCheck.success
					? undefined
					: idCheck.error.issues[0]?.message,
		name: nameCheck.success ? undefined : nameCheck.error.issues[0]?.message,
		admin:
			adminCheck === undefined || adminCheck.success
				? undefined
				: "登录名是 1 到 32 个小写字母、数字或下划线",
	};
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<form
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						setSubmitted(true);
						if (problems.id) return idInput.current?.focus();
						if (problems.name || !nameCheck.success) return nameInput.current?.focus();
						if (problems.admin) return adminInput.current?.focus();
						create.mutate({
							id: id.trim(),
							display_name: nameCheck.data,
							...(admin.trim() === "" ? {} : { admin: admin.trim() }),
						});
					}}
				>
					<DialogHeader>
						<DialogTitle>{PROJECTS.create}</DialogTitle>
						<DialogDescription>
							项目标识出现在地址、命令行和接口里，建好之后不能改。第一位项目管理员管理这个项目的成员、令牌和
							Agent。
						</DialogDescription>
					</DialogHeader>
					<DialogBody>
						<FormField label="项目标识" required error={submitted ? problems.id : undefined}>
							{(control) => (
								<Input
									{...control}
									ref={idInput}
									autoFocus
									autoComplete="off"
									spellCheck={false}
									className="font-mono"
									value={id}
									onChange={(e) => setId(e.target.value)}
								/>
							)}
						</FormField>
						<FormField label="显示名" required error={submitted ? problems.name : undefined}>
							{(control) => (
								<Input
									{...control}
									ref={nameInput}
									value={name}
									onChange={(e) => setName(e.target.value)}
								/>
							)}
						</FormField>
						<FormField
							label="第一位项目管理员"
							help="填登录名；不填就是你自己。"
							error={submitted ? problems.admin : undefined}
						>
							{(control) => (
								<Input
									{...control}
									ref={adminInput}
									autoComplete="off"
									spellCheck={false}
									className="font-mono"
									placeholder="你自己"
									value={admin}
									onChange={(e) => setAdmin(e.target.value)}
								/>
							)}
						</FormField>
						{create.isError && <FormAlert>{`没有建：${errorText(create.error)}`}</FormAlert>}
					</DialogBody>
					<DialogFooter>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							取消
						</Button>
						<Button type="submit" variant="primary" disabled={create.isPending}>
							建项目
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}
