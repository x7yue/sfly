// 安装脚本重新运行时的凭据来源和控制面地址的核对。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
	installDevStubs,
	installDownloadStub,
	plantAgentEnv,
	REGISTERED_NAME,
	REGISTERED_TOKEN,
	readAgentEnv,
	readLog,
	renderedInstallScript,
	runScriptFile,
	sflyHomeOf,
} from "./support/install-flow-fixtures.js";
import { useInstallHarness } from "./support/install-script-harness.js";

const PRIOR_TOKEN = "sfly_agt_PRIORTOKEN0123456789abcdef";
const NEW_TOKEN = "sfly_agt_NEWTOKEN0123456789abcdef";
const PRIOR_ADDRESS = "http://prior.example:8080";
const PRIOR_ADDRESS_WITH_PARTS = "http://u:pw-AUTHPART@prior.example:8080/?k=QUERYPART#FRAGPART";
/** 这些都不许出现在任何输出、记录的调用参数里，也不许出现在新写的 agent.env 里。 */
const MARKERS = ["prior.example", "PRIORTOKEN", "pw-AUTHPART", "QUERYPART", "FRAGPART"];
const SENTENCE = "已有的凭据属于另一个控制面，没有沿用，请重新提供";

describe("安装脚本：控制面地址与凭据来源", () => {
	const h = useInstallHarness();
	beforeEach(async () => {
		await installDevStubs(h);
	});

	const run = (args: string[], env: Record<string, string> = {}) =>
		h.install(args, { SFLY_HOME: sflyHomeOf(h), ...env });
	/** 同一台控制面的另一种写法：协议大写、末尾多一个斜杠。 */
	const sameAddressVariant = () => `${h.cp.httpUrl.replace(/^http/, "HTTP")}/`;
	const hasLine = async (line: string) => (await readAgentEnv(h)).split("\n").includes(line);
	const hasTokenLine = async () =>
		(await readAgentEnv(h)).split("\n").some((l) => l.startsWith("SFLY_TOKEN="));

	/** 标记出现的地方：输出、调用参数；`withEnv` 时加上新写的 agent.env。 */
	async function markerSurfaces(
		result: { stdout: string; stderr: string },
		withEnv: boolean,
	): Promise<string[]> {
		const surfaces: Record<string, string> = {
			stdout: result.stdout,
			stderr: result.stderr,
			sfly: (await readLog(h, "sfly.log")) + (await readLog(h, "sfly-env.log")),
			uv: await readLog(h, "uv.log"),
		};
		if (withEnv) surfaces.agentEnv = await readAgentEnv(h);
		return Object.entries(surfaces).flatMap(([name, text]) =>
			MARKERS.filter((marker) => text.includes(marker)).map((marker) => `${name}:${marker}`),
		);
	}

	describe("普通重新运行（给了 --name）", () => {
		const plant = (address: string | undefined, token?: string) =>
			plantAgentEnv(h, [
				...(address === undefined ? [] : [`SFLY_CONTROL_PLANE_URL=${address}`]),
				"SFLY_AGENT_NAME=a1",
				...(token === undefined ? [] : [`SFLY_TOKEN=${token}`]),
			]);

		it("O1 同一台、没给令牌：成功，沿用旧凭据", async () => {
			await plant(h.cp.httpUrl, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${PRIOR_TOKEN}`)).toBe(true);
		});

		it("O2 同一台、写法不同：沿用", async () => {
			await plant(sameAddressVariant(), PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${PRIOR_TOKEN}`)).toBe(true);
		});

		it("O2b 同一台、主机名大小写、默认端口、末尾斜杠都不同：沿用（脚本里的控制面地址换成主机名）", async () => {
			await installDownloadStub(h);
			await plant("HTTP://Sfly.Internal:80/", PRIOR_TOKEN);
			const script = join(h.dir, "install.sh");
			await writeFile(script, await renderedInstallScript(h, "http://sfly.internal"));
			const result = await runScriptFile(h, ["sh"], script, ["--name", "a1", "--no-service"]);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${PRIOR_TOKEN}`)).toBe(true);
		});

		it("O3 换了控制面、没给令牌：失败", async () => {
			await plant(PRIOR_ADDRESS, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.code).not.toBe(0);
		});

		it("O3 只说那一句", async () => {
			await plant(PRIOR_ADDRESS, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.stderr).toContain(SENTENCE);
		});

		it("O3 agent.env 原样没动、没有新写", async () => {
			const before = await plant(PRIOR_ADDRESS, PRIOR_TOKEN);
			await run(["--name", "a1", "--no-service"]);
			expect(await readAgentEnv(h)).toBe(before);
		});

		it("O3 输出、调用里没有旧地址和旧令牌", async () => {
			await plant(PRIOR_ADDRESS, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(await markerSurfaces(result, false)).toEqual([]);
			expect(result.stdout + result.stderr).not.toContain(PRIOR_TOKEN);
		});

		it("O4 旧地址带用户名密码、查询和片段：失败、一句话、都不出现在输出里", async () => {
			const before = await plant(PRIOR_ADDRESS_WITH_PARTS, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain(SENTENCE);
			expect(await readAgentEnv(h)).toBe(before);
			expect(await markerSurfaces(result, false)).toEqual([]);
		});

		it("O5 换了控制面、--token：成功，新凭据、新地址，旧的一个也没有", async () => {
			await plant(PRIOR_ADDRESS_WITH_PARTS, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service", "--token", NEW_TOKEN]);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${NEW_TOKEN}`)).toBe(true);
			expect(await hasLine(`SFLY_CONTROL_PLANE_URL=${h.cp.httpUrl}`)).toBe(true);
			expect(result.stderr).not.toContain(SENTENCE);
			expect(await markerSurfaces(result, true)).toEqual([]);
		});

		it("O6 换了控制面、SFLY_TOKEN：成功，新凭据，旧的一个也没有", async () => {
			await plant(PRIOR_ADDRESS_WITH_PARTS, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"], { SFLY_TOKEN: NEW_TOKEN });
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${NEW_TOKEN}`)).toBe(true);
			expect(await hasLine(`SFLY_CONTROL_PLANE_URL=${h.cp.httpUrl}`)).toBe(true);
			expect(await markerSurfaces(result, true)).toEqual([]);
		});

		it("O7 agent.env 里没有地址：不同，失败、一句话", async () => {
			const before = await plant(undefined, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain(SENTENCE);
			expect(await readAgentEnv(h)).toBe(before);
		});

		it("O8 旧地址认不出：不同，失败、一句话，不打印认不出的内容", async () => {
			const before = await plant("not a url", PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain(SENTENCE);
			expect(await readAgentEnv(h)).toBe(before);
			expect(result.stdout + result.stderr).not.toContain("not a url");
		});

		it("O9 同一台、--token：显式的优先，不用旧的", async () => {
			await plant(h.cp.httpUrl, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service", "--token", NEW_TOKEN]);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${NEW_TOKEN}`)).toBe(true);
			expect(await readAgentEnv(h)).not.toContain(PRIOR_TOKEN);
		});

		it("O9b 同一台、SFLY_TOKEN：显式的优先", async () => {
			await plant(h.cp.httpUrl, PRIOR_TOKEN);
			const result = await run(["--name", "a1", "--no-service"], { SFLY_TOKEN: NEW_TOKEN });
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${NEW_TOKEN}`)).toBe(true);
			expect(await readAgentEnv(h)).not.toContain(PRIOR_TOKEN);
		});

		it("O10 原来没有令牌、地址换了、没给令牌：成功，没有令牌行", async () => {
			await plant(PRIOR_ADDRESS);
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasTokenLine()).toBe(false);
			expect(await hasLine(`SFLY_CONTROL_PLANE_URL=${h.cp.httpUrl}`)).toBe(true);
		});

		it("O11 全新安装、没给令牌：成功，没有令牌行", async () => {
			const result = await run(["--name", "a1", "--no-service"]);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasTokenLine()).toBe(false);
		});
	});

	describe("--dev --name（不注册）", () => {
		const plant = (address: string, token = PRIOR_TOKEN) =>
			plantAgentEnv(h, [
				`SFLY_CONTROL_PLANE_URL=${address}`,
				`SFLY_AGENT_NAME=${REGISTERED_NAME}`,
				`SFLY_TOKEN=${token}`,
			]);
		const dev = ["--dev", "--name", REGISTERED_NAME, "--no-service"];

		it("N1 换了控制面、SFLY_TOKEN：成功，新凭据，不注册，旧的一个也没有", async () => {
			await plant(PRIOR_ADDRESS_WITH_PARTS);
			const result = await run(dev, { SFLY_TOKEN: NEW_TOKEN });
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${NEW_TOKEN}`)).toBe(true);
			expect(await markerSurfaces(result, true)).toEqual([]);
			expect(await readLog(h, "sfly.log")).not.toContain("register-dev");
		});

		it("N2 换了控制面、没给令牌：失败、一句话、令牌不出现在输出里、agent.env 没动", async () => {
			const before = await plant(PRIOR_ADDRESS_WITH_PARTS);
			const result = await run(dev);
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain(SENTENCE);
			expect(await readAgentEnv(h)).toBe(before);
			expect(await markerSurfaces(result, false)).toEqual([]);
		});

		it("N3 换了控制面、--token：成功", async () => {
			await plant(PRIOR_ADDRESS_WITH_PARTS);
			const result = await run([...dev, "--token", NEW_TOKEN]);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${NEW_TOKEN}`)).toBe(true);
			expect(await markerSurfaces(result, true)).toEqual([]);
		});

		it("N4 同一台、没给令牌：沿用", async () => {
			await plant(h.cp.httpUrl);
			const result = await run(dev);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${PRIOR_TOKEN}`)).toBe(true);
		});
	});

	describe("--dev 不给 --name（注册）", () => {
		const plant = (address: string | undefined, token = PRIOR_TOKEN) =>
			plantAgentEnv(h, [
				...(address === undefined ? [] : [`SFLY_CONTROL_PLANE_URL=${address}`]),
				"SFLY_AGENT_NAME=dev-bob-box",
				`SFLY_TOKEN=${token}`,
			]);
		const personal = { SFLY_API_TOKEN: "sfly_pat_personal" };

		it("D1 同一台：沿用，不注册", async () => {
			await plant(sameAddressVariant());
			const result = await run(["--dev", "--no-service"], personal);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine("SFLY_AGENT_NAME=dev-bob-box")).toBe(true);
			expect(await hasLine(`SFLY_TOKEN=${PRIOR_TOKEN}`)).toBe(true);
			expect(await readLog(h, "sfly.log")).not.toContain("register-dev");
			expect(result.stdout.split("\n").some((l) => l.startsWith("沿用 "))).toBe(true);
		});

		it("D1b 同一台、写法不同（脚本里的控制面地址换成主机名）：沿用，不注册", async () => {
			await installDownloadStub(h);
			await plant("HTTPS://Sfly.Internal:443/");
			const script = join(h.dir, "install.sh");
			await writeFile(script, await renderedInstallScript(h, "https://sfly.internal"));
			const result = await runScriptFile(h, ["sh"], script, ["--dev", "--no-service"], personal);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${PRIOR_TOKEN}`)).toBe(true);
			expect(await readLog(h, "sfly.log")).not.toContain("register-dev");
		});

		it("D2 换了控制面：不沿用，注册新的，新名字新凭据新地址写进 agent.env", async () => {
			await plant(PRIOR_ADDRESS_WITH_PARTS);
			const result = await run(["--dev", "--no-service"], personal);
			expect(result.code, result.stderr).toBe(0);
			expect(await readLog(h, "sfly.log")).toContain("agent register-dev");
			expect(await hasLine(`SFLY_AGENT_NAME=${REGISTERED_NAME}`)).toBe(true);
			expect(await hasLine(`SFLY_TOKEN=${REGISTERED_TOKEN}`)).toBe(true);
			expect(await hasLine(`SFLY_CONTROL_PLANE_URL=${h.cp.httpUrl}`)).toBe(true);
		});

		it("D2 一句话在输出里，没有「沿用」，没有旧地址和旧令牌（agent.env 里也没有）", async () => {
			await plant(PRIOR_ADDRESS_WITH_PARTS);
			const result = await run(["--dev", "--no-service"], personal);
			expect(result.stdout).toContain(SENTENCE);
			expect(result.stdout.split("\n").some((l) => l.startsWith("沿用 "))).toBe(false);
			expect(await markerSurfaces(result, true)).toEqual([]);
		});

		it("D3 换了控制面、没有登录没有终端：失败，agent.env 没动，令牌不出现在输出里", async () => {
			const before = await plant(PRIOR_ADDRESS_WITH_PARTS);
			const result = await run(["--dev", "--no-service"]);
			expect(result.code).toBe(1);
			expect(await readAgentEnv(h)).toBe(before);
			expect(await markerSurfaces(result, false)).toEqual([]);
			expect(await readLog(h, "sfly.log")).toContain("register-dev");
		});

		it("D3 失败说明里的命令是一行子 shell，带 --dev 和控制面地址", async () => {
			await plant(PRIOR_ADDRESS_WITH_PARTS);
			const result = await run(["--dev", "--no-service"]);
			expect(result.stderr).toContain(
				`(read -rs SFLY_API_TOKEN && export SFLY_API_TOKEN && curl -fsSL ${h.cp.httpUrl}/install.sh | sh -s -- --dev)`,
			);
			expect(result.stderr).not.toMatch(/^ *read -rs SFLY_API_TOKEN/m);
		});

		it("D4 agent.env 里没有地址：不沿用，注册", async () => {
			await plant(undefined);
			const result = await run(["--dev", "--no-service"], personal);
			expect(result.code, result.stderr).toBe(0);
			expect(await readLog(h, "sfly.log")).toContain("agent register-dev");
			expect(await hasLine(`SFLY_TOKEN=${REGISTERED_TOKEN}`)).toBe(true);
			expect(result.stdout).toContain(SENTENCE);
		});

		it("D5 旧的是共享令牌（不是 Agent 凭据）：照旧注册，不说那一句", async () => {
			await plant(PRIOR_ADDRESS, "sfly_shared_token");
			const result = await run(["--dev", "--no-service"], personal);
			expect(result.code, result.stderr).toBe(0);
			expect(await hasLine(`SFLY_TOKEN=${REGISTERED_TOKEN}`)).toBe(true);
			expect(result.stdout).not.toContain(SENTENCE);
		});

		it("D6 端口 80 对另一个端口：不同，注册", async () => {
			const url = new URL(h.cp.httpUrl);
			await plant(`http://${url.hostname}:80`);
			const result = await run(["--dev", "--no-service"], personal);
			expect(result.code, result.stderr).toBe(0);
			expect(await readLog(h, "sfly.log")).toContain("agent register-dev");
			expect(result.stdout).toContain(SENTENCE);
		});
	});
});
