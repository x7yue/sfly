import type { SecretUse } from "@sfly/schema";
import { Link } from "@tanstack/react-router";
import { MemberText } from "#/components/untrusted-text";
import { useProject } from "#/lib/project";

/**
 * 项目密钥被引用的地方：每条一行「场景 · 预设 · 参数」，场景名链到场景。三段都是成员写的，各自按字段表显示（#714）。
 * 按引用的 `kind` 分支写（现在只有运行预设，之后还有场景版本）；不认识的 kind 只写出 kind，不报错。
 */
export function SecretUses({ uses }: { uses: readonly SecretUse[] }) {
	return (
		<ul className="m-0 flex list-none flex-col items-start gap-1 p-0">
			{uses.map((use, i) => (
				// 同一个预设可以有几个参数引用同一个密钥，没有更稳的 key。
				<li
					// biome-ignore lint/suspicious/noArrayIndexKey: 列表只读，不会重排
					key={i}
					data-secret-use={use.kind}
					className="inline-flex max-w-full min-w-0 items-center rounded-md border border-border bg-secondary px-2.5 py-0.5 text-caption wrap-anywhere"
				>
					<SecretUseText use={use} />
				</li>
			))}
		</ul>
	);
}

function SecretUseText({ use }: { use: SecretUse }) {
	const project = useProject();
	switch (use.kind) {
		case "preset":
			return (
				<>
					<Link
						to="/p/$project/orchestrations/$id"
						params={{ project, id: use.scenario_id }}
						className="text-foreground hover:underline"
					>
						<MemberText field="scenario.name" text={use.scenario} />
					</Link>
					<span className="text-muted-foreground"> · </span>
					<MemberText field="preset.name" text={use.preset} />
					<span className="text-muted-foreground"> · </span>
					<span className="font-mono text-mono">
						<MemberText field="param.name" text={use.param} />
					</span>
				</>
			);
		default:
			// 比这个控制台新的引用种类：只写种类。
			return <span className="text-muted-foreground">{(use as { kind: string }).kind}</span>;
	}
}
