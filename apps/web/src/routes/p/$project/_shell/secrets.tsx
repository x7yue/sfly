import { type SecretView, secretsApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { Banner } from "#/components/feedback/banner";
import { EmptyState, QueryView, TableSkeleton } from "#/components/feedback/states";
import { Page, PageHeader, Panel } from "#/components/page";
import { MemberText } from "#/components/untrusted-text";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { formatDateTime } from "#/lib/format";
import { ManageRequired, useManageAccess } from "#/projects/manage-required";
import { DeleteSecretDialog, SetSecretDialog } from "#/secrets/dialogs";
import { SecretUses } from "#/secrets/SecretUses";
import { Button, buttonVariants } from "@/components/ui/button";
import { KeyRoundIcon, LockIcon, TrashIcon } from "@/components/ui/icon";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/ui/table";

export const Route = createFileRoute("/p/$project/_shell/secrets")({
	staticData: { crumb: PAGE.projectSecrets },
	component: ProjectSecretsRoute,
});

/**
 * 项目设置里的「项目密钥」页（#503，ADR 0029「密钥」）：secret 参数的值以后引用它们。列表有名字、引用它的预设、最后设置的时间和人，没有值；
 * 设置（新建或整个替换）和删除。列表和写都要这个项目的「管理」范围，写只认人。页面按路径里的项目显示。
 * 知道当前用户没有「管理」时不读列表，写明要什么权限（#1075）。
 */
function ProjectSecretsRoute() {
	const { project } = Route.useParams();
	const access = useManageAccess(project);
	const secrets = useQuery({
		...apiQuery(secretsApi.list, { params: { project } }),
		enabled: access === "allowed",
	});
	const [creating, setCreating] = useState(false);
	const intro =
		"密钥的值加密存放在控制面上，设置之后页面、接口和命令行都读不回它，只能整个替换。查看和修改都需要这个项目的「管理」范围。";
	return (
		<Page>
			<PageHeader
				title={PAGE.projectSecrets}
				count={secrets.data?.secrets.length}
				description={access === "denied" ? undefined : "加密参数 · 供运行预设引用"}
				actions={
					access === "denied" ? (
						<Link
							to="/p/$project/settings"
							params={{ project }}
							className={buttonVariants({ variant: "primary" })}
						>
							前往项目设置
						</Link>
					) : (
						// 读到过列表之后才变成没有「管理」（被降级、切到别的身份）：缓存里的列表还在，按钮照样不显示（#1075）。
						access === "allowed" &&
						secrets.data &&
						secrets.data.secrets.length > 0 && (
							<Button variant="primary" onClick={() => setCreating(true)}>
								<LockIcon />
								设置密钥
							</Button>
						)
					)
				}
			/>
			{access !== "denied" && (
				<Banner tone="info" title="项目密钥说明" className="mb-3">
					{intro}
				</Banner>
			)}
			{access === "denied" ? (
				<ManageRequired project={project} what={PAGE.projectSecrets} />
			) : (
				<Panel>
					{access === "pending" ? (
						<TableSkeleton columns={5} />
					) : (
						<QueryView
							query={secrets}
							loading={<TableSkeleton columns={5} />}
							errorTitle="无法加载项目密钥"
							isEmpty={(d) => d.secrets.length === 0}
							empty={
								<EmptyState
									icon={<KeyRoundIcon />}
									title="还没有项目密钥"
									description="把数据库密码、接口令牌这类值设成项目密钥，加密存放、读不回来。"
								>
									<Button variant="primary" onClick={() => setCreating(true)}>
										设置密钥
									</Button>
								</EmptyState>
							}
						>
							{(data) => <SecretTable project={project} secrets={data.secrets} />}
						</QueryView>
					)}
				</Panel>
			)}
			<SetSecretDialog project={project} open={creating} onOpenChange={setCreating} />
		</Page>
	);
}

function SecretTable({ project, secrets }: { project: string; secrets: SecretView[] }) {
	return (
		<>
			<Table aria-label="项目密钥列表">
				<TableHeader>
					<TableRow>
						<TableHead width="fit">名字</TableHead>
						<TableHead width="grow">引用</TableHead>
						<TableHead width="fit">最后设置</TableHead>
						<TableHead width="fit">设置的人</TableHead>
						<TableHead width="fit">
							<span className="sr-only">操作</span>
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{secrets.map((secret) => (
						<SecretRow key={secret.name} project={project} secret={secret} />
					))}
				</TableBody>
			</Table>
			<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border px-4 py-2 text-caption text-muted-foreground">
				<span className="tabular-nums">共 {secrets.length} 个密钥 · 列表不含值</span>
				<span>值加密存放 · 页面、接口与命令行都读不回原值</span>
			</div>
		</>
	);
}

function SecretRow({ project, secret }: { project: string; secret: SecretView }) {
	const [replacing, setReplacing] = useState(false);
	const [deleting, setDeleting] = useState(false);
	return (
		<TableRow data-secret={secret.name}>
			<TableCell className="font-mono whitespace-nowrap text-foreground">
				<MemberText field="secret.name" text={secret.name} />
			</TableCell>
			<TableCell width="grow" className="text-ink-subtle">
				{secret.used_by.length === 0 ? (
					<span className="text-muted-foreground">没有引用</span>
				) : (
					<SecretUses uses={secret.used_by} />
				)}
			</TableCell>
			<TableCell className="font-mono whitespace-nowrap text-ink-subtle tabular-nums">
				{formatDateTime(secret.updated_at)}
			</TableCell>
			<TableCell className="whitespace-nowrap text-ink-subtle">
				<MemberText field="account.name" text={secret.updated_by} />
			</TableCell>
			<TableCell>
				<div className="flex justify-end gap-2">
					<Button size="sm" onClick={() => setReplacing(true)}>
						替换
					</Button>
					<Button size="sm" variant="danger" onClick={() => setDeleting(true)}>
						<TrashIcon />
						删除
					</Button>
				</div>
				<SetSecretDialog
					project={project}
					secret={secret}
					open={replacing}
					onOpenChange={setReplacing}
				/>
				<DeleteSecretDialog
					project={project}
					secret={secret}
					open={deleting}
					onOpenChange={setDeleting}
				/>
			</TableCell>
		</TableRow>
	);
}
