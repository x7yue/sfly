// 安装脚本测试共用的环境：控制面、假的 Agent 二进制、PATH 上的桩，运行安装脚本的方法。
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { makeTempDir } from "./temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./test-control-plane.js";

/** 冒充 Agent 二进制的脚本：只回答 --version。 */
export const fakeAgent = (arch: string) => `#!/bin/sh\necho "sfly-agent 1.2.3 ${arch}"\n`;

export interface Run {
	code: number;
	stdout: string;
	stderr: string;
}

export interface InstallHarness {
	readonly cp: TestControlPlane;
	readonly binDir: string;
	readonly dir: string;
	readonly home: string;
	readonly stubs: string;
	stub(name: string, body: string): Promise<void>;
	/** `curl -fsSL <控制面>/install.sh | sh -s -- <参数>`。 */
	install(args: string[], env?: Record<string, string>): Promise<Run>;
	systemctlCalls(): Promise<string[]>;
}

/** 在当前的 describe 里注册控制面和每个用例的临时目录、桩；返回的对象在钩子运行之后才有值。 */
export function useInstallHarness(): InstallHarness {
	const state = {} as { -readonly [K in keyof InstallHarness]: InstallHarness[K] };

	beforeAll(async () => {
		state.binDir = await makeTempDir("sfly-install-bin-");
		await writeFile(join(state.binDir, "x86"), fakeAgent("x86_64"));
		await writeFile(join(state.binDir, "arm"), fakeAgent("aarch64"));
		state.cp = await startTestControlPlane({
			version: "1.2.3",
			agentBinaries: {
				x86_64: join(state.binDir, "x86"),
				aarch64: join(state.binDir, "arm"),
			},
		});
	});
	afterAll(async () => {
		await state.cp?.close();
		await rm(state.binDir, { recursive: true, force: true });
	});

	state.stub = async (name, body) => {
		const file = join(state.stubs, name);
		await writeFile(file, `#!/bin/sh\n${body}\n`);
		await chmod(file, 0o755);
	};

	beforeEach(async () => {
		state.dir = await makeTempDir("sfly-install-");
		state.home = join(state.dir, "home");
		state.stubs = join(state.dir, "stubs");
		await mkdir(state.home, { recursive: true });
		await mkdir(state.stubs);
		// systemctl 的桩：记录参数。
		// 同时记下它看到的环境（凭据不该在里面）。
		await state.stub(
			"systemctl",
			`echo "$*" >> '${join(state.dir, "systemctl.log")}'; env >> '${join(state.dir, "systemctl-env.log")}'`,
		);
		// 默认是 x86_64 Linux 上的普通用户，与跑测试的机器无关（比如在 aarch64 上或以 root 跑测试）；
		// 要别的架构或 root 的用例自己覆盖。
		await state.stub(
			"uname",
			"case $1 in -m) echo x86_64 ;; -n) echo lab.example.com ;; *) echo Linux ;; esac",
		);
		await state.stub("id", "case $1 in -u) echo 1000 ;; -un) echo alice ;; esac");
	});
	afterEach(async () => {
		await rm(state.dir, { recursive: true, force: true });
	});

	state.install = async (args, env = {}) => {
		// 新的会话、没有控制终端（detached）：在开发者自己的终端里跑测试时，install.sh 也看不到 /dev/tty
		// （--dev 没有登录时有终端就让人登录，没有就失败：这里要的是没有终端）。
		const child = spawn(
			"sh",
			["-c", 'curl -fsSL "$0/install.sh" | sh -s -- "$@"', state.cp.httpUrl, ...args],
			{
				env: { PATH: `${state.stubs}:${process.env.PATH}`, HOME: state.home, ...env },
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		const code = await new Promise<number>((resolve) =>
			child.once("close", (c) => resolve(c ?? -1)),
		);
		return { code, stdout, stderr };
	};

	state.systemctlCalls = async () =>
		(await readFile(join(state.dir, "systemctl.log"), "utf8").catch(() => "")).trim().split("\n");

	return state;
}
