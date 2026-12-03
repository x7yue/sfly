// 暂存时嵌套仓库还没有提交的处理（#1140），从 `workspace.ts` 拆出来。
import { NESTED_REPOS_MAX } from "@sfly/schema";

/**
 * 暂存全部改动。工作区里嵌套的 git 仓库**还没有任何提交**时（`sfly init` 建的包就是这样，#1140），它没有 HEAD，记不成 `gitlink`，
 * `git add -A` 以 128 失败（`error: '<路径>/' does not have a commit checked out`），整个工作区都提交不了。
 * 只认这一种失败：**退出码 128**、并且报错里点名了一个候选。**不从报错文本里切路径**（目录名里可以有换行，git 原样写进报错，
 * 按行切会认不出或切错）：候选取自 git 的 NUL 分隔输出（`ls-files -z --others --exclude-standard`，并把平台自己的排除路径作为 `:(exclude)` 一起传：被忽略的、被平台排除的目录（大 `.venv`）根本不进候选，也就不会把嵌套仓库挤出读取上限；`git add -A` 对被忽略的路径本来也不报 128；不进嵌套仓库，它们以 `<路径>/` 出现；
 * 不带 `--directory`，免得它把只含一个嵌套仓库的目录折叠成外层目录），再把「`'<候选>/' does not have a commit checked out`」
 * 当子串到报错里核对，只排除对上的（`:(exclude,literal)`），外层其余文件照常暂存。一个也对不上、或退出码不是 128，
 * 一律交给 `fail` 抛原错误，不重试、不报告跳过。返回被排除的路径（按出现的顺序）。
 * 排除的路径以后有了提交，下一轮它就是普通的 `gitlink`（#786），不丢不重。
 */
const STAGE_ROUNDS_MAX = 50;
/** 把 `:(glob)…` 的路径规则换成 `:(glob,exclude)…`。 */
const excludePathspec = (path: string): string => `:(glob,exclude)${path.slice(7)}`;
/** 候选列表最多读这么多字节：读不完（仍超上限）时认不出的就照原样抛错、这一轮不提交（和 #1130「读不完不提交」一致）。 */
const CANDIDATES_MAX_BYTES = 8 * 1024 * 1024;
export async function stageAll<R extends { code: number; stderr: string; stdout: Buffer }>(
	run: (args: string[], env: Record<string, string>, keep?: number) => Promise<R>,
	env: Record<string, string>,
	fail: (result: R) => unknown,
	/**
	 * 平台自己排除的路径（`workspace-shared.ts` 的 `EXCLUDED_FROM_COMMITS`、共用旧仓库的会话目录）：暂存和候选都带，不进暂存也不进候选。
	 * 只取 `:(glob)` 写法的：根目录的 `.agents/skills` 这种直接点名的路径，在被 `.gitignore` 忽略时 `add` 会因「点名了被忽略的路径」退出 1
	 * （实测，`**\/` 开头的写法没有这个问题），它仍由后面从私有索引里拿掉的那一步处理，和以前一样。
	 */
	platformExcluded: readonly string[] = [],
): Promise<string[]> {
	const skipped: string[] = [];
	// 暂存和候选用同一组路径规则：被平台排除的目录根本不进暂存（里面无提交的仓库也就不会让 add 退出 128），也不进候选。
	const platform = platformExcluded
		.filter((path) => path.startsWith(":(glob)"))
		.map(excludePathspec);
	for (let round = 0; ; round++) {
		const result = await run(
			skipped.length === 0 && platform.length === 0
				? ["add", "-A"]
				: [
						"add",
						"-A",
						"--",
						".",
						...platform,
						...skipped.map((path) => `:(exclude,literal)${path}`),
					],
			env,
		);
		if (result.code === 0) return skipped;
		let found: string[] = [];
		if (result.code === 128 && round < STAGE_ROUNDS_MAX) {
			const listed = await run(
				["ls-files", "-z", "--others", "--exclude-standard", "--", ".", ...platform],
				env,
				CANDIDATES_MAX_BYTES,
			);
			if (listed.code === 0) {
				found = listed.stdout
					.toString("utf8")
					.split("\0")
					.filter((entry) => entry.endsWith("/"))
					.map((entry) => entry.slice(0, -1))
					.filter((path) => !skipped.includes(path))
					.filter((path) =>
						result.stderr.includes(`'${path}/' does not have a commit checked out`),
					);
			}
		}
		if (found.length === 0) {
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
