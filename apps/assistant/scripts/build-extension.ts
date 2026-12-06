// 把远程工具扩展（src/extension/extension.ts）打包成一个 dist/extension.mjs：依赖都打进去，只有 pi 自己
// （`@earendil-works/pi-coding-agent`）留给加载它的 pi 提供。助手服务拉起 pi 时用 `-e` 加载它。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";

const appDir = resolve(import.meta.dirname, "..");
/** 运行时的 Node 主版本：仓库根目录的 .node-version（镜像的基础镜像也由它决定）。 */
const nodeMajor = readFileSync(resolve(appDir, "..", "..", ".node-version"), "utf8").trim();

export async function buildExtension(
	outfile = resolve(appDir, "dist", "extension.mjs"),
	entry = resolve(appDir, "src", "extension", "extension.ts"),
): Promise<string> {
	await build({
		entryPoints: [entry],
		bundle: true,
		platform: "node",
		format: "esm",
		target: `node${nodeMajor}`,
		external: ["@earendil-works/pi-coding-agent"],
		outfile,
		logLevel: "warning",
	});
	return outfile;
}

if (import.meta.main) {
	console.log(await buildExtension());
}
