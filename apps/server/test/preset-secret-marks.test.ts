// 运行预设里按 secret 存下的值带着标记（#893，ADR 0033）：之后声明怎么改（改成普通参数、删掉、删掉后以普通参数重新出现），复制预设、
// 复制场景、在副本里改声明，这个值都按 secret 对待：预设列表和预检里是掩码，触发时请求里给它任何值都拒绝、报错不回显，运行里按值打码。
// 人的凭据和（勾选了「联调时可以使用项目密钥」的）会话令牌各跑一遍。值都是明显的假值。
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 编排引用语法就是 ${{ ... }}，不是模板字符串
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { echo, orchestration, param } from "./support/chains.js";
import { TestAccounts } from "./support/credentials.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import { withSecretLimits } from "./support/secret-limits.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const SECRET = "fake-preset-secret-5e2a9c";

/** 入口参数 host（普通）和 token（`token` 给出它的声明；不给是删掉了它）；a 打印 token。 */
const scenario = (token?: Record<string, unknown>) =>
	orchestration(
		[
			[
				{
					id: "entry",
					kind: "entry",
					params: [param("host"), ...(token ? [param("token", token)] : [])],
				},
				echo("a", { text: "${{ params.host }}", other: token ? "${{ params.token }}" : "" }),
			],
		],
		[],
	);

