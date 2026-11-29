// 真的 Agent（Rust，agent/）当工作台：只用它的能力端口（ADR 0019，gRPC）。能力端口只接受控制面签的票据（#504），
// Agent 从控制面的 Welcome 里拿到验票据的公钥和自己的项目，所以这里起一个只做握手的假控制面（{@link startHandshake}），
// 用同一把测试钥匙给工作台签票据（{@link WorkbenchAgent.ticket}）。
// Agent 只能在 Linux 上编译（文件监听用 inotify）：macOS 上没有 SFLY_AGENT_BIN 就跳过，用 `pnpm linux` 在 Linux 容器里跑。
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import http2 from "node:http2";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { create } from "@bufbuild/protobuf";
import type { ConnectRouter } from "@connectrpc/connect";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { AgentGateway, type AgentMessage, ServerMessageSchema } from "@sfly/proto";
import { eventually } from "./eventually.js";

const repoRoot = resolve(import.meta.dirname, "../../../..");

/** 这台机器上用不了 Agent 时的原因，能用时返回 undefined（和 apps/server/test/support/agent-binary.ts 同一个规矩）。 */
export function agentUnavailableReason(): string | undefined {
	if (process.env.SFLY_AGENT_BIN || process.platform !== "darwin") return undefined;
	return "Agent 只能在 Linux 上编译，macOS 上没有";
}

/** Agent 二进制：SFLY_AGENT_BIN 指定时直接用，否则 cargo 构建 debug 版本。 */
export function agentBinary(): string {
	const fromEnv = process.env.SFLY_AGENT_BIN;
	if (fromEnv) return fromEnv;
	execFileSync("cargo", ["build", "--quiet", "--locked", "-p", "sfly-agent"], {
		cwd: repoRoot,
		stdio: "inherit",
	});
	const bin = join(process.env.CARGO_TARGET_DIR ?? join(repoRoot, "target"), "debug", "sfly-agent");
	if (!existsSync(bin)) throw new Error(`找不到 Agent 二进制 ${bin}`);
	return bin;
}

export interface WorkbenchAgent {
	/** 能力端口的地址（`主机:端口`）。 */
	address: string;
	/** 假控制面给这台工作台签的票据（一小时有效）：`prompt` 里的 `workbench.ticket` 用它。 */
	ticket: string;
	close(): Promise<void>;
}

const AGENT_NAME = "commit-test-agent";
const PROJECT = "default";
const KID = "test-key";
/** 测试钥匙：Ed25519 种子（PKCS#8 的固定前缀加 32 字节）。 */
const PRIVATE_KEY = createPrivateKey({
	key: Buffer.concat([
		Buffer.from("302e020100300506032b657004220420", "hex"),
		Buffer.alloc(32, 42),
	]),
	format: "der",
	type: "pkcs8",
});

/** 和控制面一样格式的票据（apps/server/src/agents/peer-tickets.ts）。 */
function ticketFor(audience: string): string {
	const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const now = Math.floor(Date.now() / 1000);
	const signed = `${segment({ alg: "EdDSA", typ: "sfly-peer+jwt", kid: KID })}.${segment({
		iss: "sfly",
		aud: audience,
		sub: "session:test",
		prj: PROJECT,
		iat: now,
		exp: now + 3600,
	})}`;
	return `${signed}.${sign(null, Buffer.from(signed), PRIVATE_KEY).toString("base64url")}`;
}

/**
 * 只做握手的假控制面：对 Hello 回 Welcome（目标版本就是 Agent 自己的版本，带项目、测试钥匙的公钥、此刻的时间），之后不再发东西。
 * `ready` 在收到第一次心跳时完成：Agent 已经处理完 Welcome、准备好了环境。
 */
async function startHandshake(): Promise<{ url: string; ready: Promise<void>; close(): void }> {
	let markReady: () => void = () => {};
	const ready = new Promise<void>((done) => {
		markReady = done;
	});
	const publicKey = Buffer.from(
		createPublicKey(PRIVATE_KEY).export({ format: "jwk" }).x ?? "",
		"base64url",
	);
	const handler = connectNodeAdapter({
		routes: (router: ConnectRouter) =>
			router.service(AgentGateway, {
				async *session(requests: AsyncIterable<AgentMessage>) {
					for await (const message of requests) {
						if (message.body.case === "heartbeat") markReady();
						if (message.body.case !== "hello") continue;
						yield create(ServerMessageSchema, {
							body: {
								case: "welcome",
								value: {
									targetAgentVersion: message.body.value.agentVersion,
									project: PROJECT,
									peerKeys: [{ kid: KID, publicKey: new Uint8Array(publicKey) }],
									serverTimeMs: BigInt(Date.now()),
								},
							},
						});
					}
				},
			}),
	});
	const server = http2.createServer(handler);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as { port: number };
	return { url: `http://127.0.0.1:${port}`, ready, close: () => server.close() };
}

/** 启动一台真的 Agent，等到它的能力端口能连上。 */
export async function startWorkbenchAgent(bin: string): Promise<WorkbenchAgent> {
	const home = mkdtempSync(join(tmpdir(), "sfly-wb-agent-"));
	const port = await freePort();
	const gateway = await startHandshake();
	const child: ChildProcess = spawn(
		bin,
		[
			"--server",
			gateway.url,
			"--name",
			AGENT_NAME,
			"--venv",
			join(home, "venv"),
			"--work-dir",
			join(home, "tasks"),
			// 用测试机 PATH 上的 uv：不让 Agent 去装自己管理的 uv（要访问外网）。
			"--uv",
			"uv",
		],
		{
			stdio: ["ignore", "ignore", "pipe"],
			env: {
				...process.env,
				SFLY_HOME: join(home, "sfly-home"),
				SFLY_LISTEN_PORT: String(port),
				SFLY_PUBLIC_ADDRESS: "127.0.0.1",
			},
		},
	);
	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const exited = new Promise<number | null>((resolveExit) => child.once("exit", resolveExit));
	try {
		await eventually(async () => {
			if (child.exitCode !== null) throw new Error(`Agent 退出了（${child.exitCode}）：${stderr}`);
			await new Promise<void>((done, fail) => {
				const socket = connect(port, "127.0.0.1", () => {
					socket.destroy();
					done();
				});
				socket.on("error", fail);
			});
		}, 30_000);
		// 它处理完 Welcome 才认得票据：等它的第一次心跳（准备环境可能要装 Python）。
		await Promise.race([
			gateway.ready,
			exited.then((code) => {
				throw new Error(`Agent 退出了（${code}）`);
			}),
			new Promise((_, fail) =>
				setTimeout(() => fail(new Error("Agent 300 秒内没有准备好")), 300_000),
			),
		]);
	} catch (error) {
		child.kill("SIGKILL");
		await exited;
		gateway.close();
		rmSync(home, { recursive: true, force: true });
		throw new Error(`${(error as Error).message}\n${stderr}`);
	}
	return {
		address: `127.0.0.1:${port}`,
		ticket: ticketFor(AGENT_NAME),
		close: async () => {
			gateway.close();
			if (child.exitCode === null) {
				child.kill("SIGKILL");
				await exited;
			}
			rmSync(home, { recursive: true, force: true });
		},
	};
}

/** 系统分配一个空闲端口（用完就放掉）。 */
async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as { port: number };
	await new Promise<void>((done) => server.close(() => done()));
	return port;
}
