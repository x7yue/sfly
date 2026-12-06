// 单元：pi 子进程的环境（src/launch.ts 的 prepareLaunch）。模型文件引用的变量名叫 `toString`、`constructor`、`__proto__` 时（#917）：
// 助手服务的环境里没有就不给（不把原型上的函数变成字符串交给 pi），有就照常给，`__proto__` 也是子进程环境里自己的键。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareLaunch } from "../src/launch.js";

describe("prepareLaunch：模型文件引用的变量叫 toString、constructor、__proto__（#917）", () => {
	let dir: string;
	let modelsFile: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "sfly-launch-"));
		modelsFile = join(dir, "models.json");
		writeFileSync(
			modelsFile,
			JSON.stringify({
				providers: {
					p: {
						apiKey: "$toString",
						headers: { "X-A": "$constructor", "X-B": "$__proto__", "X-C": "$KEY" },
						models: [{ id: "m" }],
					},
				},
			}),
		);
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const launch = (hostEnv: NodeJS.ProcessEnv) =>
		prepareLaunch({
			sessionId: "s",
			paths: {
				sessionDir: join(dir, "session"),
				cwd: dir,
				skillsDir: join(dir, "skills"),
				extension: join(dir, "extension.js"),
				turnConfig: join(dir, "turn.json"),
				contextFile: join(dir, "context.md"),
			},
			dataDir: join(dir, "data"),
			modelsFile,
			model: undefined,
			piArgv: ["pi"],
			hostEnv,
			tmpRoot: join(dir, "tmp"),
		}).env;

	it("环境里没有这几个名字：子进程的环境里也没有（只有设了的 KEY）", () => {
		const env = launch({ PATH: "/bin", KEY: "k" });
		for (const name of ["toString", "constructor", "__proto__"]) {
			expect(Object.hasOwn(env, name), name).toBe(false);
		}
		expect(env.KEY).toBe("k");
	});

	it("环境里有：三个都是子进程环境里自己的键，值照原样", () => {
		const hostEnv = JSON.parse(
			'{"PATH": "/bin", "toString": "t", "constructor": "c", "__proto__": "p"}',
		) as NodeJS.ProcessEnv;
		const env = launch(hostEnv);
		expect(Object.getPrototypeOf(env)).toBe(Object.prototype);
		expect(
			["toString", "constructor", "__proto__"].map((name) => [
				Object.hasOwn(env, name),
				Object.getOwnPropertyDescriptor(env, name)?.value,
			]),
		).toEqual([
			[true, "t"],
			[true, "c"],
			[true, "p"],
		]);
	});
});

describe("prepareLaunch：启动参数（扩展、内置工具）", () => {
	let dir: string;
	let modelsFile: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "sfly-launch-argv-"));
		modelsFile = join(dir, "models.json");
		writeFileSync(
			modelsFile,
			JSON.stringify({ providers: { p: { apiKey: "$KEY", models: [{ id: "m" }] } } }),
		);
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("参数里有 --no-extensions、--no-builtin-tools，没有 --tools", () => {
		const { argv } = prepareLaunch({
			sessionId: "s",
			paths: {
				sessionDir: join(dir, "session"),
				cwd: dir,
				skillsDir: join(dir, "skills"),
				extension: join(dir, "extension.js"),
				turnConfig: join(dir, "turn.json"),
				contextFile: join(dir, "context.md"),
			},
			dataDir: join(dir, "data"),
			modelsFile,
			model: undefined,
			piArgv: ["pi"],
			hostEnv: { PATH: "/bin", KEY: "k" },
			tmpRoot: join(dir, "tmp"),
		});
		expect(argv).toContain("--no-extensions");
		expect(argv[argv.indexOf("-e") + 1]).toBe(join(dir, "extension.js"));
		expect(argv).toContain("--no-builtin-tools");
		expect(argv).not.toContain("--tools");
	});
});
