// Welcome 的大小有上界（#725）：算式独立写在这里（不引用生产的常量），和真实的编码结果各自断言。
import { randomBytes } from "node:crypto";
import { create, toBinary } from "@bufbuild/protobuf";
import { HelloSchema, ServerMessageSchema } from "@sfly/proto";
import { describe, expect, it } from "vitest";
import { agentBinaryUrl } from "../src/agent-binaries/agent-binaries.js";
import { buildWelcome, dispositionsFor, fitWelcome } from "../src/agents/welcome.js";
import { readEnvSettings } from "../src/config/env-settings.js";
import { addressOptionProblems } from "../src/config/url-setting.js";
import { startControlPlane } from "../src/control-plane.js";
import type { RunningTaskRef } from "../src/gateway/agent-gateway.js";
import { startAgentGateway } from "../src/gateway/agent-gateway.js";
import { sdkWheelUrl } from "../src/sdk/sdk-wheels.js";

const MIB = 1024 * 1024;
const AGENT_LIMIT = 4_194_304;

// 每个字段的最大字节数 = 标签 1 + 长度 2（长度 < 16384）+ 内容；内容按每个 UTF-16 码元最多 4 字节、
// 路径里的字符经 encodeURIComponent 后每个码元最多 9 个 ASCII 字符。
const FIELD_BOUNDS = {
	heartbeat: 6,
	hostSnapshotInterval: 6,
	telemetryAcks: 2,
	serverTime: 11,
	sdkWheelUrl: 3 + 4 * 2048 + "/sdk/python/".length + 9 * 255 + 1 + 9 * 255,
	pypiMirror: 3 + 4 * 2048,
	githubReleaseMirror: 3 + 4 * 2048,
	agentBinaryUrl: 3 + 4 * 2048 + "/agent/binaries/".length + 9 * 128 + 1 + 7,
	packageIndexUrl: 3 + 4 * 2048 + "/simple/".length,
	targetAgentVersion: 3 + 4 * 128,
	sha256s: 2 * (2 + 64),
	project: 2 + 63,
	peerKeys: 64 * (2 + (2 + 16) + (2 + 32)),
};
const OTHER_FIELDS = Object.values(FIELD_BOUNDS).reduce((sum, bytes) => sum + bytes, 0);
const OUTER = 5;

/** 2048 个码元、每个码元 4 字节（成对的代理项）的串。 */
const wide = (units: number) => "\u{1F600}".repeat(units / 2);
/** n 个码元、每个码元 3 字节的串。 */
const threeByte = (units: number) => "€".repeat(units);

function largestEnvironment() {
	const base = `http://h/${wide(2048 - 9)}`.padEnd(2048, "a");
	expect(base).toHaveLength(2048);
	const version = threeByte(128);
	return {
		sdkWheelUrl: sdkWheelUrl(base, {
			version: threeByte(255),
			filename: threeByte(255),
			sha256: "",
		} as never),
		sdkWheelSha256: "a".repeat(64),
		pypiMirror: wide(2048),
		githubReleaseMirror: wide(2048),
		packageIndexUrl: `${base}/simple/`,
		targetAgentVersion: version,
		agentBinaryUrl: agentBinaryUrl(base, { version, arch: "aarch64" } as never),
		agentBinarySha256: "b".repeat(64),
	};
}

function peer() {
	return {
		project: "p".repeat(63),
		peerKeys: Array.from({ length: 64 }, (_, i) => ({
			kid: String(i).padStart(16, "k"),
			publicKey: new Uint8Array(randomBytes(32)),
		})),
		serverTimeMs: 1_900_000_000_000n,
	};
}

/** Hello 里 running_tasks 字段占的字节数。 */
const helloBytes = (held: RunningTaskRef[]) =>
	toBinary(
		HelloSchema,
		create(HelloSchema, {
			runningTasks: held.map((t) => ({ taskId: t.taskId, attempt: t.attempt, started: t.started })),
		}),
	).byteLength;

/** 一项在 Hello 里占的字节（标签、长度、内容）。 */
const itemBytes = (task: RunningTaskRef) => helloBytes([task]);

/** 尽量装满 1 MiB：按顺序轮流取 `kinds`，直到再放一项就超过。 */
function fill(kinds: RunningTaskRef[]): RunningTaskRef[] {
	const sizes = kinds.map(itemBytes);
	const held: RunningTaskRef[] = [];
	let used = 0;
	for (let i = 0; used + (sizes[i % kinds.length] as number) <= MIB; i++) {
		held.push(kinds[i % kinds.length] as RunningTaskRef);
		used += sizes[i % kinds.length] as number;
	}
	return held;
}

const fixtures: Record<string, () => RunningTaskRef[]> = {
	最小的项: () => fill([{ taskId: "", attempt: 0, started: false }]),
	刚好跨长度档的项: () =>
		fill(
			[126, 127, 16382].map((inner) => ({
				taskId: "t".repeat(inner - 2 - (inner > 127 ? 1 : 0)),
				attempt: 0,
				started: false,
			})),
		),
	带已启动标记的项: () => fill([{ taskId: "x".repeat(10), attempt: 4_294_967_295, started: true }]),
};

