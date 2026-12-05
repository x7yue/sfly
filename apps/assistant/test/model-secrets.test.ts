// 模型文件里 `apiKey`、`headers` 位置的值按值打码（#751）：解析和取值（对照 pi 自己的解析）、日志的表、prepareLaunch 的一次读取。
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	modelEnvRefs,
	modelSecretValues,
	parseConfigTemplate,
	resolveConfigTemplate,
} from "../src/models.js";
import { Redactor } from "../src/redact.js";
import type { Session } from "../src/session-state.js";

// 对 `node:fs` 的读取计数：prepareLaunch 里模型文件被读了几次、有没有走 copyFileSync。
const reads = vi.hoisted(() => ({
	onRead: undefined as undefined | ((path: string) => void),
	copies: 0,
}));
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
			const result = actual.readFileSync(...args);
			if (typeof args[0] === "string") reads.onRead?.(args[0]);
			return result;
		}) as typeof actual.readFileSync,
		copyFileSync: ((...args: Parameters<typeof actual.copyFileSync>) => {
			reads.copies += 1;
			return actual.copyFileSync(...args);
		}) as typeof actual.copyFileSync,
	};
});

const { LogRedaction } = await import("../src/log-redaction.js");
const { piPackage, prepareLaunch } = await import("../src/launch.js");

