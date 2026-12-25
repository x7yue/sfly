// 自定义 lint 规则的检查，分两类：
//   - biome-plugins/*.grit（下面的大段）：匹配的是具体写法（deps.db、runsApi.get、#event……），被拦的代码改了名，
//     或者规则自己写坏了，规则就静默地不再拦任何东西，没有哪个检查会报错。所以每个规则配两组样例，这里用真实的 biome 跑一遍：
//     biome-plugins/fixtures/<规则名>/hit/   应该命中。要命中的那一行，上一行写 `// @hit`（JSX 里写 `{/* @hit */}`）；
//     biome-plugins/fixtures/<规则名>/miss/  不应命中：同样的写法落在规则的范围之外，或者用了规则允许的写法。
//     样例文件按规则看的路径存放（例如 hit/apps/web/e2e/xxx.ts）：规则按文件路径划范围。
//     fixtures/ 在 biome.json 的 files.includes 里被排除，`pnpm lint:ts` 不检查它们，否则「应该命中」的样例会让它失败。
//     每个规则单独跑一遍（只加载这一个规则），报出的诊断才对得上这个规则；另外再基于仓库真实的 biome.json（含全部 overrides）
//     跑一遍全部 hit/miss 样例与重叠目录探针，防止 overrides 路径写错、漏配或互相覆盖导致规则静默失效。
//   - Biome 2.4.5 overrides 语义（实测结论，由本文件末尾的重叠目录与跨目录探针守卫）：
//     1. 顶层 `plugins` 与 `overrides[].plugins` 对同一文件均为「累加合并」而非后条覆盖前条；省略 `plugins` 或写
//        `plugins: []` 的后续 override（如 components/ui/**、components/feedback/**、**/*.test.ts）不会清空前面启用的插件；
//        需要排除子目录时必须在对应 override 的 `includes` 里写否定模式（如 `!apps/web/src/components/ui/**`）。
//     2. `overrides[].linter.rules.style.noRestrictedImports` 对同一文件是「整条替换」不合并，所以 components/ui/**、
//        components/feedback/** 重复写全了别名规则；而只有 `plugins` 字段的 override 不会影响前面设置的 linter 规则。
//     3. 4 条在 `.grit` 内无正向 `$filename` 约束的规则保持等价全仓作用域：`e2e-fixed-wait`、`run-view-cache`、`single-entry`
//        留在顶层 `plugins`，`no-raw-table`（仅匹配 JSX 元素；Biome 默认 jsxEverywhere: true，.js/.mjs/.cjs 同样解析 JSX）
//        按 `["**/*.tsx", "**/*.jsx", "**/*.js", "**/*.mjs", "**/*.cjs", "!apps/web/src/components/ui/**"]` 生效。
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { repoRoot } from "./support/agent-binary.js";
import { retryOnWorkspaceRace } from "./support/biome-lint.js";
import { makeTempDirSync } from "./support/temp-dir.js";

const pluginsDir = join(repoRoot, "biome-plugins");
const fixturesDir = join(pluginsDir, "fixtures");
const biomeBin = join(repoRoot, "node_modules", ".bin", "biome");

const plugins = readdirSync(pluginsDir)
	.filter((name) => name.endsWith(".grit"))
	.map((name) => name.slice(0, -".grit".length))
	.sort();

/** 目录下的全部文件，路径相对于 dir。 */
function filesUnder(dir: string): string[] {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
}