describe("一条 Welcome 的字节上界", () => {
	for (const [name, makeHeld] of Object.entries(fixtures)) {
		it(`Hello 里装满${name}：编码结果不超过算式`, () => {
			const held = makeHeld();
			const hello = helloBytes(held);
			expect(hello).toBeLessThanOrEqual(MIB);
			const welcome = buildWelcome({
				dispositions: dispositionsFor(held, () => true),
				heartbeatIntervalMs: 0xffff_ffff,
				hostSnapshotIntervalMs: 0xffff_ffff,
				telemetryAcks: true,
				environment: largestEnvironment(),
				peer: peer(),
			});

			const encoded = toBinary(ServerMessageSchema, welcome).byteLength;
			const bound = 2 * hello + OTHER_FIELDS + OUTER;

			expect(encoded).toBeLessThanOrEqual(bound);
			expect(bound).toBeLessThan(AGENT_LIMIT);
			expect(encoded).toBeLessThan(AGENT_LIMIT);
			expect(fitWelcome(welcome)).toBe(welcome);
		});
	}

	it("算式不是宽到没有意义：全是最小项的夹具达到算式的 98% 以上", () => {
		const held = fixtures.最小的项?.() ?? [];
		const welcome = buildWelcome({
			dispositions: dispositionsFor(held, () => true),
			heartbeatIntervalMs: 0xffff_ffff,
			hostSnapshotIntervalMs: 0xffff_ffff,
			telemetryAcks: true,
			environment: largestEnvironment(),
			peer: peer(),
		});
		const encoded = toBinary(ServerMessageSchema, welcome).byteLength;
		expect(encoded / (2 * helloBytes(held) + OTHER_FIELDS + OUTER)).toBeGreaterThan(0.98);
	});

	it("算式里的常数合计和各项常数一致", () => {
		expect(OTHER_FIELDS).toBe(50_955);
	});
});

describe("启动时的长度检查", () => {
	const URL_2048 = `https://h.example/${"a".repeat(2048 - 18)}`;
	const names = {
		SFLY_PUBLIC_URL: "publicHttpUrl" as const,
		SFLY_PYPI_MIRROR: "pypiMirror" as const,
		SFLY_GITHUB_RELEASE_MIRROR: "githubReleaseMirror" as const,
	};

	it.each([
		["SFLY_PUBLIC_URL", URL_2048],
		["SFLY_PYPI_MIRROR", URL_2048],
		["SFLY_GITHUB_RELEASE_MIRROR", URL_2048],
		["SFLY_PYPI_MIRROR", `/${"a".repeat(2047)}`],
		["SFLY_PYPI_MIRROR", `file:///${"a".repeat(2048 - 8)}`],
		["SFLY_GITHUB_RELEASE_MIRROR", `file:///${"a".repeat(2048 - 8)}`],
	])("环境变量 %s 写 2048 个字符通过", (name, value) => {
		expect(() => readEnvSettings({ [name]: value })).not.toThrow();
	});

	it.each([
		["SFLY_PUBLIC_URL", `${URL_2048}a`],
		["SFLY_PYPI_MIRROR", `${URL_2048}a`],
		["SFLY_GITHUB_RELEASE_MIRROR", `${URL_2048}a`],
		["SFLY_PYPI_MIRROR", `/${"a".repeat(2048)}`],
		["SFLY_PYPI_MIRROR", `file:///${"a".repeat(2048 - 7)}`],
		["SFLY_GITHUB_RELEASE_MIRROR", `file:///${"a".repeat(2048 - 7)}`],
	])("环境变量 %s 写 2049 个字符失败：写变量名和上限，不回显值", (name, value) => {
		let message = "";
		try {
			readEnvSettings({ [name]: value });
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain(name);
		expect(message).toContain("2048");
		expect(message).not.toContain("aaaaaaaa");
	});

	it("程序化的选项：恰好放得下的通过，多一个的失败，只写选项名，不回显值", () => {
		for (const [env, option] of Object.entries(names)) {
			const value = env === "SFLY_PUBLIC_URL" ? URL_2048 : `/${"a".repeat(2047)}`;
			const base = { derivedPublicUrl: "http://h:65535" };
			expect(addressOptionProblems({ ...base, [option]: value })).toEqual([]);
			const problems = addressOptionProblems({ ...base, [option]: `${value}a` });
			expect(problems).toEqual([`${option} 不能超过 2048 个字符`]);
		}
	});

	it("没配对外地址时按主机名拼出来的地址也受同一个上限", () => {
		const derived = `http://${"h".repeat(2048 - 7 - 6)}:65535`;
		expect(addressOptionProblems({ derivedPublicUrl: derived })).toEqual([]);
		expect(addressOptionProblems({ derivedPublicUrl: `${derived}a` })).toEqual([
			"publicHttpUrl 不能超过 2048 个字符",
		]);
	});

	it("版本号恰好放得下的通过，多一个的失败", () => {
		const base = { derivedPublicUrl: "http://h:65535" };
		expect(addressOptionProblems({ ...base, version: "v".repeat(128) })).toEqual([]);
		expect(addressOptionProblems({ ...base, version: "v".repeat(129) })).toEqual([
			"version 不能超过 128 个字符",
		]);
	});

	it("startControlPlane 在打开任何资源之前就拒绝过长的选项", async () => {
		await expect(
			startControlPlane({
				databaseUrl: "postgres://invalid.invalid/none",
				dataDir: "/nonexistent",
				publicHttpUrl: `${URL_2048}a`,
			}),
		).rejects.toThrow("publicHttpUrl 不能超过 2048 个字符");
	});
});

describe("握手那一条消息的上限", () => {
	it("选项高于上限时在构造时抛错", async () => {
		await expect(
			startAgentGateway({
				host: "127.0.0.1",
				port: 0,
				handshakeMaxBytes: MIB + 1,
				hub: {} as never,
				authenticator: {} as never,
			}),
		).rejects.toThrow(RangeError);
	});

	it("恰好等于上限可以设", async () => {
		const gateway = await startAgentGateway({
			host: "127.0.0.1",
			port: 0,
			handshakeMaxBytes: MIB,
			hub: {} as never,
			authenticator: {} as never,
		});
		await gateway.close();
	});
});