const scratch: string[] = [];
const tempDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "sfly-model-secrets-"));
	scratch.push(dir);
	return dir;
};
afterEach(() => {
	reads.onRead = undefined;
	reads.copies = 0;
	for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 一个提供方的模型文件。 */
const file = (provider: Record<string, unknown>): string =>
	JSON.stringify({ providers: { p: { models: [{ id: "m" }], ...provider } } });

// ---------------------------------------------------------------------------
// 解析：对照 pi 自己的 resolve-config-value
// ---------------------------------------------------------------------------

/** pi 包的目录（从命令行入口往上找 package.json）。 */
function piDir(): string {
	let dir = dirname(piPackage().cli);
	while (!existsSync(join(dir, "package.json"))) {
		if (dirname(dir) === dir) throw new Error("找不到 pi 的 package.json");
		dir = dirname(dir);
	}
	return dir;
}

interface PiResolve {
	resolveConfigValue(config: string, env?: Record<string, string>): string | undefined;
	getConfigValueEnvVarNames(config: string): string[];
}

/** 读 pi 包里的解析实现：版本不是 1.6.0 或文件不在时明确失败（升级 pi 时回头核对期望）。 */
async function piResolve(): Promise<PiResolve> {
	const dir = piDir();
	const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
		version: string;
	};
	if (manifest.version !== "1.6.0") {
		expect.fail(
			`pi 的版本是 ${manifest.version}，期望的解析对照是按 1.6.0 写的：升级 pi 时一起核对`,
		);
	}
	const path = join(dir, "dist", "core", "resolve-config-value.js");
	if (!existsSync(path)) expect.fail("pi 包里没有 dist/core/resolve-config-value.js");
	return (await import(pathToFileURL(path).href)) as PiResolve;
}

/** 固定种子的随机数。 */
function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const ENV: Record<string, string> = {
	K: "sk-xxx",
	A: "alpha",
	B: "beta",
	X: "ex",
	Y: "why",
	Z: "zed",
	x: "lx",
	y: "ly",
	z: "lz",
	EMPTY: "",
};

describe("解析模板：和 pi 一致", () => {
	// pi 在自己的环境没有值时回头读 `process.env`：把对照用到的名字在这个测试进程里清掉。
	beforeEach(() => {
		for (const name of [...Object.keys(ENV), "_", "UNSET", "bad name"]) vi.stubEnv(name, undefined);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	const CORPUS = [
		"plain",
		"pa$$word-1234",
		"$$",
		"$!",
		"$!x",
		"a$!b",
		"$K",
		"${K}",
		"${K}suffix",
		"$Ksuffix",
		"Bearer $K",
		"Bearer ${K}",
		"${bad name}",
		"${}",
		"${1x}",
		"${K",
		"${K}${A}",
		"x${",
		"cost$",
		"$",
		"$1x",
		"$ K",
		"$UNSET",
		"${UNSET}",
		"pre-$UNSET-post",
		"$EMPTY",
		"a$EMPTY",
		"$A$B",
		"$A-$B",
		"$$A",
		"$$$A",
		"$$${A}",
		"${A}}",
		"{$A}",
		"é$A",
	];

	it("语料逐条：解析出的值和 pi 的 resolveConfigValue 一样，引用的变量名也一样", async () => {
		const pi = await piResolve();
		for (const value of CORPUS) {
			const ours = resolveConfigTemplate(parseConfigTemplate(value), ENV);
			expect(ours, JSON.stringify(value)).toBe(pi.resolveConfigValue(value, ENV));
			const names = [
				...new Set(parseConfigTemplate(value).flatMap((part) => ("env" in part ? [part.env] : []))),
			];
			expect(names, JSON.stringify(value)).toEqual(pi.getConfigValueEnvVarNames(value));
		}
	});

	it("固定种子的随机串一千条：同上", async () => {
		const pi = await piResolve();
		const next = seeded(751);
		const alphabet = [..."$!{}XYZxyz_01 -"];
		for (let i = 0; i < 1000; i += 1) {
			const length = Math.floor(next() * 14);
			let value = "";
			for (let j = 0; j < length; j += 1) value += alphabet[Math.floor(next() * alphabet.length)];
			if (value.startsWith("!")) continue;
			const ours = resolveConfigTemplate(parseConfigTemplate(value), ENV);
			expect(ours, JSON.stringify(value)).toBe(pi.resolveConfigValue(value, ENV));
		}
	});

	it("`modelEnvRefs` 找出的变量名和 pi 的一样", async () => {
		const pi = await piResolve();
		for (const value of CORPUS) {
			const refs = modelEnvRefs(file({ apiKey: value, headers: { "X-H": value } }));
			expect(refs.names, JSON.stringify(value)).toEqual(
				[...pi.getConfigValueEnvVarNames(value)].sort(),
			);
		}
	});

	it("变量没有值（没设、空串）时整个值解析不出来；只认环境里自有的键", () => {
		expect(resolveConfigTemplate(parseConfigTemplate("a$UNSET"), ENV)).toBeUndefined();
		expect(resolveConfigTemplate(parseConfigTemplate("a$EMPTY"), ENV)).toBeUndefined();
		const inherited = Object.create({ K: "from-prototype" }) as NodeJS.ProcessEnv;
		expect(resolveConfigTemplate(parseConfigTemplate("$K"), inherited)).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// 取值：两张表
// ---------------------------------------------------------------------------

describe("modelSecretValues：取哪些值", () => {
	const both = (values: { log: string[]; session: string[] }) => [values.log, values.session];

	it("`apiKey` 里没有引用的字面值（含 `$$`）：按解析出的完整值登记", () => {
		const values = modelSecretValues(file({ apiKey: "pa$$word-1234" }), {});
		for (const table of both(values)) expect(table).toContain("pa$word-1234");
		for (const table of both(values)) expect(table).not.toContain("pa$$word-1234");
	});

	it("`Bearer $K`：引用的变量的值、拼好的完整值、空白后面的凭据部分都登记", () => {
		const values = modelSecretValues(file({ apiKey: "Bearer $K" }), { K: "sk-xxx" });
		for (const table of both(values)) {
			expect(table).toEqual(expect.arrayContaining(["sk-xxx", "Bearer sk-xxx"]));
		}
	});

	it("认证头整个放进环境变量（含方案前缀）：完整值和凭据部分都登记", () => {
		const values = modelSecretValues(file({ headers: { Authorization: "$AUTH" } }), {
			AUTH: "Bearer sk-xxx",
		});
		for (const table of both(values)) {
			expect(table).toEqual(expect.arrayContaining(["Bearer sk-xxx", "sk-xxx"]));
		}
	});

	it("`apiKey` 引用的变量没有值：不登记；`!` 开头的命令：不登记也不抛错", () => {
		expect(modelSecretValues(file({ apiKey: "$GONE" }), {})).toEqual({ log: [], session: [] });
		expect(modelSecretValues(file({ apiKey: "$GONE" }), { GONE: "" })).toEqual({
			log: [],
			session: [],
		});
		expect(modelSecretValues(file({ apiKey: "!echo $K" }), { K: "sk-xxx" })).toEqual({
			log: [],
			session: [],
		});
		expect(modelSecretValues(file({ headers: { "x-api-key": "!cmd" } }), { K: "sk-xxx" })).toEqual({
			log: [],
			session: [],
		});
	});

	it("引用的变量在拼出整串时有一个没有值：整串不登记，另一个有值的引用仍登记", () => {
		const values = modelSecretValues(file({ apiKey: "$A-$GONE" }), { A: "alpha-value" });
		for (const table of both(values)) expect(table).toEqual(["alpha-value"]);
	});

	it("认不出的 JSON、没有 providers：空", () => {
		expect(modelSecretValues("{不是 JSON", { K: "sk-xxx" })).toEqual({ log: [], session: [] });
		expect(modelSecretValues("{}", { K: "sk-xxx" })).toEqual({ log: [], session: [] });
	});

	it("模型那一层的 `apiKey`、`headers` 和提供方那一层一样处理", () => {
		const text = JSON.stringify({
			providers: {
				p: {
					models: [{ id: "m", apiKey: "$MK", headers: { "x-api-key": "$MH" } }],
				},
			},
		});
		const values = modelSecretValues(text, { MK: "model-level-key", MH: "model-header" });
		for (const table of both(values)) {
			expect(table).toEqual(expect.arrayContaining(["model-level-key", "model-header"]));
		}
	});

	it("`baseUrl` 等别的位置里的引用：不登记", () => {
		const values = modelSecretValues(file({ baseUrl: "http://$GW_HOST/v1", apiKey: "k" }), {
			GW_HOST: "gateway-host",
		});
		for (const table of both(values)) expect(table).not.toContain("gateway-host");
	});

	it("只认助手服务环境里自有的键（不读原型上的）", () => {
		const text = file({ apiKey: "$toString", headers: { "x-api-key": "$constructor" } });
		expect(modelSecretValues(text, {})).toEqual({ log: [], session: [] });
	});

	it("助手服务自己的配置（`SFLY_ASSISTANT_` 开头）：日志的表有，会话的表没有", () => {
		const values = modelSecretValues(file({ apiKey: "$SFLY_ASSISTANT_SECRET" }), {
			SFLY_ASSISTANT_SECRET: "shared-secret-value",
		});
		expect(values.log).toContain("shared-secret-value");
		expect(values.session).not.toContain("shared-secret-value");
	});
});

describe("modelSecretValues：哪些值要登记到哪张表", () => {
	const has = (values: { log: string[]; session: string[] }, value: string) => [
		values.log.includes(value),
		values.session.includes(value),
	];

	it("凭据位置（`apiKey`、名字像凭据的 header）：短值也登记，两张表都有", () => {
		expect(has(modelSecretValues(file({ apiKey: "abcdefg" }), {}), "abcdefg")).toEqual([
			true,
			true,
		]);
		expect(
			has(modelSecretValues(file({ apiKey: "$SHORT" }), { SHORT: "abcdefg" }), "abcdefg"),
		).toEqual([true, true]);
		expect(
			has(
				modelSecretValues(file({ headers: { "X-Api-Key": "$SHORT" } }), { SHORT: "abcdefg" }),
				"abcdefg",
			),
		).toEqual([true, true]);
	});

	it("名字像凭据的 header：每个关键词都认，不分大小写", () => {
		for (const name of [
			"Authorization",
			"X-API-KEY",
			"x-token",
			"X-Secret",
			"x-passwd",
			"X-Credential-Id",
			"Cookie",
			"x-signature",
		]) {
			const values = modelSecretValues(file({ headers: { [name]: "$V" } }), { V: "s3cr3t" });
			expect(has(values, "s3cr3t"), name).toEqual([true, true]);
		}
	});

	it("普通 header 引用的值：两张表各收哪些", () => {
		const env = { REGION: "us", FIVE: "abcde", TEAM: "platform-infra" };
		const values = modelSecretValues(
			file({ headers: { "x-region": "$REGION", "x-five": "$FIVE", "x-team": "$TEAM" } }),
			env,
		);
		expect(has(values, "us")).toEqual([true, false]);
		expect(has(values, "abcde")).toEqual([true, false]);
		expect(has(values, "platform-infra")).toEqual([true, true]);
	});

	it("会话的表按字符数算：非 ASCII 值", () => {
		const seven = "😀".repeat(7);
		const eight = "😀".repeat(8);
		const values = modelSecretValues(file({ headers: { "x-a": "$S", "x-b": "$E" } }), {
			S: seven,
			E: eight,
		});
		expect(has(values, seven)).toEqual([true, false]);
		expect(has(values, eight)).toEqual([true, true]);
	});

	it("同一个值放在 `apiKey` 里：两张表都有", () => {
		expect(has(modelSecretValues(file({ apiKey: "$FIVE" }), { FIVE: "abcde" }), "abcde")).toEqual([
			true,
			true,
		]);
	});

	it("普通 header 的字面值：两张表都没有；引用才登记", () => {
		const literal = modelSecretValues(file({ headers: { "x-team": "platform-infra" } }), {});
		expect(literal).toEqual({ log: [], session: [] });
		const custom = modelSecretValues(
			file({ headers: { "x-custom-thing": "literal-secret-value" } }),
			{},
		);
		expect(custom).toEqual({ log: [], session: [] });
		const referenced = modelSecretValues(file({ headers: { "x-custom-thing": "$SECRETVAL" } }), {
			SECRETVAL: "referenced-secret",
		});
		expect(has(referenced, "referenced-secret")).toEqual([true, true]);
	});

	it("凭据位置的字面值带空白时，空白后面的部分也登记", () => {
		const values = modelSecretValues(
			file({ headers: { Authorization: "Bearer sk-lit-0123456789" } }),
			{},
		);
		expect(has(values, "Bearer sk-lit-0123456789")).toEqual([true, true]);
		expect(has(values, "sk-lit-0123456789")).toEqual([true, true]);
	});
});

// ---------------------------------------------------------------------------
// 日志的表
// ---------------------------------------------------------------------------

describe("LogRedaction：日志的表跟着模型文件走", () => {
	const session = (): Session => ({ redactor: new Redactor() }) as unknown as Session;
	const setup = (text: string, hostEnv: NodeJS.ProcessEnv) => {
		const dir = tempDir();
		const modelsFile = join(dir, "models.json");
		writeFileSync(modelsFile, text);
		const logs: string[] = [];
		const table = new LogRedaction({ modelsFile, hostEnv, log: (m) => logs.push(m) });
		return { table, modelsFile, logs };
	};

	it("文件里引用的变量的值打码；文件改了之后新引用的值也打码，之前的仍打码（只增不减）", () => {
		const env = { KA: "key-aaaa-1111", KB: "key-bbbb-2222" };
		const { table, modelsFile } = setup(file({ apiKey: "$KA" }), env);
		const s = session();
		expect(table.forLog(s, "got key-aaaa-1111 and key-bbbb-2222")).toBe(
			"got ****** and key-bbbb-2222",
		);
		writeFileSync(modelsFile, file({ apiKey: "$KB" }));
		expect(table.forLog(s, "got key-aaaa-1111 and key-bbbb-2222")).toBe("got ****** and ******");
	});

	it("文件读不了（没了）：已经登记的值照样打码", () => {
		const { table, modelsFile } = setup(file({ apiKey: "$KA" }), { KA: "key-aaaa-1111" });
		const s = session();
		expect(table.forLog(s, "x key-aaaa-1111")).toBe("x ******");
		rmSync(modelsFile);
		expect(table.forLog(s, "x key-aaaa-1111")).toBe("x ******");
	});

	it("这个会话自己的 secret 环境变量的值也打码；形状（Authorization、地址里的凭据）照旧", () => {
		const { table } = setup(file({ apiKey: "$KA" }), { KA: "key-aaaa-1111" });
		const s = session();
		s.redactor.add(["tok-session-value"]);
		const out = table.forLog(
			s,
			"t=tok-session-value k=key-aaaa-1111 Authorization: Bearer abc.def",
		);
		expect(out).not.toContain("tok-session-value");
		expect(out).not.toContain("key-aaaa-1111");
		expect(out).not.toContain("abc.def");
	});

	it("`observeModelValues`：不读文件，直接登记交给它的值", () => {
		const { table } = setup("{}", {});
		const s = session();
		table.observeModelValues(["observed-value-1"]);
		expect(table.forLog(s, "a observed-value-1 b")).toBe("a ****** b");
	});

	it("登记时出错：记一行（只有错误类型，没有值），之后原文不写进日志，之后的登记也不抛", () => {
		const { table, logs } = setup(file({ apiKey: "$KA" }), { KA: "key-aaaa-1111" });
		const s = session();
		const add = vi.spyOn(Redactor.prototype, "add").mockImplementation(() => {
			throw new TypeError("坏了 key-aaaa-1111");
		});
		try {
			const text = table.forLog(s, "upstream said key-aaaa-1111");
			expect(text).not.toContain("key-aaaa-1111");
			expect(text).not.toContain("upstream said");
			expect(text).toContain("原文没有写进日志");
			expect(logs).toHaveLength(1);
			expect(logs[0]).toContain("TypeError");
			expect(logs[0]).not.toContain("key-aaaa-1111");
			expect(() => table.observeModelValues(["other-value-1"])).not.toThrow();
			expect(table.forLog(s, "again")).toContain("原文没有写进日志");
			expect(logs).toHaveLength(1);
		} finally {
			add.mockRestore();
		}
	});
});

// ---------------------------------------------------------------------------
// prepareLaunch：模型文件只读一次
// ---------------------------------------------------------------------------

describe("prepareLaunch：用同一份模型文件", () => {
	const launchWith = (modelsFile: string, hostEnv: NodeJS.ProcessEnv, dir: string) =>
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
		});

	it("文件被读一次：复制给 pi 的、引用的变量、要打码的值都来自这一次读到的内容", () => {
		const dir = tempDir();
		mkdirSync(join(dir, "data"), { recursive: true });
		const modelsFile = join(dir, "models.json");
		const before = file({ apiKey: "$KA" });
		const after = file({ apiKey: "$KB" });
		writeFileSync(modelsFile, before);
		let count = 0;
		reads.onRead = (path) => {
			if (path !== modelsFile) return;
			count += 1;
			// 第一次读完之后文件被换掉：再读一次的话会读到换掉之后的内容。
			if (count === 1) writeFileSync(modelsFile, after);
		};
		const launch = launchWith(modelsFile, { KA: "key-aaaa-1111", KB: "key-bbbb-2222" }, dir);
		reads.onRead = undefined;
		expect(count).toBe(1);
		expect(reads.copies).toBe(0);
		expect(readFileSync(join(launch.agentDir, "models.json"), "utf8")).toBe(before);
		expect(launch.modelSecrets.log).toContain("key-aaaa-1111");
		expect(launch.modelSecrets.log).not.toContain("key-bbbb-2222");
		expect(launch.modelSecrets.session).toContain("key-aaaa-1111");
		expect(launch.modelSecrets.session).not.toContain("key-bbbb-2222");
		expect(launch.env.KA).toBe("key-aaaa-1111");
		expect(launch.env.KB).toBeUndefined();
	});

	it("写给 pi 的那份只有属主能读写（0600），内容和原文件逐字节一样", () => {
		const dir = tempDir();
		const modelsFile = join(dir, "models.json");
		const bytes = Buffer.concat([Buffer.from(file({ apiKey: "$KA" })), Buffer.from([0x0a, 0xff])]);
		writeFileSync(modelsFile, bytes, { mode: 0o644 });
		const launch = launchWith(modelsFile, { KA: "key-aaaa-1111" }, dir);
		const copy = join(launch.agentDir, "models.json");
		expect(statSync(copy).mode & 0o777).toBe(0o600);
		expect(readFileSync(copy).equals(bytes)).toBe(true);
	});

	it("`launch.modelSecrets` 和对同一份文本、同一份环境直接取值的结果一样", () => {
		const dir = tempDir();
		const modelsFile = join(dir, "models.json");
		const text = file({ apiKey: "Bearer $KA", headers: { "x-team": "$TEAM" } });
		writeFileSync(modelsFile, text);
		const env = {
			KA: "key-aaaa-1111",
			TEAM: "platform-infra",
			SFLY_ASSISTANT_SECRET: "s".repeat(32),
		};
		const launch = launchWith(modelsFile, env, dir);
		expect(launch.modelSecrets).toEqual(modelSecretValues(text, env));
	});
});
