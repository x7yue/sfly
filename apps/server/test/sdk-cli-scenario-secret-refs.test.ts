// sfly scenario 的 secret 参数默认值引用项目密钥（#503）：pull / push / check / create / copy → 控制面。
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { ManualClock } from "./support/manual-clock.js";
import { publishPackage } from "./support/package-archive.js";
import { registerAgents } from "./support/registered-agents.js";
import { sfly } from "./support/sfly-cli.js";
import { paramsOf, storedDocument } from "./support/stored-document.js";
import { makeTempDir } from "./support/temp-dir.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SAVED_AT = "2026-03-04T05:06:07.000Z";

const entry = { id: "entry", kind: "entry", params: [], position: { x: 40, y: 40 } };

const demoNode = (id: string, extra: Record<string, unknown> = {}) => ({
	id,
	kind: "package",
	package: "demo",
	node: "echo",
	...extra,
});

/** 只有入口、一个包节点的文档：没有任何保存警告。 */
const echoDocument = (agent = "agent-a") => ({
	default_agent: agent,
	nodes: [entry, demoNode("pause", { position: { x: 300, y: 90 } })],
	edges: [{ from: "entry", to: "pause", kind: "chain" }],
	packages: { demo: "1.0.0" },
});

interface ScenarioFile {
	scenario: string;
	base_version: number;
	document: {
		default_agent?: string;
		nodes: { id: string; kind: string; position?: { x: number; y: number } }[];
		edges: { from: string; to: string; kind: string }[];
	};
}

type EntryParams = { params: Record<string, unknown>[] };
const entryOf = (document: ScenarioFile["document"]) => document.nodes[0] as unknown as EntryParams;

