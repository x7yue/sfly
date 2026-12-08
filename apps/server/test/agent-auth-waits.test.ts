import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAuthenticator } from "../src/agents/agent-auth.js";
import { AuthBorrowGate } from "../src/db/auth-gate.js";
import type { AuthTransactionOptions } from "../src/db/auth-transaction.js";
import { DEFAULT_AUTH_WAITS } from "../src/db/auth-transaction.js";
import type { Db } from "../src/db/database.js";

const received: AuthTransactionOptions[] = [];

vi.mock("../src/db/auth-transaction.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/db/auth-transaction.js")>();
	return {
		...actual,
		authTransaction: vi.fn(async (_db: unknown, options: AuthTransactionOptions) => {
			received.push(options);
			return { ok: false, code: "unauthenticated", message: "x" };
		}),
	};
});

describe("认证实际使用的等待设置", () => {
	beforeEach(() => {
		received.length = 0;
	});
	const authenticator = () =>
		new AgentAuthenticator({ db: {} as Db, clock: { now: () => new Date() } as never });

	it("不指定时使用默认的等待设置", async () => {
		await authenticator().authenticate("t", "a", {
			gate: new AuthBorrowGate(1),
			deadline: performance.now() + 1000,
		});
		expect(received).toHaveLength(1);
		expect(received[0]?.borrowMs).toBe(DEFAULT_AUTH_WAITS.borrowMs);
		expect(received[0]?.statementMs).toBe(DEFAULT_AUTH_WAITS.statementMs);
	});

	it("指定了就按指定的", async () => {
		await authenticator().authenticate("t", "a", {
			gate: new AuthBorrowGate(1),
			deadline: performance.now() + 1000,
			waits: { borrowMs: 11, statementMs: 22 },
		});
		expect(received[0]?.borrowMs).toBe(11);
		expect(received[0]?.statementMs).toBe(22);
	});
});
