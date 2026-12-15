// 假 Agent 的握手被拒之后重试（#1358）：控制面的认证名额满了不排队、直接回「控制面暂时繁忙」，
// 真实 Agent 会退避重连，`FakeAgent.connect` 照做；别的错误不重试。
import { Code, ConnectError } from "@connectrpc/connect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HANDSHAKE_BUSY_MESSAGE } from "../src/db/engine-waits.js";
import { BUSY_REFUSAL_HEADER } from "../src/gateway/handshake-request.js";
import { eventually } from "./support/eventually.js";
import { FakeAgent, HANDSHAKE_RETRY } from "./support/fake-agent.js";
import { setup } from "./support/handshake-harness.js";

/** 数 `connectRaw` 被调用几次：每次调用就是一次握手（重试一次就多一次），不靠时间猜。 */
const countHandshakes = () => {
	const attempts: number[] = [];
	const original = FakeAgent.connectRaw.bind(FakeAgent);
	vi.spyOn(FakeAgent, "connectRaw").mockImplementation((...args) => {
		attempts.push(Date.now());
		return original(...args);
	});
	return attempts;
};

const busyRefusals = (refusals: Array<{ reason: string }>) =>
	refusals.filter((r) => r.reason === "auth_slots_full");

describe("假 Agent 的握手重试", () => {
	let current: ReturnType<typeof setup> | undefined;
	const use = (made: ReturnType<typeof setup>) => {
		current = made;
		return made;
	};
	afterEach(async () => {
		await current?.close();
		current = undefined;
		vi.restoreAllMocks();
	});

	it("被拒之后退避重试：退避期间放开名额就连上", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		const handshakes = countHandshakes();
		// 占住唯一的认证名额：之后进来的握手都被拒，不排队。
		const busy = t.slots.gate.place();
		expect(busy).toBeDefined();
		// `preparing`：收到 Welcome 就返回，不做握手之外的事（这里是测试用的网关，不是完整的控制面）。
		const connecting = FakeAgent.connect(
			t.url,
			{ name: "retry-a", token: "tok" },
			{ preparing: true },
		);
		// 前两次都被拒（重试至少发生了两次），再放开名额。
		await eventually(() => expect(busyRefusals(t.refusals).length).toBeGreaterThanOrEqual(2));
		busy?.settle();
		const agent = await connecting;
		// 每次握手要么被拒一次、要么连上：重试次数 = 被拒次数（最后那次连上了）。
		expect(busyRefusals(t.refusals).length).toBeGreaterThanOrEqual(2);
		expect(handshakes.length).toBe(t.refusals.length + 1);
		expect(agent.name).toBe("retry-a");
		expect(t.online).toHaveLength(1);
	});

	it("一直被拒：重试用完就报原来那个繁忙错误", async () => {
		const t = use(setup({ slots: 1, reservedSmall: 0 }));
		await t.start();
		const handshakes = countHandshakes();
		const busy = t.slots.gate.place();
		const started = Date.now();
		const error = await FakeAgent.connect(t.url, { name: "retry-b", token: "tok" }).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(ConnectError);
		expect((error as ConnectError).code).toBe(Code.Unavailable);
		expect((error as ConnectError).rawMessage).toBe(HANDSHAKE_BUSY_MESSAGE);
		// 报出来的还是被拒时那个带拒绝原因的错误：控制面把原因写在 trailer 里。
		expect((error as ConnectError).metadata.get(BUSY_REFUSAL_HEADER)).toBe("auth_slots_full");
		// 次数和总时长都有上限：名义等待 25+50+100+200+400+500×4 = 2.75 秒，抖动只会更短。
		expect(handshakes.length).toBe(HANDSHAKE_RETRY.attempts);
		expect(t.refusals).toHaveLength(HANDSHAKE_RETRY.attempts);
		expect(Date.now() - started).toBeLessThanOrEqual(4000);
		busy?.settle();
	});

	it("不是繁忙的错误不重试：凭据不对只握手一次", async () => {
		const t = use(setup({}));
		await t.start();
		const handshakes = countHandshakes();
		const error = await FakeAgent.connect(t.url, { name: "bad-token", token: "reject-1" }).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(ConnectError);
		expect((error as ConnectError).code).toBe(Code.Unauthenticated);
		expect(handshakes).toHaveLength(1);
		expect(t.refusals).toEqual([]);
	});

	it("没被拒时默认行为不变：只握手一次", async () => {
		const t = use(setup({}));
		await t.start();
		const handshakes = countHandshakes();
		const agent = await FakeAgent.connect(
			t.url,
			{ name: "plain", token: "tok" },
			{ preparing: true },
		);
		expect(handshakes).toHaveLength(1);
		expect(t.refusals).toEqual([]);
		expect(t.online).toHaveLength(1);
		expect(agent.name).toBe("plain");
	});
});