describe("sfly scenario：secret 参数的默认值引用项目密钥 → 控制面", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let cliVersion: string;
	let dir: string;
	const clock = new ManualClock(SAVED_AT);
	let fileCount = 0;

	const cli = (...args: string[]) => sfly([...args, "--server", cp.httpUrl]);
	const newFile = () => join(dir, `scenario-${++fileCount}.json`);
	const readScenarioFile = async (file: string) =>
		JSON.parse(await readFile(file, "utf8")) as ScenarioFile;
	const writeScenarioFile = (file: string, content: unknown) =>
		writeFile(file, JSON.stringify(content, null, 2));

	const createScenario = async (name: string, document?: unknown): Promise<string> => {
		const res = await api.post("/projects/default/orchestrations", { name });
		const { id } = (await res.json()) as { id: string };
		if (document) await api.saveVersion(id, document);
		clock.advance(1000);
		return id;
	};
	const detail = (id: string) =>
		api.getJson<{ name: string; description: string; head_version: number }>(
			`/orchestrations/${id}`,
		);

	/** pull 到一个新文件，返回文件路径。 */
	const pull = async (ref: string, ...extra: string[]): Promise<string> => {
		const file = newFile();
		const result = await cli("scenario", "pull", ref, "-o", file, ...extra);
		expect(result.code, result.stderr).toBe(0);
		return file;
	};

	beforeAll(async () => {
		cliVersion = (await sfly(["--version"])).stdout.trim().replace(/^sfly /, "");
		cp = await startTestControlPlane({ clock, version: cliVersion });
		api = new ApiClient(cp);
		await publishPackage(cp, "demo", "1.0.0", { echo: ["v"] });
		await registerAgents(cp.database.url, ["agent-a", "agent-b", "agent-c"]);
		dir = await makeTempDir("sfly-scenario-secret-refs-");
	}, 120_000);

	afterAll(async () => {
		await cp?.close();
		await rm(dir, { recursive: true, force: true });
	});

	describe("secret 参数的默认值引用项目密钥（#503）", () => {
		const SECRET = "test-secret-value";
		/** 入口有一个 secret 参数（默认值引用项目密钥）和一个普通参数的文档。 */
		const withSecret = (ref = "cli-token") => ({
			...echoDocument(),
			nodes: [
				{
					...entry,
					params: [
						{ name: "token", type: "string", secret: true, secret_ref: ref },
						{ name: "region", type: "string", default: "cn-east" },
					],
				},
				...echoDocument().nodes.slice(1),
			],
		});
		beforeAll(async () => {
			await api.setSecret("cli-token", SECRET);
			await api.setSecret("cli-token-b", "test-secret-other");
		});

		it("pull 得到的文件里 secret 参数是 secret_ref，没有 default 和值；普通参数的默认值照旧", async () => {
			const id = await createScenario("secret-拉取", withSecret());
			const file = newFile();
			const result = await cli("scenario", "pull", id, "-o", file);
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout + result.stderr).not.toContain(SECRET);
			const text = await readFile(file, "utf8");
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain("******");
			const content = await readScenarioFile(file);
			const [token, region] = entryOf(content.document).params;
			expect(token).toMatchObject({ name: "token", secret: true, secret_ref: "cli-token" });
			expect(token).not.toHaveProperty("default");
			expect(region).toMatchObject({ name: "region", secret: false, default: "cn-east" });
		});

		it("pull 之后不改动直接 push：照常保存，没有警告，版本里仍是 secret_ref", async () => {
			const id = await createScenario("secret-原样推送", withSecret());
			const file = await pull(id);
			const result = await cli("scenario", "push", file);
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout + result.stderr).not.toContain(SECRET);
			expect(result.stdout).not.toContain("警告");
			expect(paramsOf(await storedDocument(cp, id, 2))[0]).toMatchObject({
				secret_ref: "cli-token",
			});
			expect(await readFile(file, "utf8")).not.toContain(SECRET);
			expect((await readScenarioFile(file)).base_version).toBe(2);
			// 接着改别的字段再 push：照常保存。
			const edited = await readScenarioFile(file);
			edited.document.default_agent = "another";
			await writeScenarioFile(file, edited);
			expect((await cli("scenario", "push", file)).code).toBe(0);
			expect(paramsOf(await storedDocument(cp, id, 3))[0]).toMatchObject({
				secret_ref: "cli-token",
			});
		});

		it("把 secret_ref 改成另一个密钥再 push：存的是新的密钥名", async () => {
			const id = await createScenario("secret-换密钥", withSecret());
			const file = await pull(id);
			const edited = await readScenarioFile(file);
			const [token] = entryOf(edited.document).params;
			if (token) token.secret_ref = "cli-token-b";
			await writeScenarioFile(file, edited);
			const result = await cli("scenario", "push", file);
			expect(result.code, result.stderr).toBe(0);
			expect(paramsOf(await storedDocument(cp, id, 2))[0]).toMatchObject({
				secret_ref: "cli-token-b",
			});
		});

		it("--version 拉旧版本再 push：以旧版本里引用的密钥为起点保存", async () => {
			const id = await createScenario("secret-旧版本", withSecret("cli-token"));
			await api.saveVersion(id, withSecret("cli-token-b"));
			const file = await pull(id, "--version", "1");
			expect((await readScenarioFile(file)).base_version).toBe(2);
			expect((await cli("scenario", "push", file)).code).toBe(0);
			expect(paramsOf(await storedDocument(cp, id, 3))[0]).toMatchObject({
				secret_ref: "cli-token",
			});
		});

		it("引用项目里没有的密钥：照常保存，警告写明是哪个参数", async () => {
			const id = await createScenario("secret-没有这个密钥", withSecret());
			const file = await pull(id);
			const edited = await readScenarioFile(file);
			const [token] = entryOf(edited.document).params;
			if (token) token.secret_ref = "cli-token-missing";
			await writeScenarioFile(file, edited);
			const result = await cli("scenario", "push", file, "--json");
			expect(result.code, result.stderr).toBe(0);
			const { warnings } = JSON.parse(result.stdout) as { warnings: Array<{ code: string }> };
			expect(warnings).toMatchObject([{ code: "secret_ref_unknown", node_id: "entry" }]);
		});

		it("secret 参数写了 default：控制面拒绝，写明哪个参数、怎么改，没有产生版本，文件不变", async () => {
			const id = await createScenario("secret-写了默认值", withSecret());
			const file = await pull(id);
			const edited = await readScenarioFile(file);
			const [token] = entryOf(edited.document).params;
			if (token) {
				token.secret_ref = undefined;
				token.default = SECRET;
			}
			await writeScenarioFile(file, edited);
			const before = await readFile(file, "utf8");
			const result = await cli("scenario", "push", file);
			expect(result.code).toBe(2);
			expect(result.stderr).toContain("没有保存");
			expect(result.stderr).toContain("节点 entry 的参数 token");
			expect(result.stderr).toContain("secret_ref");
			expect(result.stderr).not.toContain(SECRET);
			expect(await readFile(file, "utf8")).toBe(before);
			expect((await detail(id)).head_version).toBe(1);
			const json = await cli("scenario", "push", file, "--json");
			expect(JSON.parse(json.stderr).error.code).toBe("secret_param_default");
		});

		it("普通参数写了 secret_ref：控制面拒绝，写明怎么改", async () => {
			const id = await createScenario("secret-普通参数引用", withSecret());
			const file = await pull(id);
			const edited = await readScenarioFile(file);
			const [, region] = entryOf(edited.document).params;
			if (region) region.secret_ref = "cli-token";
			await writeScenarioFile(file, edited);
			const result = await cli("scenario", "push", file);
			expect(result.code).toBe(2);
			expect(result.stderr).toContain("节点 entry 的参数 region");
			expect(result.stderr).toContain("普通参数不能写 secret_ref");
			expect((await detail(id)).head_version).toBe(1);
		});

		it("check 也翻译同一条错误；create --from 带着 secret_ref 的文件可以新建", async () => {
			const source = await createScenario("secret-新建来源", withSecret());
			const file = await pull(source);
			const created = await cli("scenario", "create", "--name", "secret-新建副本", "--from", file);
			expect(created.code, created.stderr).toBe(0);

			const bad = await pull(source);
			const edited = await readScenarioFile(bad);
			const [token] = entryOf(edited.document).params;
			if (token) {
				token.secret_ref = undefined;
				token.default = SECRET;
			}
			await writeScenarioFile(bad, edited);
			const checked = await cli("scenario", "check", bad);
			expect(checked.code).toBe(2);
			expect(checked.stderr).toContain("节点 entry 的参数 token");
			expect(checked.stderr).toContain("secret_ref");
			expect(checked.stderr).not.toContain(SECRET);
		});

		it("create --from 的文件里 secret 参数写了 default：保存第一个版本失败，写明怎么改", async () => {
			const source = await createScenario("secret-新建默认值来源", withSecret());
			const file = await pull(source);
			const edited = await readScenarioFile(file);
			const [token] = entryOf(edited.document).params;
			if (token) {
				token.secret_ref = undefined;
				token.default = SECRET;
			}
			await writeScenarioFile(file, edited);
			const result = await cli("scenario", "create", "--name", "secret-新建被拒", "--from", file);
			expect(result.code).toBe(2);
			expect(result.stderr).toContain("保存第一个版本失败");
			expect(result.stderr).toContain("secret_ref");
			expect(result.stderr).not.toContain(SECRET);
		});

		it("copy：secret_ref 跟着复制；show 和 versions 的输出里没有密钥的值", async () => {
			const source = await createScenario("secret-复制来源", withSecret());
			const copied = await cli("scenario", "copy", source, "--name", "secret-复制副本", "--json");
			expect(copied.code, copied.stderr).toBe(0);
			const { id } = JSON.parse(copied.stdout) as { id: string };
			expect(paramsOf(await storedDocument(cp, id, 1))[0]).toMatchObject({
				secret_ref: "cli-token",
			});
			const copyFile = await pull(id);
			expect(await readFile(copyFile, "utf8")).not.toContain(SECRET);

			for (const args of [
				["scenario", "show", source],
				["scenario", "show", source, "--json"],
				["scenario", "versions", source],
				["scenario", "list"],
			]) {
				const result = await cli(...args);
				expect(result.code, result.stderr).toBe(0);
				expect(result.stdout + result.stderr, args.join(" ")).not.toContain(SECRET);
			}
			const shown = await cli("scenario", "show", source);
			expect(shown.stdout).toContain("密钥 cli-token");
		});

		describe("create --from 保存第一个版本被拒之后，照提示改文件再 push", () => {
			const withDefault = async (file: string) => {
				const content = await readScenarioFile(file);
				const [token] = entryOf(content.document).params;
				if (token) {
					token.secret_ref = undefined;
					token.default = SECRET;
				}
				return content;
			};
			const fixDefault = (content: ScenarioFile) => {
				const [token] = entryOf(content.document).params;
				if (token) {
					token.default = undefined;
					token.secret_ref = "cli-token";
				}
			};

			it("用 pull 出来的文件：提示要把 base_version 改成 0，只改 scenario 会版本冲突", async () => {
				const source = await createScenario("secret-恢复-pull", withSecret());
				const file = await pull(source);
				await writeScenarioFile(file, await withDefault(file));
				const created = await cli("scenario", "create", "--name", "secret-恢复-新", "--from", file);
				expect(created.code).toBe(2);
				expect(created.stderr).toContain("base_version 改成 0");
				const id = (await cli("scenario", "list", "--json", "--search", "secret-恢复-新")).stdout;
				const newId = (JSON.parse(id) as { id: string }[])[0]?.id ?? "";
				expect(newId).not.toBe("");
				expect(created.stderr).toContain(`scenario 改成 ${newId}`);

				// 只改 scenario、不改 base_version（旧提示的做法）：文件里还是旧场景的版本号。
				const content = await readScenarioFile(file);
				fixDefault(content);
				await writeScenarioFile(file, { ...content, scenario: newId });
				const stale = await cli("scenario", "push", file);
				expect(stale.code).toBe(2);
				expect(stale.stderr).toContain("你的文件基于版本 1");

				// 照提示改：scenario 和 base_version 都改。
				await writeScenarioFile(file, { ...content, scenario: newId, base_version: 0 });
				const pushed = await cli("scenario", "push", file);
				expect(pushed.code, pushed.stderr).toBe(0);
				expect((await detail(newId)).head_version).toBe(1);
			});

			it("用只有 document 的文件：提示要加上 base_version: 0，加上后可以 push", async () => {
				const source = await createScenario("secret-恢复-文档来源", withSecret());
				const file = await pull(source);
				const { document } = await withDefault(file);
				await writeScenarioFile(file, { document });
				const created = await cli(
					"scenario",
					"create",
					"--name",
					"secret-恢复-文档",
					"--from",
					file,
				);
				expect(created.code).toBe(2);
				expect(created.stderr).toContain("文件里没有 base_version 就加上");
				const listing = await cli("scenario", "list", "--json", "--search", "secret-恢复-文档");
				const newId = (JSON.parse(listing.stdout) as { id: string }[])[0]?.id ?? "";
				expect(newId).not.toBe("");

				const content = { document } as unknown as ScenarioFile;
				fixDefault(content);
				// 没有 scenario、base_version：push 读不了文件。
				await writeScenarioFile(file, content);
				expect((await cli("scenario", "push", file)).code).toBe(2);
				await writeScenarioFile(file, {
					scenario: newId,
					base_version: 0,
					document: content.document,
				});
				const pushed = await cli("scenario", "push", file);
				expect(pushed.code, pushed.stderr).toBe(0);
				expect((await detail(newId)).head_version).toBe(1);
			});
		});
	});
});
