import { diffDocuments } from "@sfly/orchestration";
import {
	domainKey,
	type OrchestrationHeadView,
	type OrchestrationView,
	orchestrationsApi,
	queryKey,
	type StoredOrchestrationDocument,
} from "@sfly/schema";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useState } from "react";
import { ErrorMessage } from "#/components/feedback/error-message";
import { apiQuery, callApi } from "#/lib/api";
import { formatDateTime } from "#/lib/format";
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
import { Input } from "@/components/ui/input";
import { DocumentDiffView } from "./DocumentDiffView";
import { savableDocument } from "./draft";
import type { Versioning } from "./useVersionedDraft";

/** 保存被拦截时对方保存的版本（409 的 details.head，或本地草稿过期时打开页面时的最新版本）。 */
export type ConflictHead = Pick<OrchestrationHeadView, "number" | "author" | "created_at">;

/**
 * 保存冲突弹窗（锁定焦点，01-D）：别人在编辑起点之后保存了新版本。显示对方的作者和时间、最新版本与本地修改的差异，
 * 然后两个决定：主按钮「保留我的更改」把本地修改另存为新场景，次按钮「采用服务端」放弃本地修改并载入最新版本。
 * 默认焦点在次按钮上（见 dialog-focus.ts），不做自动合并。
 */
export function ConflictDialog({
	open,
	onOpenChange,
	orchestration,
	doc,
	head,
	versioning,
	onReload,
}: {
	open: boolean;
	onOpenChange(open: boolean): void;
	orchestration: OrchestrationView;
	doc: StoredOrchestrationDocument;
	head: ConflictHead | null;
	versioning: Versioning;
	/** 用最新版本重新开始编辑（放弃本地修改之后）。 */
	onReload(head: OrchestrationHeadView): void;
}) {
	const project = useProject();
	const nameId = useId();
	const formId = useId();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	// 每次打开都重新读取最新版本（对方可能又保存了）。
	const latest = useQuery({
		...apiQuery(orchestrationsApi.head, { params: { id: orchestration.id } }),
		enabled: open,
		staleTime: 0,
		refetchOnMount: "always",
	});
	const fresh = latest.data ?? null;
	const loadLatestDiff = useMemo(
		() => (fresh ? diffDocuments(doc, fresh.document) : null),
		[fresh, doc],
	);
	const [copyName, setCopyName] = useState("");
	useEffect(() => {
		if (open) setCopyName(`${orchestration.name}（我的修改）`);
	}, [open, orchestration.name]);

	const discard = () => {
		if (!fresh) return;
		versioning.dropDraft();
		queryClient.setQueryData(
			queryKey(orchestrationsApi.head, { params: { id: orchestration.id } }),
			fresh,
		);
		onOpenChange(false);
		onReload(fresh);
	};

	const saveAsNew = useMutation({
		mutationFn: async (name: string) => {
			const created = await callApi(orchestrationsApi.create, {
				params: { project },
				body: { name },
			});
			await callApi(orchestrationsApi.saveVersion, {
				params: { id: created.id },
				body: { base_version: 0, document: savableDocument(doc) },
			});
			return created;
		},
		onSuccess: (created) => {
			versioning.dropDraft();
			void queryClient.invalidateQueries({ queryKey: domainKey(orchestrationsApi.list) });
			onOpenChange(false);
			void navigate({ to: "/p/$project/orchestrations/$id", params: { project, id: created.id } });
		},
	});

	const shown: ConflictHead | null = fresh ?? head;
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="w-[640px]">
				<DialogHeader>
					<DialogTitle>保存被拦截：场景已有更新的版本</DialogTitle>
					<DialogDescription>
						你基于版本 {versioning.base.version} 编辑；
						{shown
							? `${shown.author ?? "别人"} 于 ${shown.created_at ? formatDateTime(shown.created_at) : "?"} 保存了版本 ${shown.number}。`
							: "最新版本已变化。"}
						不做自动合并：可以放弃本地修改并载入最新版本，或者把本地修改另存为新场景。
					</DialogDescription>
				</DialogHeader>
				<DialogBody>
					<div className="rounded-lg border border-border bg-surface-inset px-3 py-2.5">
						{latest.error ? (
							<p role="alert" className="m-0 text-body text-danger">
								读取最新版本失败：
								<ErrorMessage error={latest.error} />
							</p>
						) : loadLatestDiff && fresh ? (
							<DocumentDiffView
								diff={loadLatestDiff}
								beforeLabel="你的本地修改"
								afterLabel={`最新版本 ${fresh.number}`}
							/>
						) : (
							<p className="m-0 text-body text-muted-foreground">正在读取最新版本…</p>
						)}
					</div>
				</DialogBody>
				<form
					id={formId}
					className="flex items-center gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (copyName.trim()) saveAsNew.mutate(copyName.trim());
					}}
				>
					<label htmlFor={nameId} className="flex-none text-meta text-ink-subtle">
						新场景名称
					</label>
					<Input
						id={nameId}
						className="flex-1"
						value={copyName}
						maxLength={120}
						onChange={(e) => setCopyName(e.target.value)}
					/>
				</form>
				{saveAsNew.error && (
					<p role="alert" className="m-0 text-body text-danger">
						另存失败：
						<ErrorMessage error={saveAsNew.error} />
					</p>
				)}
				<DialogFooter>
					<Button variant="default" disabled={!fresh} onClick={discard}>
						采用服务端
					</Button>
					<Button
						variant="primary"
						type="submit"
						form={formId}
						disabled={!copyName.trim() || saveAsNew.isPending}
					>
						{saveAsNew.isPending ? "另存中…" : "保留我的更改"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
