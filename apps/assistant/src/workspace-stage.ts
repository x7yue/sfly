// 暂存时嵌套仓库还没有提交的处理（#1140），从 `workspace.ts` 拆出来。
import { posix } from "node:path";
import { Code } from "@connectrpc/connect";
import { NESTED_REPOS_MAX } from "@sfly/schema";
import { AgentAnswer, type AgentClient } from "./agent.js";
import { platformIgnoreLines } from "./workspace-shared.js";

/**
 * 暂存全部改动。工作区里嵌套的 git 仓库**还没有任何提交**时（`sfly init` 建的包就是这样，#1140），它没有 HEAD，记不成 `gitlink`，
 * `git add -A` 以 128 失败（`error: '<路径>/' does not have a commit checked out`），整个工作区都提交不了。
 * 只认这一种失败：**退出码 128**、并且报错里点名了一个候选。**不从报错文本里切路径**（目录名里可以有换行，git 原样写进报错，
 * 按行切会认不出或切错）：候选取自 git 的 NUL 分隔输出（`ls-files -z --others --exclude-standard`：不进嵌套仓库，它们以 `<路径>/` 出现；
 * 不带 `--directory`，免得它把只含一个嵌套仓库的目录折叠成外层目录），再把「`'<候选>/' does not have a commit checked out`」
 * 当子串到报错里核对，只排除对上的（`:(exclude,literal)`），外层其余文件照常暂存。一个也对不上、或退出码不是 128，
 * 一律交给 `fail` 抛原错误，不重试、不报告跳过。返回被排除的路径（按出现的顺序）。
 * 排除的路径以后有了提交，下一轮它就是普通的 `gitlink`（#786），不丢不重。
 *
 * **平台自己排除的目录**（`.venv`、`__pycache__`、`dist`、根目录的 `.agents/skills`、共用旧仓库的会话目录）走 git 的忽略机制：
 * `ignoreFlags` 里的 `-c core.excludesFile=<平台的忽略文件>` 加在每条 `add`、`ls-files` 之前，两边天然一致；被忽略的路径 `add -A` 不进入，
 * 也不报 128，大 `.venv` 也不进候选（不会把嵌套仓库挤出读取上限）。**不用 `:(exclude)` 路径规则**：它点名了被用户的 `.gitignore` 忽略的路径时，
 * `add` 会退出 1（#1140 第 3、4 轮实测，`.agents/skills`、`/sessions/` 各翻过一次）。
 */
const STAGE_ROUNDS_MAX = 50;
/** 候选列表最多读这么多字节：读不完（仍超上限）时认不出的就照原样抛错、这一轮不提交（和 #1130「读不完不提交」一致）。 */
const CANDIDATES_MAX_BYTES = 8 * 1024 * 1024;
export async function stageAll<R extends { code: number; stderr: string; stdout: Buffer }>(
	run: (args: string[], env: Record<string, string>, keep?: number) => Promise<R>,
	env: Record<string, string>,
	fail: (result: R) => unknown,
	ignoreFlags: readonly string[] = [],
): Promise<string[]> {
	const skipped: string[] = [];
	for (let round = 0; ; round++) {
		const result = await run(
			skipped.length === 0
				? [...ignoreFlags, "add", "-A"]
				: [
						...ignoreFlags,
						"add",
						"-A",
						"--",
						".",
						...skipped.map((path) => `:(exclude,literal)${path}`),
					],
			env,
		);
		if (result.code === 0) return skipped;
		let found: string[] = [];
		if (result.code === 128 && round < STAGE_ROUNDS_MAX) {
			const listed = await run(
				[...ignoreFlags, "ls-files", "-z", "--others", "--exclude-standard"],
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

/**
 * 平台自己的忽略文件（私有临时目录里，不写进工作区、不改 `.git/info/exclude`；参数是 [原来生效的那份的路径, 临时目录]，返回加在 `add`、`ls-files` 前面的 git 参数）：原来生效的那份（`stageFlags` 里的 `core.excludesFile`，
 * 即仓库的 `.git/info/exclude`）的内容原样带上，再接平台排除对应的忽略写法（`platformIgnoreLines`）。
 */
export async function platformIgnoreFlags(
	agent: Pick<AgentClient, "readFile" | "writeFile">,
	[current, scratch]: [string, string],
	shared: boolean | undefined,
	signal: AbortSignal | undefined,
): Promise<string[]> {
	let have = "";
	try {
		have = (await agent.readFile(current, signal)).toString("utf8");
	} catch (error) {
		if (!(error instanceof AgentAnswer && error.code === Code.NotFound)) throw error;
	}
	const lead = have === "" || have.endsWith("\n") ? have : `${have}\n`;
	const path = posix.join(scratch, "platform-ignore");
	await agent.writeFile(
		path,
		Buffer.from(`${lead}${platformIgnoreLines(shared).join("\n")}\n`),
		signal,
	);
	return ["-c", `core.excludesFile=${path}`];
}
