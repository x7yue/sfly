// 过渡窗口的跨版本测试（#494 的验收、ADR 0014、ADR 0029「迁移与过渡」）：真的跑上一版（v0.5.0 的 Release）的 Agent 二进制
// 和它的 SDK，以共享令牌连接（0.5.0 还没有 Agent 凭据，真实部署只能这样连）。控制面在它们手上有任务时升级（换成另一个版本号的
// 控制面），它们排空手上的任务：装包、上传产物、在任务里下载产物都在升级之后发生，都要照常，任务不因为 401 失败。
//
// 0.5.0 的 Agent 下载节点包归档不带凭据，0.5.0 的 SDK 不认识任务凭据：这三件事在当前的控制面上只靠过渡放行
// （`legacy-agent-access.ts`：任务在以旧方式连接的、或版本不一致的 Agent 上；任务里下载的是同一次运行的产物）。所以固定用
// 0.5.0，不跟着「上一个 Release」走；过渡窗口关上时（不带凭据的 Agent 一律拒绝）这项测试一起删掉。
//
// v0.5.0 的 Agent 和 SDK wheel 由 `pnpm fetch:legacy-agent`（scripts/release/previous-agent.sh --release 0.5.0）放到
// SFLY_LEGACY_AGENT_DIR，只有 Linux 的二进制；`pnpm test:bundle` 带着这个变量跑。
//
// 升级之前派出两个任务，升级之后才做它们要做的事：
// - 下载和上传：运行甲的上游节点在升级之前保存产物、跑完；下游节点派给第一台 Agent 后先停在闸门上，升级之后放行，下载上游的
//   产物、保存新的产物（任务结束后 Agent 带共享令牌上传）。
// - 装包：运行乙用 Agent 没装过的包版本，派给第二台 Agent（同一台 Agent 上一个节点包只能装一个版本）。归档地址在控制面的公开地址
//   下，这里把公开地址指向测试自己的一个转发代理，代理先扣住归档的请求，升级之后再放行，归档请求落到新控制面上。
// 升级：关掉旧控制面、在同样的端口上起新版本号的控制面（同一个数据库和数据目录），等两台 Agent 重连、控制面认出它们版本不一致。
//
// 「旧控制面」跑的是当前源码、以 0.5.0 的版本号启动（版本一致才会派任务给它）；「新控制面」也是当前源码，版本号是当前版本，
// 和 0.5.0 相同时（还没改版本号）加一个后缀，保证版本不一致。新控制面没有可下发的 Agent 二进制，Agent 也带着
// `--no-auto-update`：这里测的是排空手上的任务，不测自更新（那是 bundle-self-update.test.ts）。
import { execFile } from "node:child_process";
import { access, cp as copy, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentView } from "@sfly/schema";
import { afterAll, describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { type ControlPlane, startControlPlane } from "../src/control-plane.js";
import { agentUnavailableReason, repoRoot } from "./support/agent-binary.js";
import { ApiClient } from "./support/api-client.js";
import { bearer, TestAccounts } from "./support/credentials.js";
import { eventually } from "./support/eventually.js";
import { type RealAgent, startRealAgent } from "./support/real-agent.js";
import { makeTempDir } from "./support/temp-dir.js";
import { createTestDatabase, type TestDatabase } from "./support/test-database.js";

const run = promisify(execFile);
const legacyDir = process.env.SFLY_LEGACY_AGENT_DIR;
const { version } = packageJson;
const NAME = "legacy-agent";
/** 第二台：在它上面「升级之后装包」。 */
const INSTALLER = "legacy-installer";
/** 共享的注册令牌（至少 32 个字符）：0.5.0 的 Agent 只能这样连。 */
const SHARED = "legacy-agent-shared-token-0123456789abcdef";
/** 这项测试固定的上一版：最后一个下载归档不带凭据、SDK 不认识任务凭据的 Release。 */
const LEGACY_VERSION = "0.5.0";
const MISSING = "没有准备 v0.5.0 的 Agent：先运行 pnpm fetch:legacy-agent";

interface Hold {
	readonly url: string;
	/** 转发到这个端口（控制面的 HTTP 端口）。 */
	target: number;
	/** 为 true 时扣住路径里有 `/archive` 的请求。 */
	holding: boolean;
	/** 扣住的请求数。 */
	readonly held: () => number;
	/** 放行扣住的请求（转发到此刻的 `target`）。 */
	release(): void;
	close(): Promise<void>;
}

/** 转发代理：把请求原样转发到 `127.0.0.1:target`；`holding` 时扣住归档的下载，等 `release()`。 */
async function startHold(): Promise<Hold> {
	const held: Array<[IncomingMessage, ServerResponse]> = [];
	const forward = (req: IncomingMessage, res: ServerResponse) => {
		const upstream = request(
			{
				host: "127.0.0.1",
				port: hold.target,
				method: req.method,
				path: req.url,
				headers: req.headers,
			},
			(answer) => {
				res.writeHead(answer.statusCode ?? 502, answer.headers);
				answer.pipe(res);
			},
		);
		upstream.on("error", (error) => {
			res.destroy(error);
		});
		req.pipe(upstream);
	};
	const server = createServer((req, res) => {
		if (hold.holding && req.url?.includes("/archive")) held.push([req, res]);
		else forward(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const hold: Hold = {
		url: `http://127.0.0.1:${port}`,
		target: 0,
		holding: false,
		held: () => held.length,
		release() {
			hold.holding = false;
			for (const [req, res] of held.splice(0)) forward(req, res);
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
	return hold;
}

/** 构建桩节点包；`packageVersion` 不是 0.1.0 时先复制一份改掉版本号（同一个版本 Agent 装过就不再下载归档）。 */
async function buildStub(out: string, packageVersion: string): Promise<string> {
	let source = join(repoRoot, "testdata", "stub-package");
	if (packageVersion !== "0.1.0") {
		const copied = join(out, `src-${packageVersion}`);
		await copy(source, copied, { recursive: true });
		const pyproject = join(copied, "pyproject.toml");
		const text = await readFile(pyproject, "utf8");
		await writeFile(pyproject, text.replace('version = "0.1.0"', `version = "${packageVersion}"`));
		source = copied;
	}
	const dist = join(out, `dist-${packageVersion}`);
	await run("uv", ["run", "--locked", "--quiet", "sfly", "build", source, "--out", dist], {
		cwd: repoRoot,
	});
	return join(dist, `sfly-stub-${packageVersion}.sflypkg`);
}

// 没有准备 v0.5.0 的 Agent，或者这台机器跑不了 Linux 的 Agent（macOS）时跳过。
describe.skipIf(!legacyDir || agentUnavailableReason() !== undefined)(
	"上一版的 Agent 排空手上的任务：升级控制面之后装包、上传产物、下载产物都照常",
	() => {
		const cleanups: Array<() => Promise<unknown>> = [];
		afterAll(async () => {
			for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {});
		});

		it("v0.5.0 的 Agent 以共享令牌连接，手上的任务跨过控制面升级：装包、下载、上传都在升级之后，任务成功，没有 401", async () => {
			const dir = legacyDir as string;
			const found = await readFile(join(dir, "version"), "utf8").catch(() => undefined);
			if (found === undefined) throw new Error(MISSING);
			expect(found.trim()).toBe(LEGACY_VERSION);
			const bin = join(dir, "sfly-agent");
			const wheel = (await readdir(dir)).find((f) => f.endsWith(".whl"));
			if (!wheel) throw new Error(`${dir} 里没有 SDK wheel`);
			const upgraded = version === LEGACY_VERSION ? `${version}-upgraded` : version;

			const database: TestDatabase = await createTestDatabase();
			cleanups.push(() => database.drop());
			const [dataDir, scratch] = await Promise.all(
				["data", "scratch"].map((n) => makeTempDir(`sfly-legacy-${n}-`)),
			);
			cleanups.push(() =>
				Promise.all(
					[dataDir, scratch].map((d) => rm(d as string, { recursive: true, force: true })),
				),
			);
			const tmp = scratch as string;
			// 每台 Agent 一个 venv，预先装好 0.5.0 的 SDK：节点在它上面跑。
			const pythonVersion = (await readFile(join(repoRoot, ".python-version"), "utf8")).trim();
			const venvFor = async (name: string) => {
				const venv = join(tmp, `venv-${name}`);
				await run("uv", ["venv", "--quiet", "--python", pythonVersion, venv]);
				await run("uv", ["pip", "install", "--quiet", "--python", venv, join(dir, wheel)]);
				return venv;
			};
			const [first, second] = await Promise.all([buildStub(tmp, "0.1.0"), buildStub(tmp, "0.1.1")]);

			const hold = await startHold();
			cleanups.push(() => hold.close());
			const start = (controlPlaneVersion: string, ports?: { http: number; grpc: number }) =>
				startControlPlane({
					databaseUrl: database.url,
					dataDir: dataDir as string,
					version: controlPlaneVersion,
					http: { host: "127.0.0.1", port: ports?.http ?? 0 },
					grpc: { host: "127.0.0.1", port: ports?.grpc ?? 0 },
					agentToken: SHARED,
					publicHttpUrl: hold.url,
				});
			// 1. 「旧控制面」：版本号是 0.5.0，和 Agent 一致，才会派任务。
			let current: ControlPlane | undefined = await start(LEGACY_VERSION);
			cleanups.push(async () => current?.close());
			const ports = {
				http: Number(new URL(current.httpUrl).port),
				grpc: Number(new URL(current.grpcUrl).port),
			};
			hold.target = ports.http;
			const accounts = new TestAccounts(database.url);
			cleanups.push(() => accounts.close());
			const auth = bearer(
				await accounts.personalToken(await accounts.user("admin", { admin: true })),
			);
			const cpFetch = (path: string, init: RequestInit = {}) =>
				fetch(`http://127.0.0.1:${ports.http}${path}`, {
					...init,
					headers: { ...(init.headers as Record<string, string> | undefined), ...auth },
				});
			const api = new ApiClient({ fetch: cpFetch });
			for (const archive of [first, second]) {
				const res = await cpFetch("/projects/default/packages", {
					method: "POST",
					headers: { "content-type": "application/octet-stream" },
					body: await readFile(archive),
				});
				expect(res.status, await res.clone().text()).toBe(201);
			}

			// 两台 0.5.0 的 Agent：同一台 Agent 上一个节点包只能装一个版本，「升级之后装 0.1.1」放在第二台上。
			const startAgent = async (name: string): Promise<RealAgent> => {
				const agent = await startRealAgent({
					grpcUrl: (current as ControlPlane).grpcUrl,
					name,
					credential: SHARED,
					bin,
					venv: await venvFor(name),
					args: ["--no-auto-update"],
					env: { UV_CACHE_DIR: join(tmp, `uv-cache-${name}`) },
					welcomeTimeoutMs: 120_000,
				});
				cleanups.push(() => agent.close());
				return agent;
			};
			await Promise.all([startAgent(NAME), startAgent(INSTALLER)]);
			const view = async (name: string): Promise<AgentView> => {
				const { agents } = await api.getJson<{ agents: AgentView[] }>("/projects/default/agents");
				const a = agents.find((x) => x.name === name);
				if (!a) throw new Error(`没有 Agent ${name}`);
				return a;
			};
			/** 入口之后一条链上的几个 sfly-stub 节点（按顺序）。 */
			const scenario = (
				name: string,
				agentName: string,
				packageVersion: string,
				nodes: Array<Record<string, unknown> & { id: string }>,
			) =>
				api.orchestrationWith(
					{
						default_agent: agentName,
						nodes: [
							{ id: "entry", kind: "entry" },
							...nodes.map((n) => ({ kind: "package", package: "sfly-stub", ...n })),
						],
						edges: ["entry", ...nodes.map((n) => n.id)]
							.slice(0, -1)
							.map((from, index) => ({ from, to: nodes[index]?.id, kind: "chain" })),
						packages: { "sfly-stub": packageVersion },
					},
					name,
				);
			/** 等运行结束；失败时把每个节点和它每次尝试的任务日志打出来：看是哪一步（装包、下载、上传）被拒绝。 */
			const succeeded = async (runId: string, nodeIds: string[]) => {
				await eventually(
					async () => expect(["success", "failed"]).toContain((await api.run(runId)).status),
					180_000,
				);
				if ((await api.run(runId)).status === "success") return;
				const details = [];
				for (const id of nodeIds) {
					const node = await api.node(runId, id);
					details.push(JSON.stringify(node));
					for (const a of node.attempts) {
						details.push(await (await cpFetch(`/tasks/${a.task_id}/logs`)).text());
					}
				}
				throw new Error(`运行 ${runId} 失败：\n${details.join("\n")}`);
			};

			// 2. 升级之前派出两个任务，升级之后才做它们要做的事：
			//    - 运行甲（0.1.0）：上游 save 在升级之前保存产物、跑完；下游 use 派给 Agent 后先停在闸门上，升级之后放行，
			//      下载上游的产物（同一次运行，过渡放行的范围）、保存新的产物（任务结束后 Agent 带共享令牌上传）。
			//    - 运行乙（0.1.1，Agent 没装过，要下载归档）：归档的下载被代理扣住，升级之后放行，装包、保存产物、上传。
			const ready = join(tmp, "ready");
			const release = join(tmp, "release");
			const roundtrip = await api.triggerOk(
				await scenario("roundtrip", NAME, "0.1.0", [
					{
						id: "save",
						node: "artifacts",
						inputs: { files: { "seed.txt": "升级之前保存的产物" } },
					},
					{
						id: "use",
						node: "artifact_roundtrip",
						inputs: {
							files: { "drain.txt": "排空时保存的产物" },
							urls: "${{ nodes.save.outputs.refs }}",
							ready_file: ready,
							release_file: release,
							seconds: 600,
						},
					},
				]),
			);
			await eventually(() => access(ready), 120_000);
			hold.holding = true;
			const install = await api.triggerOk(
				await scenario("install", INSTALLER, "0.1.1", [
					{
						id: "fresh",
						node: "artifacts",
						inputs: { files: { "installed.txt": "升级之后装的包保存的产物" } },
					},
				]),
			);
			await eventually(() => expect(hold.held()).toBeGreaterThan(0), 120_000);

			// 3. 升级控制面：关掉旧的，在同样的端口上起版本号不同的（同一个数据库和数据目录）。
			await current.close();
			current = undefined;
			current = await start(upgraded, ports);
			// 两台 Agent 都重连：控制面认出它们版本不一致（不再派新任务，手上的照常做完）。
			for (const name of [NAME, INSTALLER]) {
				await eventually(async () => {
					const a = await view(name);
					expect([a.status, a.info.agent_version, a.version_mismatch]).toEqual([
						"online",
						LEGACY_VERSION,
						true,
					]);
				}, 120_000);
			}
			for (const runId of [roundtrip, install]) {
				expect((await api.run(runId)).status).toBe("running");
			}

			// 4. 放行：归档的下载落到新控制面上，闸门打开。装包、下载、上传都在升级之后。
			hold.release();
			await writeFile(release, "");
			await succeeded(install, ["fresh"]);
			await succeeded(roundtrip, ["save", "use"]);
			const readBack = async (ref: string | undefined) => {
				expect(ref).toBeTypeOf("string");
				const res = await fetch(
					(ref as string).replace(hold.url, `http://127.0.0.1:${ports.http}`),
					{
						headers: auth,
					},
				);
				expect(res.status).toBe(200);
				return res.text();
			};
			// 每个节点（包括升级之前跑完的上游 save）都只有一次尝试、成功：没有哪一步是因为 401 失败之后重试才成功的。
			for (const [runId, nodeId] of [
				[install, "fresh"],
				[roundtrip, "save"],
				[roundtrip, "use"],
			] as const) {
				const node = await api.node(runId, nodeId);
				expect(
					node.attempts.map((a) => [a.attempt, a.status]),
					nodeId,
				).toEqual([[1, "success"]]);
			}
			const fresh = await api.node(install, "fresh");
			const freshRefs = (fresh.outputs as { refs: Record<string, string> }).refs;
			expect(await readBack(freshRefs["installed.txt"])).toBe("升级之后装的包保存的产物");
			const use = await api.node(roundtrip, "use");
			const outputs = use.outputs as {
				refs: Record<string, string>;
				texts: Record<string, string>;
			};
			expect(outputs.texts).toEqual({ "seed.txt": "升级之前保存的产物" });
			expect(await readBack(outputs.refs["drain.txt"])).toBe("排空时保存的产物");
		}, 600_000);
	},
);
