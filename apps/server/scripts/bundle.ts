// 把控制面打包成用 node 直接运行的单文件（ADR 0010），连同运行时需要的文件组装到 out/server/：
//
//   main.mjs, main.mjs.map   控制面（含全部 npm 依赖；用 `node --enable-source-maps main.mjs` 运行）
//   main.mjs.LEGAL.txt       打进去的依赖的许可证声明
//   drizzle/                 数据库迁移
//   web/                     前端构建产物（apps/web/dist）
//   sdk/                     与本版本一致的 SDK 运行时 wheel（apps/server/dist/sdk）
//   client/                  与本版本一致的 API 客户端安装包（apps/server/dist/client，ADR 0022）
//   docs/                    用户文档（docs/guide，ADR 0013）
//   agent/<架构>/sfly-agent   同版本的 x86_64 / aarch64 Agent（ADR 0011），取自 out/agent/ 里的发布包
//   install.sh               一键安装脚本的模板（src/agent-binaries/install.sh）
//
// 需要先构建前端、SDK wheel 和 API 客户端安装包；根目录的 `pnpm bundle:server` 会依次完成这几步和打包。
// Agent 发布包由 `pnpm pack:agents`（scripts/release/pack-agent.sh）生成；发布流程从草稿 Release 下载。
// 产物与 CPU 架构无关（依赖都是纯 JS），镜像直接复制这个目录（apps/server/Dockerfile）。
//
// 性能测试（pnpm perf）用 `--without-agents --out-dir <目录>` 打一个不带 Agent 下载的包到别的目录：
// 它直接运行 release 构建的 Agent，不需要交叉编译两个架构的发布包，也不覆盖 out/server/。
// `--agent-arches x86_64` 只带列出的架构（CI 里只在本机架构上起镜像的那几片，#961）：控制面只提供带着的架构，
// install.sh 里没带的架构的 sha256 是空串。默认两个都带；发布用默认。
import { execFileSync } from "node:child_process";
import { cp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";
import packageJson from "../package.json" with { type: "json" };

const serverDir = resolve(import.meta.dirname, "..");
const repoRoot = resolve(serverDir, "../..");
const { values: args } = parseArgs({
	options: {
		"without-agents": { type: "boolean" },
		"agent-arches": { type: "string" },
		"out-dir": { type: "string" },
	},
});
const outDir = resolve(repoRoot, args["out-dir"] ?? join("out", "server"));
const webDist = join(repoRoot, "apps", "web", "dist");
const sdkDist = join(serverDir, "dist", "sdk");
const clientDist = join(serverDir, "dist", "client");
const agentDist = join(repoRoot, "out", "agent");
const { version } = packageJson;
/** 运行时的 Node 主版本：仓库根目录的 .node-version（镜像的基础镜像也由它决定）。 */
const nodeMajor = (await readFile(join(repoRoot, ".node-version"), "utf8")).trim();

const fail = (message: string): never => {
	console.error(`bundle: ${message}`);
	process.exit(1);
};

const ARCHES = ["x86_64", "aarch64"] as const;
const agentArches = args["without-agents"]
	? []
	: (args["agent-arches"]?.split(",") ?? ARCHES).map((arch) => {
			const known = ARCHES.find((a) => a === arch);
			return known ?? fail(`--agent-arches 只能是 ${ARCHES.join("、")}，不认识 ${arch}`);
		});

const webFiles = await readdir(webDist).catch(() => [] as string[]);
if (!webFiles.includes("index.html")) {
	fail(`${webDist}/index.html 不存在，先运行 pnpm --filter @sfly/web build`);
}
const wheel = `sfly-${version}-py3-none-any.whl`;
const sdkFiles = await readdir(sdkDist).catch(() => [] as string[]);
if (!sdkFiles.includes(wheel)) {
	fail(
		`${sdkDist}/${wheel} 不存在（版本须与控制面 ${version} 一致），先运行 pnpm --filter @sfly/server build`,
	);
}

const clientTarball = `sfly-client-${version}.tgz`;
const clientFiles = await readdir(clientDist).catch(() => [] as string[]);
if (!clientFiles.includes(clientTarball)) {
	fail(
		`${clientDist}/${clientTarball} 不存在（版本须与控制面 ${version} 一致），先运行 pnpm --filter @sfly/server build`,
	);
}

const agentFiles = await readdir(agentDist).catch(() => [] as string[]);
const agentPackages = agentArches.map((arch) => {
	const name = `sfly-agent-${version}-${arch}-unknown-linux-musl.tar.gz`;
	if (!agentFiles.includes(name)) {
		fail(`${agentDist}/${name} 不存在（版本须与控制面 ${version} 一致），先运行 pnpm pack:agents`);
	}
	return { arch, file: join(agentDist, name) };
});

await rm(outDir, { recursive: true, force: true });
await mkdir(join(outDir, "sdk"), { recursive: true });
await mkdir(join(outDir, "client"), { recursive: true });

await build({
	entryPoints: [join(serverDir, "src", "main.ts")],
	outfile: join(outDir, "main.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: `node${nodeMajor}`,
	// pg 的可选原生绑定，我们不用。
	external: ["pg-native"],
	// 依赖里有 CommonJS 模块会调用 require；ESM 输出里没有 require，需要补上。
	banner: {
		js: 'import { createRequire as __sflyCreateRequire } from "node:module";\nconst require = __sflyCreateRequire(import.meta.url);',
	},
	define: { SFLY_BUNDLED: "true" },
	sourcemap: "linked",
	sourcesContent: false,
	legalComments: "external",
	logLevel: "warning",
});
await cp(join(serverDir, "drizzle"), join(outDir, "drizzle"), { recursive: true });
await cp(webDist, join(outDir, "web"), { recursive: true });
await cp(join(repoRoot, "docs", "guide"), join(outDir, "docs"), { recursive: true });
await cp(join(sdkDist, wheel), join(outDir, "sdk", wheel));
await cp(join(clientDist, clientTarball), join(outDir, "client", clientTarball));
await cp(join(serverDir, "src", "agent-binaries", "install.sh"), join(outDir, "install.sh"));
for (const { arch, file } of agentPackages) {
	const dir = join(outDir, "agent", arch);
	await mkdir(dir, { recursive: true });
	execFileSync("tar", ["-xzf", file, "-C", dir, "sfly-agent"]);
}

console.log(`bundle: sfly control plane ${version} -> ${relative(repoRoot, outDir)}`);
