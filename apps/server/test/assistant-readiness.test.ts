// 助手此刻能不能用（src/sessions/assistant-readiness.ts）里开始一轮之前的检查先后。就绪状态里连不上助手服务的说明在
// assistant-connection.test.ts，模型的就绪状态在 session-model-readiness.test.ts。

import { describe, expect, it } from "vitest";
import type { ProjectId } from "../src/projects/project-id.js";
import type { AssistantClient } from "../src/sessions/assistant-client.js";
import { AssistantReadiness } from "../src/sessions/assistant-readiness.js";
import { ManualClock } from "./support/manual-clock.js";

const config = { url: new URL("http://assistant.test"), secret: "x".repeat(32) };

describe("开始一轮之前的检查", () => {
	it("先看事件流、再看工作台：事件流没连上、工作台也没登记时，挡下的原因是事件流没连上", async () => {
		const readiness = new AssistantReadiness({
			db: undefined as never,
			hub: undefined as never,
			clock: new ManualClock(new Date("2026-01-01T00:00:00.000Z")),
			setup: { configured: true, config },
			client: { health: async () => ({}) } as unknown as AssistantClient,
			workbench: { get: async () => undefined },
			exposure: { get: () => null },
			assistantConnected: () => false,
		});
		expect(await readiness.ready("default" as ProjectId)).toEqual({
			ok: false,
			status: 503,
			code: "assistant_unavailable",
			message: expect.stringContaining("事件流还没有连上"),
		});
	});
});
