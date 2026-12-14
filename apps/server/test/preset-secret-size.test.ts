// 新建、修改运行预设时就提示「用它触发会因为 secret 参数的值太大被拒绝」（#702）：预设视图（`PresetView.warnings`）带上和预检、
// 触发时同一个判断（`secretSizePreflight`、预检接口的预检和触发准入，docs/SEMANTICS.md §2.1「值集合太大时」、§6）的结果，
// 说明的可读文字和预检里的那条相同（取整到千，没有值的任何片段）。提示不阻止保存：新建、修改、复制照旧成功，触发时的拒绝也不变。
// HTTP API + 假 Agent + 真实 PostgreSQL；值都是假值，上限调小到几万个字符。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearSecretSetCache, secretLimits, secretSetCacheStats } from "../src/logs/secrets.js";
import { ApiClient } from "./support/api-client.js";
import { echo, orchestration, param, spawn } from "./support/chains.js";
import { FakeAgent } from "./support/fake-agent.js";
import { publishPackage } from "./support/package-archive.js";
import {
	copyPresetOk,
	createPresetOk,
	errorOf,
	listPresets,
	triggerWithPreset,
	updatePresetOk,
} from "./support/presets.js";
import { leakedFragments } from "./support/secret-fragments.js";
import { withSecretLimits } from "./support/secret-limits.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const LIMIT = 30_000;
const CODE = "secret_params_too_large";

/**
 * 恰好 `length` 个字符的假值（和 `secret-params-too-large.test.ts` 相同的生成器）：用说明里不会出现的字符，
 * 所有写法只有这一份；`tag` 让不同的值不同，同一个 `tag` 总是同一个值。
 */
const ALPHABET = "QWXZJKVq#%&7";
function fake(tag: string, length: number): string {
	let state = 2166136261;
	for (const c of tag) state = Math.imul(state ^ c.charCodeAt(0), 16777619) >>> 0;
	let out = "";
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		out += ALPHABET[(state >>> 16) % ALPHABET.length];
	}
	return out;
}
const secret = (name: string, extra: Record<string, unknown> = {}) =>
	param(name, { secret: true, ...extra });
/** 取整到千（向上）。 */
const up = (n: number) => Math.ceil(n / 1000) * 1000;

