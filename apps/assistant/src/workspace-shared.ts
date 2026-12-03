// 提交时排除哪些路径（平台自己的、#752；升级前建的会话共用的工作区的会话目录，#1134，ADR 0035），从 `workspace.ts` 拆出来。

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
 * 共用的旧仓库另外显式排除的路径（不靠 `.gitignore`）：会话目录下的文件（`…/**`）直接按路径排除。会话目录**本身**是 git 仓库时，
 * 外层暂存的是目录名这一条 gitlink（160000）：它另外按索引项的模式找（{@link SESSION_DIR_PATHSPEC}、{@link isSessionDirName}），
 * 只有 gitlink 才排除——旧仓库里恰好以 UUID 命名的普通文件照常跟踪。
 */
export const sessionExclusions = (shared: boolean | undefined): string[] =>
	shared ? [`:(glob)${SESSION_DIR_GLOB}/**`] : [];

/** 会话目录本身的路径规则（用来列出索引里这一层的项，再按模式挑出 gitlink）。 */
export const SESSION_DIR_PATHSPEC = `:(glob)${SESSION_DIR_GLOB}`;

const SESSION_DIR_NAME = /^sessions\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 索引里的这条路径是不是会话目录的名字。 */
export const isSessionDirName = (path: string): boolean => SESSION_DIR_NAME.test(path);

/**
 * 暂存时显式排除的路径：不靠 `.gitignore`（它在模型手里，删了、改了、写 `!.venv/` 都一样，#752）。命令在工作区根目录里执行：
 * `.agents/skills` 是相对根的路径，只管根目录那一个；`.venv`、`__pycache__`、`dist` 是任何一层的同名目录（节点包在子目录里，uv 把
 * 虚拟环境建在包目录里），写成 `:(glob)` 的路径规则，只认整段目录名（`distinct/` 不算）。
 */
export const EXCLUDED_FROM_COMMITS = [
	".agents/skills",
	":(glob)**/.venv/**",
	":(glob)**/__pycache__/**",
	":(glob)**/dist/**",
] as const;

/**
 * 平台自己的忽略文件里的行（暂存和候选枚举用，`core.excludesFile` 指向它）：和上面平台排除的路径逐条等价——根目录的 `.agents/skills`、任何一层
 * 的 `.venv`、`__pycache__`、`dist`、共用旧仓库的会话目录。走 git 的忽略机制而不是 `:(exclude)` 路径规则：路径规则点名了被用户的
 * `.gitignore` 忽略的路径时 `git add` 会退出 1（#1140 第 3、4 轮实测，`.agents/skills`、`/sessions/` 各翻过一次）；被忽略的路径 `add -A`
 * 不进入，也不报 128 或 1。已跟踪的文件不受忽略影响，由后面从私有索引拿掉排除路径的那一步处理。
 */
export const platformIgnoreLines = (shared: boolean | undefined): string[] => [
	"/.agents/skills/",
	".venv/",
	"__pycache__/",
	"dist/",
	...(shared ? [`/${SESSION_DIR_GLOB}/`] : []),
];

/**
 * 目录本身是嵌套 git 仓库（`gitlink`）时，索引项就叫 `.venv`、`__pycache__`、`dist`，不是目录下的文件，上面的 `**\/名字/**` 匹配不到它：
 * 另按名字找出这些项，是 `gitlink` 的才排除；同名的普通文件照常提交（#752）。
 */
export const EXCLUDED_NAMES = [
	":(glob)**/.venv",
	":(glob)**/__pycache__",
	":(glob)**/dist",
] as const;
export const EXCLUDED_NAME = /(^|\/)(\.venv|__pycache__|dist)$/;
