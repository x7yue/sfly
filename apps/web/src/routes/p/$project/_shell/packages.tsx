import { orchestrationsApi, packagesApi } from "@sfly/schema";
import { useQueries, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { z } from "zod";
import { useListNavigation } from "#/components/list-navigation";
import { apiQuery } from "#/lib/api";
import { PAGE } from "#/lib/copy";
import { useProject } from "#/lib/project";
import { ImportPackageDialog, PackagesView } from "#/packages/PackagesView";
import {
	isPackageTab,
	type PackageTabId,
	packageReferences,
	packageRows,
	selectPackage,
	versionRows,
} from "#/packages/packages-model";

/** 选中的包、版本与详情 tab 放在查询参数里，可以直接分享链接；不传时选第一个包的最新版本、概览 tab。 */
const PackagesSearch = z.object({
	name: z.string().optional(),
	version: z.string().optional(),
	tab: z.string().optional(),
});

export const Route = createFileRoute("/p/$project/_shell/packages")({
	staticData: { crumb: PAGE.packages },
	validateSearch: PackagesSearch,
	component: PackagesPage,
});

function PackagesPage() {
	const project = useProject();
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const packages = useQuery(apiQuery(packagesApi.list, { params: { project } }));
	useListNavigation();
	const [importOpen, setImportOpen] = useState(false);
	const importButton = useRef<HTMLButtonElement>(null);
	const now = new Date();
	const list = packages.data?.packages;
	const rows = list ? packageRows(list, now) : [];
	const selectedRow = selectPackage(rows, search.name);
	const selectedPkg = selectedRow ? list?.find((p) => p.name === selectedRow.name) : undefined;
	const tab: PackageTabId = isPackageTab(search.tab) ? search.tab : "overview";
	const versions = selectedPkg ? versionRows(selectedPkg, search.version, now) : [];
	const currentVersion = versions.find((v) => v.isCurrent)?.version;

	const detail = useQuery({
		...apiQuery(packagesApi.version, {
			params: { project, name: selectedPkg?.name ?? "", version: currentVersion ?? "" },
		}),
		enabled: selectedPkg !== undefined && currentVersion !== undefined,
		staleTime: Number.POSITIVE_INFINITY, // 已发布的版本不可变
	});

	// 「引用」tab：场景最新版本里锁定的节点包版本（没有直接接口，列出场景再取各自的最新版本）。
	const orchestrations = useQuery({
		...apiQuery(orchestrationsApi.list, { params: { project }, query: {} }),
		enabled: tab === "refs" && selectedPkg !== undefined,
	});
	const orchs = orchestrations.data?.orchestrations ?? [];
	const heads = useQueries({
		queries: orchs.map((o) => ({
			...apiQuery(orchestrationsApi.head, { params: { id: o.id } }),
			enabled: tab === "refs",
			staleTime: Number.POSITIVE_INFINITY,
		})),
	});
	const headsLoaded = heads.length > 0 && heads.every((h) => h.data !== undefined);
	const refs =
		tab === "refs" && selectedRow && orchestrations.data && (orchs.length === 0 || headsLoaded)
			? packageReferences(
					selectedRow.name,
					orchs,
					heads.map((h) => h.data?.document.packages),
				)
			: undefined;
	const refsError = orchestrations.isError
		? orchestrations.error
		: heads.find((h) => h.isError)?.error;

	return (
		<>
			<PackagesView
				project={project}
				now={now}
				packages={list}
				error={packages.isError ? packages.error : undefined}
				onRetry={() => void packages.refetch()}
				selectedName={search.name}
				selectedVersion={search.version}
				tab={tab}
				onTabChange={(next) => {
					void navigate({
						search: (prev) => ({ ...prev, tab: next }),
						replace: true,
					});
				}}
				onSelectPackage={(name) => {
					// 换包时重置版本；tab 保留。
					void navigate({ search: { name, tab } });
				}}
				onSelectVersion={(version) => {
					void navigate({
						search: (prev) => ({
							...prev,
							name: selectedPkg?.name ?? prev.name,
							version,
							tab: "versions",
						}),
					});
				}}
				versionView={detail.data}
				versionError={detail.isError ? detail.error : undefined}
				onRetryVersion={() => void detail.refetch()}
				refs={refs}
				refsError={refsError}
				onRetryRefs={() => {
					void orchestrations.refetch();
					for (const h of heads) if (h.isError) void h.refetch();
				}}
				onImport={() => setImportOpen(true)}
				importButtonRef={importButton}
			/>
			<ImportPackageDialog
				open={importOpen}
				onOpenChange={setImportOpen}
				returnFocus={importButton}
			/>
		</>
	);
}