function subdirs(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

const HIT_MARKER = /(?:\/\/|\{\/\*)\s*@hit\b/;

/** 文件里标了 `@hit` 的行的下一行：规则要在这一行报出诊断。 */
function expectedHitLines(file: string): number[] {
	const lines = readFileSync(file, "utf8").split("\n");
	const expected: number[] = [];
	lines.forEach((line, index) => {
		if (HIT_MARKER.test(line)) expected.push(index + 2);
	});
	return expected;
}

type Diagnostic = {
	category: string;
	message: string;
	location?: { path: string; start: { line: number } };
};

const scratch = makeTempDirSync("sfly-biome-plugins-");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** 只加载 `plugin` 这一个规则，用 biome lint 检查 `dir`，返回诊断和检查过的文件数。 */
function lint(plugin: string, dir: string): { diagnostics: Diagnostic[]; files: number } {
	const configDir = join(scratch, `${plugin}-${relative(fixturesDir, dir).replaceAll("/", "-")}`);
	mkdirSync(configDir, { recursive: true });
	writeFileSync(
		join(configDir, "biome.json"),
		JSON.stringify({
			vcs: { enabled: false },
			files: { includes: ["**"] },
			// 关掉内置规则：诊断只来自这个规则。
			linter: { rules: { recommended: false } },
			plugins: [join(pluginsDir, `${plugin}.grit`)],
		}),
	);
	// biome 偶发工作区竞态（CPU 紧张时 `internalError/fs: The file does not exist in the workspace`，
	// 和规则、样例的内容无关），出现时重跑，见 support/biome-lint.ts。
	return retryOnWorkspaceRace(() => {
		const result = spawnSync(
			biomeBin,
			["lint", `--config-path=${configDir}`, "--reporter=json", dir],
			// 在样例目录里跑：biome 会先扫描工作目录里的全部文件，工作目录只有样例时扫描的范围小得多。
			// 诊断里的路径相对于工作目录。
			{ cwd: dir, encoding: "utf8" },
		);
		let report: { summary: { changed: number; unchanged: number }; diagnostics: Diagnostic[] };
		try {
			report = JSON.parse(result.stdout);
		} catch {
			throw new Error(
				`biome lint 没有给出 JSON 报告（退出码 ${result.status}）：\n${result.stderr}`,
			);
		}
		return {
			diagnostics: report.diagnostics,
			files: report.summary.changed + report.summary.unchanged,
		};
	});
}

/** 把诊断换成「相对 fixtures 的路径:行号」；诊断里的路径相对于 `dir`（biome 的工作目录）。 */
function placesOf(diagnostics: Diagnostic[], dir: string): string[] {
	return diagnostics
		.map(
			(d) =>
				`${relative(fixturesDir, resolve(dir, d.location?.path ?? "?"))}:${d.location?.start.line}`,
		)
		.sort();
}

type BiomeConfig = {
	plugins?: string[];
	overrides?: { includes?: string[]; plugins?: string[]; linter?: unknown }[];
	[key: string]: unknown;
};

const realBiomeConfig = JSON.parse(
	readFileSync(join(repoRoot, "biome.json"), "utf8"),
) as BiomeConfig;

/**
 * 在临时目录里用仓库真实的 `biome.json`（只关掉 vcs，保留全部 files / linter / overrides / plugins）
 * 跑 `biome lint`，用于验证真实配置下 `overrides[].plugins` 与 `linter.rules` 是否真正生效。
 */
function lintWithRealConfig(
	workDir: string,
	targets: string[],
): { diagnostics: Diagnostic[]; files: number } {
	writeFileSync(
		join(workDir, "biome.json"),
		JSON.stringify({
			...realBiomeConfig,
			vcs: { enabled: false },
		}),
	);
	return retryOnWorkspaceRace(() => {
		// 不用 --config-path：让 Biome 从 workDir 根加载 biome.json，overrides[].includes 才能按相对路径精确匹配。
		const result = spawnSync(biomeBin, ["lint", "--reporter=json", ...targets], {
			cwd: workDir,
			encoding: "utf8",
		});
		let report: { summary: { changed: number; unchanged: number }; diagnostics: Diagnostic[] };
		try {
			report = JSON.parse(result.stdout);
		} catch {
			throw new Error(
				`biome lint 没有给出 JSON 报告（退出码 ${result.status}）：\n${result.stderr}`,
			);
		}
		return {
			diagnostics: report.diagnostics,
			files: report.summary.changed + report.summary.unchanged,
		};
	});
}

/** 把诊断里的路径规范成相对 workDir 的 POSIX 路径，兼容相对路径与 realpath 绝对路径。 */
function relPathIn(workDir: string, diagPath: string | undefined): string {
	const base = realpathSync(workDir);
	return relative(base, resolve(base, diagPath ?? "?")).replaceAll("\\", "/");
}

describe("自定义 lint 规则（biome-plugins/）", () => {
	it("每个规则文件都登记在 biome.json 里（顶层 plugins 或 overrides[].plugins），无遗漏、无孤立引用、无重复", () => {
		const rawRegistered = [
			...(realBiomeConfig.plugins ?? []),
			...(realBiomeConfig.overrides ?? []).flatMap((override) => override.plugins ?? []),
		].map((p) => p.replace(/^\.\//, ""));
		expect(
			new Set(rawRegistered).size,
			"biome.json 里同一个规则文件被登记了多次（顶层 plugins 或多条 overrides[].plugins 重复引用）：每条规则只登记一次，避免重复执行。",
		).toBe(rawRegistered.length);
		const registered = [...rawRegistered].sort();
		const expected = plugins.map((name) => `biome-plugins/${name}.grit`);
		expect(
			registered,
			'biome-plugins/ 里的规则文件和 biome.json（顶层 plugins 与 overrides[].plugins）不一致：新规则要登记到对应作用域的 overrides[].plugins（写 "./biome-plugins/<名字>.grit"），不然它不会生效；删掉规则文件时同时删掉这一行。',
		).toEqual(expected);
	});

	it("no-direct-output：规则里的名字、规则文件开头的清单、ARCHITECTURE 里的名字三处一致", () => {
		// 清单是封闭的：规则认哪几种写法，就是文档列的那几种，每一种有名字（样例要求每个名字至少命中一次，见下）。
		// 新加一种写法没写进清单、或者文档里列了规则里没有的名字，这里红。
		const grit = readFileSync(join(pluginsDir, "no-direct-output.grit"), "utf8");
		const declared = [
			...new Set([...grit.matchAll(/\$form = "([\w-]+)"/g)].map((m) => m[1])),
		].sort();
		expect(
			declared.length,
			"规则里没有读到 $form 的名字：这条测试的读法和规则的写法对不上",
		).toBeGreaterThan(20);
		// 规则文件开头的清单：每一种写法一行，行首是 `[名字]`。按行首取、整个比，两个方向都查：清单里多列了规则里没有的名字、
		// 或者少列了规则里有的名字，这里都红（按子串找「名字出现在注释的哪一行」会被别的写法的说明里的同样的字挡住）。
		const listed = grit
			.split("\n")
			.flatMap((line) => /^\/\/\s+`\[([a-z][a-z-]*)\]`/.exec(line)?.[1] ?? []);
		expect(new Set(listed).size, "规则文件开头的清单里有重复的名字：每一种写法只写一行。").toBe(
			listed.length,
		);
		expect(
			[...listed].sort(),
			"规则文件开头的清单（行首的 `[名字]`）和规则里的 $form 名字不一致：规则认的写法要在清单里列全，清单里不能有规则里没有的名字。",
		).toEqual(declared);
		const architecture = readFileSync(join(repoRoot, "docs", "ARCHITECTURE.md"), "utf8");
		const paragraph = architecture
			.split("\n")
			.find((line) => line.includes("no-direct-output.grit"));
		expect(
			paragraph,
			"docs/ARCHITECTURE.md 里找不到讲 no-direct-output 规则的那一段",
		).toBeDefined();
		const documented = [
			...new Set([...(paragraph ?? "").matchAll(/`\[([a-z][a-z-]*)\]`/g)].map((m) => m[1])),
		].sort();
		expect(
			documented,
			"docs/ARCHITECTURE.md 里写的 `[名字]` 和规则里的 $form 名字不一致：规则认的写法要在文档里列全，文档里不能有规则里没有的名字。",
		).toEqual(declared);
	});

	it("fixtures/ 里没有找不到规则的样例目录", () => {
		const orphans = subdirs(fixturesDir).filter((name) => !plugins.includes(name));
		expect(
			orphans,
			"biome-plugins/fixtures/ 下的目录名要和规则文件同名（biome-plugins/<名字>.grit）：规则改名或删除时，样例目录一起改名或删除。",
		).toEqual([]);
	});

	describe.each(plugins)("%s", (plugin) => {
		const hitDir = join(fixturesDir, plugin, "hit");
		const missDir = join(fixturesDir, plugin, "miss");
		const hitFiles = subdirs(join(fixturesDir, plugin)).includes("hit") ? filesUnder(hitDir) : [];
		const missFiles = subdirs(join(fixturesDir, plugin)).includes("miss")
			? filesUnder(missDir)
			: [];

		it("有应该命中和不应命中的样例", () => {
			const how = `新规则要配样例：在 biome-plugins/fixtures/${plugin}/hit/ 放会被命中的文件（命中的那一行上一行写 // @hit），在 miss/ 放同样写法但不该命中的文件（落在规则范围之外，或用了规则允许的写法）；目录结构按规则看的文件路径来（例如 hit/apps/web/e2e/xxx.ts）。`;
			expect(hitFiles, `${plugin}.grit 没有「应该命中」的样例。${how}`).not.toEqual([]);
			expect(missFiles, `${plugin}.grit 没有「不应命中」的样例。${how}`).not.toEqual([]);
		});

		it("应该命中的样例，每个 @hit 标出的行都被报出，没有多报", () => {
			if (hitFiles.length === 0) return;
			const expected = hitFiles
				.flatMap((file) =>
					expectedHitLines(join(hitDir, file)).map((line) => `${plugin}/hit/${file}:${line}`),
				)
				.sort();
			expect(
				expected,
				`biome-plugins/fixtures/${plugin}/hit/ 里没有 // @hit 标记：在每个会被命中的那一行的上一行写 // @hit（JSX 里写 {/* @hit */}）。`,
			).not.toEqual([]);

			const { diagnostics, files } = lint(plugin, hitDir);
			expect(
				diagnostics
					.filter((d) => d.category !== "plugin")
					.map((d) => `${d.category}: ${d.message}`),
				"样例文件里有规则以外的诊断（语法错误，或 biome-ignore 放行注释没有起作用）：规则没有真正跑到这些写法，先把样例改成能解析、放行写法和规则对得上的代码。",
			).toEqual([]);
			expect(
				files,
				"biome 没有检查全部样例文件（扩展名不认识，或被 biome.json 的忽略规则跳过）。",
			).toBe(hitFiles.length);
			expect(
				placesOf(diagnostics, hitDir),
				`biome-plugins/${plugin}.grit 报出的位置和样例里 // @hit 标出的不一致：规则匹配的写法改了、匹配条件写坏了，或样例没跟上规则；多报的位置说明规则拦了不该拦的写法。`,
			).toEqual(expected);

			// 规则里每一种写法有名字（`$form = "名字"`，诊断以 `[名字]` 开头）：样例要把每一种都命中过。只看位置，
			// 样例删掉一半、或者规则里新加了一种写法没配样例，这条测试照样绿，哪一种写法没有被守住也看不出来。
			const grit = readFileSync(join(pluginsDir, `${plugin}.grit`), "utf8");
			const declared = [
				...new Set([...grit.matchAll(/\$form = "([\w-]+)"/g)].map((m) => m[1])),
			].sort();
			if (declared.length > 0) {
				const reported = [
					...new Set(
						diagnostics.map(
							(d) => /^\[([\w-]+)\]/.exec(d.message)?.[1] ?? `（没有名字）${d.message}`,
						),
					),
				].sort();
				expect(
					reported,
					`biome-plugins/${plugin}.grit 里的每一种写法（$form 的名字）都要在 fixtures/${plugin}/hit/ 里有样例命中它：样例少了哪一种，或者规则里新加的写法没配样例，这里会不一致；报出的名字不在规则里说明诊断的写法和规则对不上。`,
				).toEqual(declared);
			}
		});

		it("不应命中的样例，一个诊断也没有", () => {
			if (missFiles.length === 0) return;
			for (const file of missFiles) {
				expect(
					expectedHitLines(join(missDir, file)),
					`${plugin}/miss/${file} 里有 // @hit 标记：「不应命中」的样例不标命中，要命中的样例放到 hit/ 下。`,
				).toEqual([]);
			}
			const { diagnostics, files } = lint(plugin, missDir);
			expect(
				diagnostics
					.filter((d) => d.category !== "plugin")
					.map((d) => `${d.category}: ${d.message}`),
				"样例文件里有规则以外的诊断（语法错误，或 biome-ignore 放行注释没有起作用）：规则没有真正跑到这些写法，先把样例改成能解析、放行写法和规则对得上的代码。",
			).toEqual([]);
			expect(
				files,
				"biome 没有检查全部样例文件（扩展名不认识，或被 biome.json 的忽略规则跳过）。",
			).toBe(missFiles.length);
			expect(
				placesOf(diagnostics, missDir),
				`biome-plugins/${plugin}.grit 拦了不该拦的写法：收窄规则的匹配条件，或确认这写法本来就该拦、把样例挪到 hit/。`,
			).toEqual([]);
		});
	});
});

// biome.json 的 overrides 里按目录配的导入范围（noRestrictedImports）。overrides 按顺序生效，同一个规则在更具体的
// override 里是整条替换、不合并：components/ui/**、components/feedback/** 把自己的 patterns 写全（别名那两条重复写），
// 漏写一条，那个目录下的别名规则就静默失效。所以这里用真实的 biome.json 跑几行探针导入，逐个目录核对拦了什么、放过了什么。
const IMPORT_CASES: {
	path: string;
	// 探针文件从第 1 行开始，和 `blocked` 里的行号对应；注释说明这一行该被拦还是该放过。
	lines: string[];
	blocked: [line: number, message: string][];
}[] = [
	{
		// 页面、业务组件：别名只有 @/components/ui/**，其余用 #/；浮层原语和 sonner 都不直接用。
		path: "apps/web/src/focus/probe.ts",
		lines: [
			'import { Button } from "@/components/ui/button";',
			'import { STATUS } from "#/components/status";',
			'import { Thing } from "@/monitor/Thing";',
			'import { Bad } from "#/components/ui/button";',
			'import { Dialog } from "@base-ui/react/dialog";',
			'import { toast } from "sonner";',
			"export { Button, STATUS, Thing, Bad, Dialog, toast };",
		],
		blocked: [
			[3, "apps/web 的别名只有一条规则"],
			[4, "components/ui/* 一律用 @/ 引用"],
			[5, "浮层原语只在 components/ui 里用"],
			[6, "通知只经 components/feedback/notify.ts 的 notify 发"],
		],
	},
	{
		// components/ui：别名两条照样生效；浮层原语和 sonner 在这里是入口，放行。
		path: "apps/web/src/components/ui/probe.ts",
		lines: [
			'import { Button } from "@/components/ui/button";',
			'import { STATUS } from "#/components/status";',
			'import { Thing } from "@/lib/utils";',
			'import { Bad } from "#/components/ui/button";',
			'import { Dialog } from "@base-ui/react/dialog";',
			'import { Select } from "@base-ui/react/select";',
			'import { toast } from "sonner";',
			"export { Button, STATUS, Thing, Bad, Dialog, Select, toast };",
		],
		blocked: [
			[3, "apps/web 的别名只有一条规则"],
			[4, "components/ui/* 一律用 @/ 引用"],
		],
	},
	{
		// components/feedback（notify.ts 在这里）：别名两条照样生效，浮层原语照样拦，sonner 放行。
		path: "apps/web/src/components/feedback/probe.ts",
		lines: [
			'import { Dialog } from "@base-ui/react/dialog";',
			'import { Button } from "@/components/ui/button";',
			'import { Bad } from "#/components/ui/button";',
			'import { toast } from "sonner";',
			'import { STATUS } from "#/components/status";',
			"export { Dialog, Button, Bad, toast, STATUS };",
		],
		blocked: [
			[1, "浮层原语只在 components/ui 里用"],
			[3, "components/ui/* 一律用 @/ 引用"],
		],
	},
];

// 现有 fixtures 为单插件极简代码，在开启 recommended 的真实 biome.json 下会触发下面 5 条预期内置规则：
// - no-direct-output/hit 刻意测试不带 `node:` 的导入与 `process!` 非空断言解构；
// - tx-callback-pool/{hit,miss} 刻意省略回调参数/变量使用以聚焦事务写法。
// 真实配置测试只忽略这 5 条，其余任何语法错误、内部错误、无效 biome-ignore 或意外内置 lint 诊断都会直接失败。
const EXPECTED_FIXTURE_BUILTIN_RULES = new Set([
	"lint/style/useNodejsImportProtocol",
	"lint/style/noNonNullAssertion",
	"lint/correctness/noUnusedFunctionParameters",
	"lint/correctness/noUnusedVariables",
	"lint/correctness/noInvalidUseBeforeDeclaration",
]);

describe("真实 biome.json 配置回归（overrides[].plugins 作用域与叠加语义）", () => {
	describe.each(plugins)("%s 在真实 biome.json 下", (plugin) => {
		const hitDir = join(fixturesDir, plugin, "hit");
		const missDir = join(fixturesDir, plugin, "miss");
		const hitFiles = filesUnder(hitDir);
		const missFiles = filesUnder(missDir);

		function prepareRealWorkDir(kind: "hit" | "miss", srcDir: string, files: string[]): string {
			const workDir = join(scratch, `real-${plugin}-${kind}`);
			rmSync(workDir, { recursive: true, force: true });
			mkdirSync(workDir, { recursive: true });
			symlinkSync(pluginsDir, join(workDir, "biome-plugins"));
			for (const file of files) {
				const dst = join(workDir, file);
				mkdirSync(dirname(dst), { recursive: true });
				copyFileSync(join(srcDir, file), dst);
			}
			return workDir;
		}

		it("所有 hit 样例均命中，位置与 @hit 完全一致", () => {
			const workDir = prepareRealWorkDir("hit", hitDir, hitFiles);
			const expected = hitFiles
				.flatMap((file) => expectedHitLines(join(hitDir, file)).map((line) => `${file}:${line}`))
				.sort();
			const { diagnostics, files } = lintWithRealConfig(workDir, hitFiles);
			expect(
				diagnostics
					.filter((d) => d.category !== "plugin" && !EXPECTED_FIXTURE_BUILTIN_RULES.has(d.category))
					.map((d) => `${d.category}: ${d.message}`),
				"真实 biome.json 检查 hit 样例时出现非预期诊断（语法错误、无效 biome-ignore 或意外内置规则异常）。",
			).toEqual([]);
			expect(
				files,
				"真实 biome.json 没有检查全部 hit 样例文件（可能被 files.includes 或路径配置误排除）。",
			).toBe(hitFiles.length);
			const pluginDiags = diagnostics.filter((d) => d.category === "plugin");
			const got = pluginDiags
				.map((d) => `${relPathIn(workDir, d.location?.path)}:${d.location?.start.line}`)
				.sort();
			expect(
				got,
				`在真实 biome.json（overrides[].plugins）下，${plugin}.grit 报出的位置与 hit 样例 @hit 不一致：请检查该插件在 biome.json 中的 overrides[].includes 是否覆盖了全部真实路径或被其他规则影响。`,
			).toEqual(expected);

			const grit = readFileSync(join(pluginsDir, `${plugin}.grit`), "utf8");
			const declared = [
				...new Set([...grit.matchAll(/\$form = "([\w-]+)"/g)].map((m) => m[1])),
			].sort();
			if (declared.length > 0) {
				const reported = [
					...new Set(
						pluginDiags.map(
							(d) => /^\[([\w-]+)\]/.exec(d.message)?.[1] ?? `（没有名字）${d.message}`,
						),
					),
				].sort();
				expect(reported).toEqual(declared);
			}
		});

		it("所有 miss 样例均不误报插件诊断", () => {
			const workDir = prepareRealWorkDir("miss", missDir, missFiles);
			const { diagnostics, files } = lintWithRealConfig(workDir, missFiles);
			expect(
				diagnostics
					.filter((d) => d.category !== "plugin" && !EXPECTED_FIXTURE_BUILTIN_RULES.has(d.category))
					.map((d) => `${d.category}: ${d.message}`),
				"真实 biome.json 检查 miss 样例时出现非预期诊断（语法错误、无效 biome-ignore 或意外内置规则异常）。",
			).toEqual([]);
			expect(
				files,
				"真实 biome.json 没有检查全部 miss 样例文件（可能被 files.includes 误排除）。",
			).toBe(missFiles.length);
			const pluginDiags = diagnostics
				.filter((d) => d.category === "plugin")
				.map(
					(d) => `${relPathIn(workDir, d.location?.path)}:${d.location?.start.line}: ${d.message}`,
				)
				.sort();
			expect(pluginDiags, `在真实 biome.json 下，${plugin} 的 miss 样例出现意外插件诊断。`).toEqual(
				[],
			);
		});
	});

	it("无正向 $filename 约束的 4 条插件在 apps/web 之外目录仍然命中（防静默收窄）", () => {
		const crossDir = join(scratch, "real-cross-dir");
		rmSync(crossDir, { recursive: true, force: true });
		mkdirSync(crossDir, { recursive: true });
		symlinkSync(pluginsDir, join(crossDir, "biome-plugins"));

		const probes: Record<string, string> = {
			// packages/ 下：e2e-fixed-wait、run-view-cache、single-entry 均须命中
			"packages/probe/foo.ts": [
				"export async function probe(page: { waitForTimeout(ms: number): Promise<void> }) {",
				"\tawait page.waitForTimeout(100);",
				'\tconst a = apiQuery(runsApi.get, { id: "1" });',
				'\tconst b = queryKey(runsApi.get, { id: "1" });',
				'\tconst c = apiQuery(runFocusApi.focus, { id: "1" });',
				'\tconst d = apiQuery(actionsApi.summary, { id: "1" });',
				"\treturn [a, b, c, d];",
				"}",
			].join("\n"),
			// apps/server/src/ 下：同样须命中这 3 条全仓规则（不因 server/src overrides 被覆盖）
			"apps/server/src/probe.ts": [
				"export async function probe(page: { waitForTimeout(ms: number): Promise<void> }) {",
				"\tawait page.waitForTimeout(100);",
				'\tconst a = apiQuery(runsApi.get, { id: "1" });',
				'\tconst b = apiQuery(runFocusApi.focus, { id: "1" });',
				"\treturn [a, b];",
				"}",
			].join("\n"),
			// packages/ 下的 .tsx：no-raw-table 须命中 <table> 与 <table />
			"packages/probe/foo.tsx": [
				"export const TableA = () => <table><tbody><tr /></tbody></table>;",
				"export const TableB = () => <table />;",
			].join("\n"),
			// packages/ 下的 .jsx / .js / .mjs / .cjs（Biome 默认 jsxEverywhere: true）：no-raw-table 同样须命中
			"packages/probe/bar.jsx": ["export const TableJsx = () => <table />;"].join("\n"),
			"packages/probe/foo.js": ["export const TableJs = () => <table />;"].join("\n"),
			"packages/probe/foo.mjs": ["export const TableMjs = () => <table />;"].join("\n"),
			"packages/probe/foo.cjs": ["module.exports = () => <table />;"].join("\n"),
			// apps/web/src/components/ui/ 下仍保持排除，不误报 no-raw-table（含 .tsx 与 .js）
			"apps/web/src/components/ui/table-probe.tsx": [
				"export const UiTable = () => <table />;",
			].join("\n"),
			"apps/web/src/components/ui/probe.js": ["export const UiTableJs = () => <table />;"].join(
				"\n",
			),
		};

		const probeFiles = Object.keys(probes).sort();
		for (const [rel, content] of Object.entries(probes)) {
			const full = join(crossDir, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, `${content}\n`);
		}

		const { diagnostics, files } = lintWithRealConfig(crossDir, probeFiles);
		expect(files).toBe(probeFiles.length);
		expect(
			diagnostics
				.filter((d) => d.category !== "plugin")
				.map(
					(d) =>
						`${relPathIn(crossDir, d.location?.path)}:${d.location?.start.line} ${d.category}: ${d.message}`,
				),
			"跨目录探针出现非插件诊断（语法或内置规则异常）。",
		).toEqual([]);

		const expectPluginHits = (file: string, expected: [line: number, keyword: string][]) => {
			const actual = diagnostics
				.filter((d) => d.category === "plugin" && relPathIn(crossDir, d.location?.path) === file)
				.sort((a, b) => (a.location?.start.line ?? 0) - (b.location?.start.line ?? 0));
			expect(
				actual.map((d) => d.location?.start.line),
				`${file} 的跨目录插件命中行号不符合预期：若此处漏报，说明无正向 $filename 约束的插件在 biome.json 中被意外收窄了作用域。`,
			).toEqual(expected.map(([line]) => line));
			for (const [line, keyword] of expected) {
				const msg = actual.find((d) => d.location?.start.line === line)?.message ?? "";
				expect(msg, `${file}:${line} 命中的插件诊断应包含「${keyword}」`).toContain(keyword);
			}
		};

		expectPluginHits("packages/probe/foo.ts", [
			[2, "端到端测试不先 sleep 固定时长再断言"],
			[3, "运行视图的缓存只能经 monitor/live-run.ts 读写"],
			[4, "运行视图的缓存只能经 monitor/live-run.ts 读写"],
			[5, "关注项读数只用 focus/use-run-focus.ts 的 useRunFocus"],
			[6, "动作摘要只用 actions/use-task-actions.ts 的 useActionSummary"],
		]);
		expectPluginHits("apps/server/src/probe.ts", [
			[2, "端到端测试不先 sleep 固定时长再断言"],
			[3, "运行视图的缓存只能经 monitor/live-run.ts 读写"],
			[4, "关注项读数只用 focus/use-run-focus.ts 的 useRunFocus"],
		]);
		expectPluginHits("packages/probe/foo.tsx", [
			[1, "控制台里不手写 <table>"],
			[2, "控制台里不手写 <table>"],
		]);
		expectPluginHits("packages/probe/bar.jsx", [[1, "控制台里不手写 <table>"]]);
		expectPluginHits("packages/probe/foo.js", [[1, "控制台里不手写 <table>"]]);
		expectPluginHits("packages/probe/foo.mjs", [[1, "控制台里不手写 <table>"]]);
		expectPluginHits("packages/probe/foo.cjs", [[1, "控制台里不手写 <table>"]]);
		expectPluginHits("apps/web/src/components/ui/table-probe.tsx", []);
		expectPluginHits("apps/web/src/components/ui/probe.js", []);
	});

	it("重叠目录下 plugins 累加生效，且不顶掉 noRestrictedImports 与 noTemplateCurlyInString", () => {
		const overlapDir = join(scratch, "real-overlap");
		rmSync(overlapDir, { recursive: true, force: true });
		mkdirSync(overlapDir, { recursive: true });
		symlinkSync(pluginsDir, join(overlapDir, "biome-plugins"));

		const probes: Record<string, string> = {
			// 重叠：apps/web/src/** + apps/web/src/components/ui/**（排除 no-raw-table，保留 run-view-cache 与 single-entry，保留别名限制，放行浮层原语与 sonner）
			"apps/web/src/components/ui/probe.tsx": [
				'import { Thing } from "@/lib/utils";',
				'import { Dialog } from "@base-ui/react/dialog";',
				'import { toast } from "sonner";',
				"const q1 = apiQuery(runsApi.get, { id: '1' });",
				"const q2 = apiQuery(runFocusApi.focus, { id: '1' });",
				"export const View = () => <table>{String(Thing)}{String(Dialog)}{String(toast)}{String(q1)}{String(q2)}</table>;",
			].join("\n"),
			// 重叠：apps/web/src/** + apps/web/src/components/feedback/** + no-raw-table（三插件全命中，别名与浮层原语照拦，sonner 放行）
			"apps/web/src/components/feedback/probe.tsx": [
				'import { Dialog } from "@base-ui/react/dialog";',
				'import { toast } from "sonner";',
				"const q1 = apiQuery(runsApi.get, { id: '1' });",
				"const q2 = apiQuery(actionsApi.summary, { id: '1' });",
				"export const View = () => <table>{String(Dialog)}{String(toast)}{String(q1)}{String(q2)}</table>;",
			].join("\n"),
			// 重叠：**/*.test.ts（关 noTemplateCurlyInString）+ apps/web/src/**（noRestrictedImports + 插件）
			"apps/web/src/focus/probe.test.ts": [
				'import { Thing } from "@/monitor/Thing";',
				'import { toast } from "sonner";',
				'const ref = "${{ params.x }}";',
				"const q = apiQuery(runsApi.get, { id: '1' });",
				"export { Thing, toast, ref, q };",
			].join("\n"),
			// 重叠：apps/server/src/**（3 插件）+ apps/server/src/http/**（1 插件）+ [src, test]（db-construction）= 5 插件全部叠加
			"apps/server/src/http/probe.ts": [
				"const now = Date.now();",
				'console.log("x");',
				"const pool = new Pool();",
				"const t = orchestrationVersions;",
				"db.transaction(async () => deps.db);",
				"export { now, pool, t };",
			].join("\n"),
			// 重叠：**/test/**（关 noTemplateCurlyInString）+ [src, test]（db-construction）+ apps/server/test/**（test-temp-dir），且不泄漏 src 插件
			"apps/server/test/probe.test.ts": [
				'const ref = "${{ steps.a.outputs.b }}";',
				"const now = Date.now();",
				'console.log("ok in test");',
				"const pool = new Pool();",
				'const dir = mkdtempSync("p-");',
				"export { ref, now, pool, dir };",
			].join("\n"),
			// 重叠：apps/web/e2e/**（关 noTemplateCurlyInString）+ apps/web/e2e/**（2 插件）
			"apps/web/e2e/probe.spec.ts": [
				'const ref = "${{ steps.a.outputs.b }}";',
				"await page.waitForTimeout(100);",
				'await page.keyboard.press("Control+a");',
				"export { ref };",
			].join("\n"),
		};

		const probeFiles = Object.keys(probes).sort();
		for (const [rel, content] of Object.entries(probes)) {
			const full = join(overlapDir, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, `${content}\n`);
		}

		const { diagnostics, files } = lintWithRealConfig(overlapDir, probeFiles);
		expect(files).toBe(probeFiles.length);
		expect(
			diagnostics
				.filter(
					(d) =>
						d.category !== "plugin" &&
						!d.category.endsWith("noRestrictedImports") &&
						!d.category.endsWith("noTemplateCurlyInString"),
				)
				.map(
					(d) =>
						`${relPathIn(overlapDir, d.location?.path)}:${d.location?.start.line} ${d.category}: ${d.message}`,
				),
			"重叠目录探针出现非预期诊断（语法或意外内置规则异常）。",
		).toEqual([]);

		const diagsAt = (file: string) =>
			diagnostics.filter((d) => relPathIn(overlapDir, d.location?.path) === file);
		const expectPluginHits = (file: string, expected: [line: number, keyword: string][]) => {
			const actual = diagsAt(file)
				.filter((d) => d.category === "plugin")
				.sort((a, b) => (a.location?.start.line ?? 0) - (b.location?.start.line ?? 0));
			expect(
				actual.map((d) => d.location?.start.line),
				`${file} 的插件命中行号不符合预期`,
			).toEqual(expected.map(([line]) => line));
			for (const [line, keyword] of expected) {
				const msg = actual.find((d) => d.location?.start.line === line)?.message ?? "";
				expect(msg, `${file}:${line} 命中的插件诊断应包含「${keyword}」`).toContain(keyword);
			}
		};

		// 1. components/ui/probe.tsx
		expect(
			diagsAt("apps/web/src/components/ui/probe.tsx")
				.filter((d) => d.category.endsWith("noRestrictedImports"))
				.map((d) => d.location?.start.line),
		).toEqual([1]);
		expectPluginHits("apps/web/src/components/ui/probe.tsx", [
			[4, "运行视图的缓存只能经 monitor/live-run.ts 读写"],
			[5, "关注项读数只用 focus/use-run-focus.ts 的 useRunFocus"],
		]);

		// 2. components/feedback/probe.tsx
		expect(
			diagsAt("apps/web/src/components/feedback/probe.tsx")
				.filter((d) => d.category.endsWith("noRestrictedImports"))
				.map((d) => d.location?.start.line),
		).toEqual([1]);
		expectPluginHits("apps/web/src/components/feedback/probe.tsx", [
			[3, "运行视图的缓存只能经 monitor/live-run.ts 读写"],
			[4, "动作摘要只用 actions/use-task-actions.ts 的 useActionSummary"],
			[5, "控制台里不手写 <table>"],
		]);

		// 3. apps/web/src/focus/probe.test.ts
		const webTestDiags = diagsAt("apps/web/src/focus/probe.test.ts");
		expect(webTestDiags.filter((d) => d.category.endsWith("noTemplateCurlyInString"))).toEqual([]);
		expect(
			webTestDiags
				.filter((d) => d.category.endsWith("noRestrictedImports"))
				.map((d) => d.location?.start.line)
				.sort((a, b) => (a ?? 0) - (b ?? 0)),
		).toEqual([1, 2]);
		expectPluginHits("apps/web/src/focus/probe.test.ts", [
			[4, "运行视图的缓存只能经 monitor/live-run.ts 读写"],
		]);

		// 4. apps/server/src/http/probe.ts（3 条不同 override 的 5 个插件全部叠加命中）
		expectPluginHits("apps/server/src/http/probe.ts", [
			[1, "[date-now]"],
			[2, "[console]"],
			[3, "[new-pool]"],
			[4, "HTTP 路由不直接读 orchestration_versions"],
			[5, "事务回调里只用事务对象"],
		]);

		// 5. apps/server/test/probe.test.ts（2 个测试适用插件命中，不报模板字符串，且不触发 server/src 插件）
		const serverTestDiags = diagsAt("apps/server/test/probe.test.ts");
		expect(serverTestDiags.filter((d) => d.category.endsWith("noTemplateCurlyInString"))).toEqual(
			[],
		);
		expectPluginHits("apps/server/test/probe.test.ts", [
			[4, "[new-pool]"],
			[5, "控制面的测试不直接调 mkdtemp"],
		]);

		// 6. apps/web/e2e/probe.spec.ts（2 个 e2e 插件命中，不报模板字符串）
		const e2eDiags = diagsAt("apps/web/e2e/probe.spec.ts");
		expect(e2eDiags.filter((d) => d.category.endsWith("noTemplateCurlyInString"))).toEqual([]);
		expectPluginHits("apps/web/e2e/probe.spec.ts", [
			[2, "端到端测试不先 sleep 固定时长再断言"],
			[3, "文本编辑快捷键写成 ControlOrMeta"],
		]);
	});
});

describe("导入范围（biome.json 的 noRestrictedImports）", () => {
	const webDir = join(scratch, "web-imports");
	mkdirSync(webDir, { recursive: true });
	// biome 报的路径是 realpath：macOS 的 /var 是 /private/var 的符号链接，两边要对齐。
	const webDirReal = realpathSync(webDir);
	// overrides 里通过相对路径引用 ./biome-plugins/*.grit，把插件目录软链进来让真实 overrides 原样生效。
	symlinkSync(pluginsDir, join(webDir, "biome-plugins"));
	writeFileSync(
		join(webDir, "biome.json"),
		JSON.stringify({
			vcs: { enabled: false },
			files: { includes: ["**"] },
			linter: { rules: { recommended: false } },
			// 照抄仓库的 overrides：这里要测的就是这几条本身的写法。
			overrides: realBiomeConfig.overrides,
		}),
	);
	for (const { path, lines } of IMPORT_CASES) {
		mkdirSync(join(webDir, path, ".."), { recursive: true });
		writeFileSync(join(webDir, path), `${lines.join("\n")}\n`);
	}

	/** 只报 noRestrictedImports：`path:行` 和它给出的改法。 */
	function lintImports(): { place: string; message: string }[] {
		const { diagnostics } = retryOnWorkspaceRace(() => {
			const result = spawnSync(biomeBin, ["lint", "--reporter=json", "apps"], {
				cwd: webDir,
				encoding: "utf8",
			});
			let report: { diagnostics: Diagnostic[] };
			try {
				report = JSON.parse(result.stdout);
			} catch {
				throw new Error(
					`biome lint 没有给出 JSON 报告（退出码 ${result.status}）：\n${result.stderr}`,
				);
			}
			return report;
		});
		return diagnostics
			.filter((d) => d.category.endsWith("noRestrictedImports"))
			.map((d) => ({
				place: `${relative(webDirReal, resolve(webDirReal, d.location?.path ?? "?"))}:${d.location?.start.line}`,
				message: d.message,
			}))
			.sort((a, b) => a.place.localeCompare(b.place));
	}

	it("该拦的导入都报出来，报的位置和改法对得上", () => {
		const got = lintImports();
		const expected = IMPORT_CASES.flatMap(({ path, blocked }) =>
			blocked.map(([line, message]) => ({ place: `${path}:${line}`, message })),
		);
		expect(
			got.map(({ place }) => place),
			"biome.json 的 noRestrictedImports 漏拦了下面的导入（或者拦的位置变了）：overrides 按顺序生效，components/ui/** 和 components/feedback/** 里把别名那两条 patterns 重复写全，漏一条那个目录就静默失效。",
		).toEqual(expected.map(({ place }) => place).sort());
		for (const { place, message } of expected) {
			const diagnostic = got.find((d) => d.place === place)?.message ?? "";
			expect(
				diagnostic,
				`${place} 的报错没写清楚换成什么：每条 message 要说清怎么改，并指出 docs/DESIGN-SYSTEM.md 的小节。`,
			).toContain(message);
			expect(diagnostic).toContain("docs/DESIGN-SYSTEM.md §");
		}
	});
});
