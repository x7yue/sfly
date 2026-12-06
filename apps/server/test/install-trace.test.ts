// 安装脚本在 shell 追踪下的行为：令牌不出现在输出里。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { availableShells } from "./support/install-address-function.js";
import {
	installDevStubs,
	plantAgentEnv,
	REGISTERED_NAME,
	REGISTERED_TOKEN,
	readAgentEnv,
	renderedInstallScript,
	runScriptFile,
} from "./support/install-flow-fixtures.js";
import { useInstallHarness } from "./support/install-script-harness.js";
import { tokenFormsIn } from "./support/install-token-forms.js";

const PRIOR_TOKEN = "sfly_agt_PRIORTOKEN0123456789abcdef";
const NEW_TOKEN = "sfly_agt_NEWTOKEN9876543210fedcba";
const ENV_TOKEN = "sfly_agt_ENVTOKENabcdefghij0123456";
const PERSONAL_TOKEN = "PERSONALTOKENqwertyuiop1234567";

type Mode = "none" | "command-line" | "in-script";
const MODES: Array<{ mode: Mode; label: string }> = [
	{ mode: "none", label: "不开追踪" },
	{ mode: "command-line", label: "sh -x 运行脚本" },
	{ mode: "in-script", label: "脚本里开追踪" },
];

describe("安装脚本的 shell 追踪", () => {
	const h = useInstallHarness();
	let script: string;
	let scriptWithTrace: string;
	beforeAll(async () => {
		script = await renderedInstallScript(h);
		scriptWithTrace = script.replace(/^set -eu$/m, "set -eu\nset -x");
		expect(scriptWithTrace).not.toBe(script);
	});
	beforeEach(async () => {
		await installDevStubs(h);
		await writeFile(join(h.dir, "install.sh"), script);
		await writeFile(join(h.dir, "install-traced.sh"), scriptWithTrace);
	});

	interface Path {
		name: string;
		plant?: (cp: string) => string[];
		args: string[];
		env?: Record<string, string>;
		/** 这条路径上出现过的所有令牌。 */
		tokens: string[];
		/** 装完 agent.env 里应有的令牌。 */
		written: string;
	}
	const paths: Path[] = [
		{
			name: "P1 重新运行沿用旧令牌",
			plant: (cp) => [
				`SFLY_CONTROL_PLANE_URL=${cp}`,
				"SFLY_AGENT_NAME=a1",
				`SFLY_TOKEN=${PRIOR_TOKEN}`,
			],
			args: ["--name", "a1", "--no-service"],
			tokens: [PRIOR_TOKEN],
			written: PRIOR_TOKEN,
		},
		{
			name: "P2 命令行给 --token",
			plant: (cp) => [
				`SFLY_CONTROL_PLANE_URL=${cp}`,
				"SFLY_AGENT_NAME=a1",
				`SFLY_TOKEN=${PRIOR_TOKEN}`,
			],
			args: ["--name", "a1", "--no-service", "--token", NEW_TOKEN],
			tokens: [NEW_TOKEN, PRIOR_TOKEN],
			written: NEW_TOKEN,
		},
		{
			name: "P2b 环境变量 SFLY_TOKEN",
			plant: (cp) => [`SFLY_CONTROL_PLANE_URL=${cp}`, "SFLY_AGENT_NAME=a1"],
			args: ["--name", "a1", "--no-service"],
			env: { SFLY_TOKEN: ENV_TOKEN },
			tokens: [ENV_TOKEN],
			written: ENV_TOKEN,
		},
		{
			name: "P3 开发注册",
			args: ["--dev", "--no-service"],
			env: { SFLY_API_TOKEN: PERSONAL_TOKEN },
			tokens: [PERSONAL_TOKEN, REGISTERED_TOKEN],
			written: REGISTERED_TOKEN,
		},
		{
			name: "P4 开发沿用已有凭据",
			plant: (cp) => [
				`SFLY_CONTROL_PLANE_URL=${cp}`,
				`SFLY_AGENT_NAME=${REGISTERED_NAME}`,
				`SFLY_TOKEN=${PRIOR_TOKEN}`,
			],
			args: ["--dev", "--no-service"],
			env: { SFLY_API_TOKEN: PERSONAL_TOKEN },
			tokens: [PRIOR_TOKEN, PERSONAL_TOKEN],
			written: PRIOR_TOKEN,
		},
	];

	const shells = availableShells().filter(({ name }) => ["dash", "bash", "/bin/sh"].includes(name));
	it("至少有一个 shell 可以运行", () => {
		expect(shells.length).toBeGreaterThan(0);
	});

	describe.each(shells)("$name", (shell) => {
		describe.each(MODES)("$label", ({ mode }) => {
			it.each(paths)("$name", async (path) => {
				if (path.plant) await plantAgentEnv(h, path.plant(h.cp.httpUrl));
				const file = join(h.dir, mode === "in-script" ? "install-traced.sh" : "install.sh");
				const command = mode === "command-line" ? [...shell.command, "-x"] : shell.command;
				const result = await runScriptFile(h, command, file, path.args, path.env);

				expect(result.code, result.stderr).toBe(0);
				for (const token of path.tokens) {
					expect(tokenFormsIn(result.stderr, token), `标准错误里的 ${token}`).toEqual([]);
					expect(tokenFormsIn(result.stdout, token), `标准输出里的 ${token}`).toEqual([]);
				}
				expect((await readAgentEnv(h)).split("\n")).toContain(`SFLY_TOKEN=${path.written}`);
				if (mode === "none") {
					expect(result.stderr).not.toMatch(/^\+/m);
				} else {
					// 解析参数和令牌步骤之后，追踪都还原了：后面的步骤出现在追踪里。
					expect(result.stderr).toContain("install_agent");
					expect(result.stderr).toContain("register_service");
				}
			});
		});
	});
});
