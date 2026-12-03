// 升级前建的会话共用的工作区（#1134，ADR 0035）的几条规则，从 `workspace.ts` 拆出来。

/**
 * 升级前建的会话共用的工作区（#1134，ADR 0035）。每个新会话的工作区在它下面的 `sessions/<会话 ID>/`：这个旧的共用仓库不能把它们
 * 当成自己的内容提交（别的会话的文件进了这个会话的记录），所以只有它多排除这些目录。排除的只是**会话 ID 形状的子目录**
 * （服务端生成的 UUID），不是整个 `sessions`：升级前这个名字没有保留，旧仓库里可能已经提交了 `sessions/` 下用户自己的文件，
 * 整个排除会让它们在下一次提交里变成删除。新会话的工作区里的 `sessions` 是用户自己的目录，不排除。
 * （旧仓库里已经有一个恰好是 UUID 名字的子目录时，它会被当成会话目录排除；这种命名几乎不会出现，见部署文档。）
 */
export const SHARED_WORKDIR = "/work";

/** 会话 ID（UUID）形状的目录名的通配写法：git 的 `?`、`[0-9a-f]` 不跨 `/`，只匹配这一层。 */
const SESSION_DIR_GLOB = `sessions/${[8, 4, 4, 4, 12].map((n) => "[0-9a-f]".repeat(n)).join("-")}`;

/** 共用的旧仓库在默认的 `.gitignore` 行之外多写一行：会话目录的形状。 */
export const gitignoreLines = (
	base: readonly string[],
	shared: boolean | undefined,
): readonly string[] => (shared ? [...base, `/${SESSION_DIR_GLOB}/`] : base);

/**
 * 共用的旧仓库另外显式排除的路径（不靠 `.gitignore`）：会话目录本身是 git 仓库时，外层暂存的是目录名这一条 gitlink（160000），
 * 不是它下面的文件，所以目录本身和目录下的都要列。
 */
export const sessionExclusions = (shared: boolean | undefined): string[] =>
	shared ? [`:(glob)${SESSION_DIR_GLOB}`, `:(glob)${SESSION_DIR_GLOB}/**`] : [];