describe("运行预设的视图带上「用它触发会被拒绝」的提示", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;

	beforeEach(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "stub", "1.0.0", { echo: ["v"] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a", slots: 4 });
	});
	afterEach(async () => {
		await agent.disconnect();
		await cp.close();
	});

	/** 场景：secret 参数 token、普通参数 host（有默认值）。 */
	const scene = () =>
		api.orchestrationWith(
			orchestration(
				[
					[
						{
							id: "entry",
							kind: "entry",
							params: [secret("token"), param("host", { default: "h" })],
						},
						echo("e1"),
					],
				],
				[],
			),
		);
	const codes = (list: Array<{ code: string }>) => list.map((p) => p.code);

	it("引用超限密钥的预设：新建照样成功（201），响应里的提示和预检的同一条（说明里是预设名称、取整的合计和上限），没有值的任何片段", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const id = await scene();
			const bigValue = fake("preset", 40_001);
			await api.setSecret("big-token", bigValue);

			const preset = await createPresetOk(api, id, {
				name: "大的",
				params: [{ name: "token", secret_ref: "big-token" }],
			});

			expect(preset.status).toBe("ok");
			expect(codes(preset.warnings ?? [])).toEqual([CODE]);
			const [warning] = preset.warnings ?? [];
			expect(warning?.message).toContain(
				"运行预设「大的」的 secret 参数的值（其余参数用默认值）太多或太长",
			);
			expect(warning?.message).toContain(`所有写法合计约 ${up(40_001)} 个字符`);
			expect(warning?.message).toContain(`超过上限 ${LIMIT} 个字符`);
			expect(warning?.message).toContain(`参数 token（约 ${up(40_001)} 个字符）`);
			expect(leakedFragments(JSON.stringify(preset), [bigValue])).toEqual([]);

			// 和预检接口里给这个预设的那一条一字不差：同一个判断、同一段说明。
			const preflight = (
				await api.getJson<{ warnings: Array<{ code: string; message: string }> }>(
					`/orchestrations/${id}/preflight`,
				)
			).warnings.filter((w) => w.code === CODE);
			expect(preflight.map((w) => w.message)).toEqual([warning?.message]);
		});
	}, 60_000);

	it("列表里每个预设各自的提示：超限的有，不超的没有；只固定普通参数的预设没有自己的提示", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const id = await scene();
			await api.setSecret("big-token", fake("preset", 40_001));
			await api.setSecret("tiny-token", "tiny");
			const big = await createPresetOk(api, id, {
				name: "大的",
				params: [{ name: "token", secret_ref: "big-token" }],
			});
			const small = await createPresetOk(api, id, {
				name: "小的",
				params: [{ name: "token", secret_ref: "tiny-token" }],
			});
			const host = await createPresetOk(api, id, {
				name: "只有主机",
				params: [{ name: "host", value: "x" }],
			});

			const listed = await listPresets(api, id);
			const of = (presetId: string) => listed.find((p) => p.id === presetId);
			expect(codes(of(big.id)?.warnings ?? [])).toEqual([CODE]);
			expect(of(small.id)?.warnings).toEqual([]);
			expect(of(host.id)?.warnings).toEqual([]);
		});
	}, 60_000);

	it("修改：换成小的密钥后提示没了，换成大的密钥（或新建时就大）提示出现；只改名称不改变提示", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const id = await scene();
			await api.setSecret("big-token", fake("preset", 40_001));
			await api.setSecret("tiny-token", "tiny");
			const preset = await createPresetOk(api, id, {
				name: "要改的",
				params: [{ name: "token", secret_ref: "tiny-token" }],
			});
			expect(preset.warnings).toEqual([]);

			const bigger = await updatePresetOk(api, id, preset.id, {
				params: [{ name: "token", secret_ref: "big-token" }],
			});
			expect(codes(bigger.warnings ?? [])).toEqual([CODE]);

			// 只改名称：参数不变，提示照旧
			const renamed = await updatePresetOk(api, id, preset.id, { name: "改过名的" });
			expect(codes(renamed.warnings ?? [])).toEqual([CODE]);

			const smaller = await updatePresetOk(api, id, preset.id, {
				params: [{ name: "token", secret_ref: "tiny-token" }],
			});
			expect(smaller.warnings).toEqual([]);
		});
	}, 60_000);

	it("复制：副本带同样的提示（参数和源预设相同）", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const id = await scene();
			await api.setSecret("big-token", fake("preset", 40_001));
			const preset = await createPresetOk(api, id, {
				name: "原来的",
				params: [{ name: "token", secret_ref: "big-token" }],
			});
			const copy = await copyPresetOk(api, id, preset.id, "副本");
			expect(codes(copy.warnings ?? [])).toEqual([CODE]);
			expect(copy.warnings?.[0]?.message).toContain("运行预设「副本」");
		});
	}, 60_000);

	it("保存不被拦：超限的预设照样能新建、修改、复制（和原来一样的状态码），用普通方式（不给这个预设）触发也照常", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const id = await scene();
			await api.setSecret("big-token", fake("preset", 40_001));
			const preset = await createPresetOk(api, id, {
				name: "大的",
				params: [{ name: "token", secret_ref: "big-token" }],
			});
			expect(codes(preset.warnings ?? [])).toEqual([CODE]);
			const updated = await updatePresetOk(api, id, preset.id, { description: "还是大的" });
			expect(codes(updated.warnings ?? [])).toEqual([CODE]);
			const copy = await copyPresetOk(api, id, preset.id, "大的副本");
			expect(codes(copy.warnings ?? [])).toEqual([CODE]);

			// 不用这个预设、触发时给小的值：照常触发
			const plain = await api.trigger(id, { token: fake("plain", 500) });
			expect(plain.status, await plain.clone().text()).toBe(201);
		});
	}, 60_000);

	it("用它触发时的拒绝不变：还是 400 invalid_params、details 里是 secret_params_too_large，没有产生运行", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const id = await scene();
			await api.setSecret("big-token", fake("preset", 40_001));
			const preset = await createPresetOk(api, id, {
				name: "大的",
				params: [{ name: "token", secret_ref: "big-token" }],
			});

			const res = await triggerWithPreset(api, id, preset.id);
			expect(res.status, await res.clone().text()).toBe(400);
			const error = await errorOf(res);
			expect(error.code).toBe("invalid_params");
			expect(codes(error.details as Array<{ code: string }>)).toEqual([CODE]);
			expect(error.message).toContain(`所有写法合计约 ${up(40_001)} 个字符`);
			expect(await api.getJson<{ runs: unknown[] }>(`/orchestrations/${id}/runs`)).toEqual({
				runs: [],
			});
		});
	}, 60_000);

	it("预设固定的值经映射成了子流程的 secret 参数、合计超限：提示照样有（和预检里给这个预设的警告一致）", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const id = await api.orchestrationWith(
				orchestration(
					[
						[
							{ id: "entry", kind: "entry", params: [param("host", { default: "h" })] },
							spawn("spawn", { token: "${{ params.host }}" }),
						],
						[
							{ id: "sub", kind: "subflow_entry", name: "汇报", params: [secret("token")] },
							echo("s1"),
						],
					],
					[["spawn", "sub"]],
				),
			);
			const preset = await createPresetOk(api, id, {
				name: "大主机",
				params: [{ name: "host", value: fake("host", 40_001) }],
			});
			await createPresetOk(api, id, { name: "小主机", params: [{ name: "host", value: "x" }] });

			expect(codes(preset.warnings ?? [])).toEqual([CODE]);
			const listed = await listPresets(api, id);
			const byName = new Map(listed.map((p) => [p.name, codes(p.warnings ?? [])]));
			expect(byName.get("大主机")).toEqual([CODE]);
			expect(byName.get("小主机")).toEqual([]);
		});
	}, 60_000);

	it("预设算出来的 secret 值和默认值完全相同（只固定普通参数、默认值引用的密钥太大）：提示挂在默认值那一条上，和预检一样", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const bigDefault = fake("default", 40_001);
			await api.setSecret("default-token", bigDefault);
			const id = await api.orchestrationWith(
				orchestration(
					[
						[
							{
								id: "entry",
								kind: "entry",
								params: [
									secret("token", { secret_ref: "default-token" }),
									param("host", { default: "h" }),
								],
							},
							echo("e1"),
						],
					],
					[],
				),
			);
			const onlyHost = await createPresetOk(api, id, {
				name: "只有主机",
				params: [{ name: "host", value: "x" }],
			});

			expect(codes(onlyHost.warnings ?? [])).toEqual([CODE]);
			// 默认值那一条的说明：不是「运行预设「只有主机」…」，是场景默认值的那一句
			expect(onlyHost.warnings?.[0]?.message).toContain(
				"场景里 secret 参数的默认值太多或太长，照默认值触发会被拒绝",
			);
			expect(leakedFragments(JSON.stringify(onlyHost), [bigDefault])).toEqual([]);

			const preflight = (
				await api.getJson<{ warnings: Array<{ code: string; message: string }> }>(
					`/orchestrations/${id}/preflight`,
				)
			).warnings.filter((w) => w.code === CODE);
			expect(preflight.map((w) => w.message)).toEqual([onlyHost.warnings?.[0]?.message]);
		});
	}, 60_000);

	it("算提示不建打码用的自动机，也不往运行共用的值集合缓存里放东西（列表、新建都一样）", async () => {
		await withSecretLimits({ automatonChars: LIMIT }, async () => {
			const id = await scene();
			await api.setSecret("big-token", fake("preset", 40_001));
			await api.setSecret("tiny-token", fake("tiny", 1_000));
			await createPresetOk(api, id, {
				name: "大的",
				params: [{ name: "token", secret_ref: "big-token" }],
			});
			await createPresetOk(api, id, {
				name: "小的",
				params: [{ name: "token", secret_ref: "tiny-token" }],
			});
			clearSecretSetCache();
			await listPresets(api, id);
			expect(secretSetCacheStats()).toEqual({ entries: 0, bytes: 0 });
			// 上限没被改过：还是刚才设定的那个
			expect(secretLimits.automatonChars).toBe(LIMIT);
		});
	}, 60_000);
});
