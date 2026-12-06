// 安装脚本流程测试共用的夹具：uv、sfly 桩，agent.env 的读写，运行安装脚本文件的方法。
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InstallHarness, Run } from "./install-script-harness.js";

/** 注册开发 Agent 时桩返回的名字和凭据。 */
export const REGISTERED_NAME = "dev-alice-lab";
export const REGISTERED_TOKEN = "sfly_agt_REGISTERED0123456789abcdef";

export const sflyHomeOf = (h: InstallHarness) => join(h.dir, "sfly");
const agentEnvFileOf = (h: InstallHarness) => join(sflyHomeOf(h), "agent.env");

/**
 * 开发安装用的桩：uv 记录参数；sfly 记录参数和它看到的凭据环境变量（`sfly.log`、`sfly-env.log`、`uv.log` 在测试的临时目录里），
 * `agent register-dev` 在没有个人令牌也没有登录时以退出码 5 结束，否则打印注册得到的名字和凭据。
 */
export async function installDevStubs(h: InstallHarness): Promise<void> {
	await h.stub(
		"uv",
		`echo "$*" >> '${join(h.dir, "uv.log")}'; [ "$1 $2" = 'tool dir' ] && echo '${join(h.home, ".local/bin")}'; exit 0`,
	);
	await mkdir(join(h.home, ".local/bin"), { recursive: true });
	const sfly = join(h.home, ".local/bin/sfly");
	await writeFile(
		sfly,
		`#!/bin/sh
echo "$*" >> '${join(h.dir, "sfly.log")}'
echo "api_token=\${SFLY_API_TOKEN:-} agent_token=\${SFLY_TOKEN:-}" >> '${join(h.dir, "sfly-env.log")}'
case "$1 $2" in
"agent register-dev")
	if [ -z "\${SFLY_API_TOKEN:-}" ] && [ ! -f "$SFLY_HOME/credentials.json" ]; then echo "错误：没有登录凭据" >&2; exit 5; fi
	echo "SFLY_AGENT_NAME=${REGISTERED_NAME}"; echo "SFLY_TOKEN=${REGISTERED_TOKEN}" ;;
esac
`,
	);
	await chmod(sfly, 0o755);
}

/** 事先写好 agent.env，返回写进去的内容。 */
export async function plantAgentEnv(h: InstallHarness, lines: string[]): Promise<string> {
	await mkdir(sflyHomeOf(h), { recursive: true });
	const text = `${lines.join("\n")}\n`;
	await writeFile(agentEnvFileOf(h), text);
	return text;
}

export const readAgentEnv = (h: InstallHarness) =>
	readFile(agentEnvFileOf(h), "utf8").catch(() => "");

/** 临时目录里桩的记录文件（没有时为空串）。 */
export const readLog = (h: InstallHarness, name: string) =>
	readFile(join(h.dir, name), "utf8").catch(() => "");

/** 控制面返回的 install.sh；`address` 给出时，把脚本里的控制面地址换成它。 */
export async function renderedInstallScript(h: InstallHarness, address?: string): Promise<string> {
	const script = await (await h.cp.fetch("/install.sh")).text();
	if (address === undefined) return script;
	const line = `SFLY_URL='${h.cp.httpUrl}'`;
	if (!script.includes(line)) throw new Error("脚本里没有控制面地址那一行");
	return script.replace(line, `SFLY_URL='${address}'`);
}

/** 下载 Agent 的 curl 桩：任何地址都从测试的二进制目录取（脚本里的地址不是真的控制面时用）。 */
export async function installDownloadStub(h: InstallHarness): Promise<void> {
	await h.stub(
		"curl",
		`for a in "$@"; do case $a in -V) exit 0 ;; esac; done
out= url=
while [ $# -gt 0 ]; do case $1 in -o) out=$2; shift ;; esac; url=$1; shift; done
case $url in */agent/binaries/1.2.3/x86_64) cp '${join(h.binDir, "x86")}' "$out" ;; *) exit 22 ;; esac`,
	);
}

/**
 * 在新的会话里（没有控制终端）用 `shell` 运行脚本文件，没有标准输入；
 * 环境只有 PATH（桩在前）、HOME、SFLY_HOME 和 `env`。
 */
export async function runScriptFile(
	h: InstallHarness,
	shell: string[],
	script: string,
	args: string[],
	env: Record<string, string> = {},
): Promise<Run> {
	const [command, ...shellArgs] = shell;
	const child = spawn(command as string, [...shellArgs, script, ...args], {
		env: {
			PATH: `${h.stubs}:${process.env.PATH}`,
			HOME: h.home,
			SFLY_HOME: sflyHomeOf(h),
			...env,
		},
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const code = await new Promise<number>((resolve) => child.once("close", (c) => resolve(c ?? -1)));
	return { code, stdout, stderr };
}