describe("预设里的 secret 值带着标记", () => {
	let cp: TestControlPlane;
	let accounts: TestAccounts;
	let agent: FakeAgent;
	let personal: string;
	let sessionToken: string;

	const send = (token: string, method: string, path: string, body?: unknown) =>
		cp.fetch(path, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const json = async <T>(res: Response, status: number): Promise<T> => {
		expect(res.status, await res.clone().text()).toBe(status);
		return (await res.json()) as T;
	};
	let version = 0;
	const save = async (token: string, id: string, document: unknown) => {
		const head = await json<{ version: number }>(
			await send(token, "GET", `/orchestrations/${id}/preflight`),
			200,
		);
		version = head.version;
		await json(
			await send(token, "POST", `/orchestrations/${id}/versions`, {
				base_version: version,
				document,
			}),
			201,
		);
	};
	const presetsOf = async (token: string, id: string) =>
		(
			await json<{ presets: { id: string; name: string }[] }>(
				await send(token, "GET", `/orchestrations/${id}/presets`),
				200,
			)
		).presets;

	/** 四个出口都不给原值：预设列表、预检、触发时请求里给相同的值（拒绝，报错不回显）、用预设触发之后的运行视图。 */
	const expectHidden = async (token: string, id: string, what: string) => {
		const masked = { name: "token", secret: true, keepable: true, value: "******" };
		const list = await send(token, "GET", `/orchestrations/${id}/presets`);
		const listed = await json<{ presets: { params: unknown[] }[] }>(list.clone(), 200);
		expect(listed.presets[0]?.params, `${what}：预设列表`).toContainEqual(masked);
		expect(await list.text(), `${what}：预设列表`).not.toContain(SECRET);
		const preflight = await send(token, "GET", `/orchestrations/${id}/preflight`);
		const checked = await json<{ presets: { params: unknown[] }[] }>(preflight.clone(), 200);
		expect(checked.presets[0]?.params, `${what}：预检`).toContainEqual(masked);
		expect(await preflight.text(), `${what}：预检`).not.toContain(SECRET);
		const [preset] = await presetsOf(token, id);
		if (!preset) throw new Error(`${what}：没有预设`);
		for (const guess of [SECRET, "a-guess"]) {
			const locked = await send(token, "POST", `/orchestrations/${id}/runs`, {
				preset: preset.id,
				params: { token: guess },
			});
			const text = await locked.text();
			expect(locked.status, `${what}：请求里给 token（${guess}）`).toBe(400);
			expect(text).toContain("preset_param_locked");
			expect(text).not.toContain(SECRET);
		}
		const run = await json<{ id: string }>(
			await send(token, "POST", `/orchestrations/${id}/runs`, { preset: preset.id, params: {} }),
			201,
		);
		await agent.nextAssign();
		const view = await send(token, "GET", `/runs/${run.id}`);
		const viewed = await json<{ params: Record<string, unknown> }>(view.clone(), 200);
		expect(viewed.params.token, `${what}：运行视图`).toBe("******");
		expect(await view.text(), `${what}：运行视图`).not.toContain(SECRET);
	};

	beforeEach(async () => {
		cp = await startTestControlPlane();
		accounts = new TestAccounts(cp.database.url);
		const alice = await accounts.user("alice");
		await accounts.member("default", alice, "editor");
		personal = await accounts.personalToken(alice);
		// 会话勾选了「联调时可以使用项目密钥」：这里只看标记（预设的值照常用，读的出口都不给原值）；没勾选时这次触发不用预设里按 secret
		// 对待的值（#497），见 session-secrets.test.ts。
		const session = await accounts.session(alice, "default");
		sessionToken = await accounts.sessionTokenIn(session, alice, "default");
		const allowed = await send(personal, "PATCH", `/sessions/${session}`, {
			use_project_secrets: true,
		});
		expect(allowed.status, await allowed.text()).toBe(200);
		await publishPackage(cp, "stub", "1.0.0", {
			echo: ["out"],
			need: { outputs: [], inputs: { properties: { n: { type: "number" } }, required: ["n"] } },
		});
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 8 });
		// 会话触发的运行只能派发到勾选了的 Agent（#495）。
		await accounts.grantAgent(session, "agent-a");
	});
	afterEach(async () => {
		await agent.disconnect();
		await accounts.close();
		await cp.close();
	});

	for (const who of ["人的凭据", "会话令牌"] as const) {
		it(`${who}：复制场景、副本里把 secret 参数改成普通 / 删掉 / 以普通参数重新出现、复制预设、再复制场景，每一步都读不到原值`, async () => {
			const actor = who === "人的凭据" ? personal : sessionToken;
			const { id: source } = await json<{ id: string }>(
				await send(personal, "POST", "/projects/default/orchestrations", { name: "源场景" }),
				201,
			);
			await save(personal, source, scenario({ secret: true }));
			await json(
				await send(personal, "POST", `/orchestrations/${source}/presets`, {
					name: "存着 secret 值",
					params: [
						{ name: "host", value: "h-1" },
						{ name: "token", value: SECRET },
					],
				}),
				201,
			);
			const { id: copy } = await json<{ id: string }>(
				await send(actor, "POST", `/orchestrations/${source}/copy`, { name: "副本" }),
				201,
			);
			await expectHidden(actor, copy, "复制之后");

			await save(actor, copy, scenario({}));
			await expectHidden(actor, copy, "改成普通参数");

			await save(actor, copy, scenario());
			const removed = await send(actor, "GET", `/orchestrations/${copy}/presets`);
			const removedList = await json<{ presets: { params: unknown[] }[] }>(removed.clone(), 200);
			expect(removedList.presets[0]?.params, "删掉之后：预设列表").toContainEqual({
				name: "token",
				secret: true,
				keepable: false,
				value: "******",
			});
			expect(await removed.text(), "删掉之后：预设列表").not.toContain(SECRET);

			await save(actor, copy, scenario({}));
			await expectHidden(actor, copy, "以普通参数重新出现");

			const [preset] = await presetsOf(actor, copy);
			await json(
				await send(actor, "POST", `/orchestrations/${copy}/presets/${preset?.id}/copy`, {
					name: "预设的副本",
				}),
				201,
			);
			const listed = await send(actor, "GET", `/orchestrations/${copy}/presets`);
			const copiedList = await json<{ presets: { name: string; params: unknown[] }[] }>(
				listed.clone(),
				200,
			);
			for (const p of copiedList.presets) {
				expect(p.params, `复制预设之后：${p.name}`).toContainEqual(
					expect.objectContaining({ name: "token", secret: true, value: "******" }),
				);
			}
			expect(await listed.text(), "复制预设之后").not.toContain(SECRET);

			const { id: again } = await json<{ id: string }>(
				await send(actor, "POST", `/orchestrations/${copy}/copy`, { name: "副本的副本" }),
				201,
			);
			await expectHidden(actor, again, "再复制场景");
		});
	}
	it("标记跟着值：声明改成普通之后 keep 沿用原值、照样打码；给了新值按现在的声明定，新值是普通的就照常显示", async () => {
		const { id } = await json<{ id: string }>(
			await send(personal, "POST", "/projects/default/orchestrations", { name: "场景" }),
			201,
		);
		await save(personal, id, scenario({ secret: true }));
		const preset = await json<{ id: string }>(
			await send(personal, "POST", `/orchestrations/${id}/presets`, {
				name: "p",
				params: [
					{ name: "host", value: "h-1" },
					{ name: "token", value: SECRET },
				],
			}),
			201,
		);
		await save(personal, id, scenario({}));
		const kept = await json<{ params: { name: string; secret: boolean; value: unknown }[] }>(
			await send(personal, "PATCH", `/orchestrations/${id}/presets/${preset.id}`, {
				params: [
					{ name: "host", value: "h-1" },
					{ name: "token", keep: true },
				],
			}),
			200,
		);
		expect(kept.params).toEqual([
			{ name: "host", secret: false, keepable: false, value: "h-1" },
			{ name: "token", secret: true, keepable: true, value: "******" },
		]);
		const replaced = await json<{ params: { name: string; secret: boolean; value: unknown }[] }>(
			await send(personal, "PATCH", `/orchestrations/${id}/presets/${preset.id}`, {
				params: [
					{ name: "host", value: "h-1" },
					{ name: "token", value: "plain-now" },
				],
			}),
			200,
		);
		expect(replaced.params).toEqual([
			{ name: "host", secret: false, keepable: false, value: "h-1" },
			{ name: "token", secret: false, keepable: false, value: "plain-now" },
		]);
	});
	/** 场景：token 先是 secret 的、存进预设，之后的版本把它改成普通参数（`document` 是改完之后的文档）。 */
	const downgraded = async (value: unknown, document: unknown) => {
		const { id } = await json<{ id: string }>(
			await send(personal, "POST", "/projects/default/orchestrations", {
				name: `场景 ${Math.random()}`,
			}),
			201,
		);
		await save(personal, id, scenario({ secret: true, type: "json" }));
		const preset = await json<{ id: string }>(
			await send(personal, "POST", `/orchestrations/${id}/presets`, {
				name: "存着 secret 值",
				params: [{ name: "token", value }],
			}),
			201,
		);
		await save(personal, id, document);
		return { id, preset: preset.id };
	};

	it("触发时的检查不回显带标记的值：输入类型对不上的说明里是掩码", async () => {
		const { id, preset } = await downgraded(SECRET, {
			...orchestration(
				[
					[
						{ id: "entry", kind: "entry", params: [param("token", { type: "json" })] },
						{
							id: "c",
							kind: "package",
							package: "stub",
							node: "need",
							inputs: { n: "${{ params.token }}" },
						},
					],
				],
				[],
			),
		});
		const refused = await send(personal, "POST", `/orchestrations/${id}/runs`, {
			preset,
			params: {},
		});
		const text = await refused.text();
		expect(refused.status, text).toBe(400);
		expect(text).toContain("param_input_type_mismatch");
		expect(text).toContain("******");
		expect(text).not.toContain(SECRET);
	});

	it("大小检查算上带标记的值：场景里已经没有 secret 声明，预设里带标记的值超限时预检警告、用这个预设触发被拒，来源写明是哪个参数", async () => {
		await withSecretLimits({ automatonChars: 64 }, async () => {
			const { id, preset } = await downgraded(
				`${SECRET}-${"x".repeat(200)}`,
				scenario({ type: "json" }),
			);
			const preflight = await json<{ warnings: { code: string; message: string }[] }>(
				await send(personal, "GET", `/orchestrations/${id}/preflight`),
				200,
			);
			const tooLarge = preflight.warnings.filter((w) => w.code === "secret_params_too_large");
			expect(tooLarge).toHaveLength(1);
			expect(tooLarge[0]?.message).toContain("参数 token");
			expect(JSON.stringify(preflight)).not.toContain(SECRET);
			const refused = await send(personal, "POST", `/orchestrations/${id}/runs`, {
				preset,
				params: {},
			});
			const text = await refused.text();
			expect(refused.status, text).toBe(400);
			const { error } = JSON.parse(text) as {
				error: { details: { code: string; message: string }[] };
			};
			expect(error.details.map((p) => p.code)).toEqual(["secret_params_too_large"]);
			expect(error.details[0]?.message).toContain("参数 token");
			expect(text).not.toContain(SECRET);
		});
	});
	it("keepable 和修改时的检查是同一个判断：视图里每个参数，keepable 为真当且仅当提交 keep 被接受", async () => {
		const entry = (params: Array<Record<string, unknown>>) =>
			orchestration([[{ id: "entry", kind: "entry", params }, echo("a")]], []);
		const { id } = await json<{ id: string }>(
			await send(personal, "POST", "/projects/default/orchestrations", { name: "keepable" }),
			201,
		);
		await save(
			personal,
			id,
			entry([
				param("token", { secret: true }),
				param("marked", { secret: true }),
				param("gone", { secret: true }),
				param("mismatch", { secret: true }),
				param("plain"),
			]),
		);
		const preset = await json<{ id: string }>(
			await send(personal, "POST", `/orchestrations/${id}/presets`, {
				name: "全都有",
				params: ["token", "marked", "gone", "mismatch", "plain"].map((name) => ({
					name,
					value: `${name}-v`,
				})),
			}),
			201,
		);
		// 新版本：marked 改成普通参数，gone 删掉，mismatch 改成数字。
		await save(
			personal,
			id,
			entry([
				param("token", { secret: true }),
				param("marked"),
				param("mismatch", { type: "number", secret: true }),
				param("plain"),
			]),
		);
		const views = (await presetsOf(personal, id)) as unknown as {
			id: string;
			params: { name: string; keepable: boolean }[];
		}[];
		const params = views.find((v) => v.id === preset.id)?.params ?? [];
		expect(Object.fromEntries(params.map((p) => [p.name, p.keepable]))).toEqual({
			token: true,
			marked: true,
			gone: false,
			mismatch: false,
			plain: false,
		});
		for (const p of params) {
			const copy = await json<{ id: string }>(
				await send(personal, "POST", `/orchestrations/${id}/presets/${preset.id}/copy`, {
					name: `沿用 ${p.name}`,
				}),
				201,
			);
			const res = await send(personal, "PATCH", `/orchestrations/${id}/presets/${copy.id}`, {
				params: [{ name: p.name, keep: true }],
			});
			expect(res.status === 200, `${p.name}：${await res.text()}`).toBe(p.keepable);
		}
	});
});
