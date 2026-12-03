// 暂存时嵌套仓库还没有提交的处理（#1140），从 `workspace.ts` 拆出来。
import { NESTED_REPOS_MAX } from "@sfly/schema";

/**
 * 暂存全部改动。工作区里嵌套的 git 仓库**还没有任何提交**时（`sfly init` 建的包就是这样，#1140），它没有 HEAD，记不成 `gitlink`，
 * `git add -A` 以 128 失败（`error: '<路径>/' does not have a commit checked out`），整个工作区都提交不了。只认这一种失败：
 * 把报出的路径（相对工作区、按字面）从暂存里排除再试，外层其余文件照常暂存；别的失败照常抛。返回被排除的路径（按出现的顺序）。
 * 排除的路径以后有了提交，下一轮它就是普通的 `gitlink`（#786），不丢不重。
 */
const NO_COMMIT_CHECKED_OUT = /^error: '(.+)\/' does not have a commit checked out$/gm;
const STAGE_ROUNDS_MAX = 50;
export async function stageAll<R extends { code: number; stderr: string }>(
	run: (args: string[], env: Record<string, string>) => Promise<R>,
	env: Record<string, string>,
	fail: (result: R) => unknown,
): Promise<string[]> {
	const skipped: string[] = [];
	for (let round = 0; ; round++) {
		const result = await run(
			skipped.length === 0
				? ["add", "-A"]
				: ["add", "-A", "--", ".", ...skipped.map((path) => `:(exclude,literal)${path}`)],
			env,
		);
		if (result.code === 0) return skipped;
		const found = [...result.stderr.matchAll(NO_COMMIT_CHECKED_OUT)]
			.map((m) => m[1] as string)
			.filter((path) => !skipped.includes(path));
		if (found.length === 0 || round >= STAGE_ROUNDS_MAX) {
			fail(result);
			throw new Error("git add 失败");
		}
		skipped.push(...found);
	}
}

/** 这一轮提示里的嵌套仓库：索引里的 gitlink（{@link nestedRepositories}）加上没有提交、被排除在暂存之外的，路径排序，至多 {@link NESTED_REPOS_MAX} 个。 */
export function withSkipped(
	linked: { paths: string[]; more: boolean } | undefined,
	skipped: string[],
): { paths: string[]; more: boolean } | undefined {
	const all = [...new Set([...(linked?.paths ?? []), ...skipped])].sort();
	if (all.length === 0) return undefined;
	return {
		paths: all.slice(0, NESTED_REPOS_MAX),
		more: (linked?.more ?? false) || all.length > NESTED_REPOS_MAX,
	};
}
