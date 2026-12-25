import { adminApi } from "@sfly/schema";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { EmptyState, QueryView } from "#/components/feedback/states";
import { Page, PageHeader, Panel, SectionHeading } from "#/components/page";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { useIdentity } from "#/lib/identity";
import { Button } from "@/components/ui/button";
import { LockKeyholeIcon, RotateCwIcon } from "@/components/ui/icon";
import { MigrationProgress, MigrationStatusPill, REFRESH_MS } from "./-system-view";

export const Route = createFileRoute("/_shell/system")({
	staticData: { crumb: PAGE.system },
	component: SystemInfoPage,
});

/**
 * 账号菜单里的「系统信息」页（只给平台管理员：别人直接打开地址只看到「没有权限」、不请求接口；接口同样只认平台管理员的登录）：整个部署的状态，不属于任何项目。
 * 只读页，没有主操作；页头右侧的「立即刷新」是次按钮，重新读一次迁移进度（#503，后台迁移，`GET /admin/secret-migration`）。
 */
function SystemInfoPage() {
	const identity = useIdentity();
	// 和账号菜单里的入口同一个判断：不是平台管理员（或还不知道是谁）时不渲染进度、不请求接口（接口同样只认平台管理员）。
	const admin = identity.status === "user" && identity.user.is_platform_admin;
	if (admin) return <AdminSystem />;
	return (
		<Page>
			<PageHeader title={PAGE.system} description="整个部署的状态，只有平台管理员能看" />
			{identity.status === "unknown" ? null : (
				<Panel>
					<EmptyState
						icon={<LockKeyholeIcon />}
						title="没有权限"
						description="系统信息只有平台管理员能看。需要的话请平台管理员查看。"
					/>
				</Panel>
			)}
		</Page>
	);
}

function AdminSystem() {
	const progress = useQuery({
		...apiQuery(adminApi.secretMigration),
		refetchInterval: REFRESH_MS,
	});
	return (
		<Page>
			<PageHeader
				title={PAGE.system}
				description="整个部署的状态 · 仅平台管理员可见"
				actions={
					<Button disabled={progress.isFetching} onClick={() => void progress.refetch()}>
						<RotateCwIcon aria-hidden />
						立即刷新
					</Button>
				}
			/>
			<div className="mb-2 flex items-center gap-2">
				<SectionHeading level={2} className="m-0 flex-1">
					历史运行的 secret 值改成写入时打码
				</SectionHeading>
				{progress.data !== undefined && (
					<span className="shrink-0">
						<MigrationStatusPill data={progress.data} />
					</span>
				)}
			</div>
			<p className="m-0 mb-4 text-body text-ink-subtle">
				把历史上以明文落库的 secret
				值就地替换为掩码。可以随时离开，进度会自动保存。升级之前的运行在库里和日志文件里留着 secret
				参数的原值，读取时才打码。控制面在后台把它们逐个改成写入时打码：已结束、每次尝试都离开了
				Agent 之手的运行才处理，处理完库里和日志文件里只剩掩码。不影响新运行，也不需要停机。
			</p>
			<Panel>
				<QueryView
					query={progress}
					loading={<p className="m-0 p-5 text-body text-muted-foreground">正在读取进度…</p>}
					errorTitle="无法加载迁移进度"
				>
					{(data) => <MigrationProgress data={data} />}
				</QueryView>
			</Panel>
			<p className="m-0 mt-3 text-caption text-muted-foreground">每 10 秒自动刷新最近一次读数。</p>
		</Page>
	);
}
