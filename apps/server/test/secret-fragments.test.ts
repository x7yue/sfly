// 打码测试的片段检查（#884）：响应里的 UUID 碰巧含有 secret 的片段时不误报，真留下的片段照样报、带前后文。
import { SECRET_MASK } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { leakedFragments } from "./support/secret-fragments.js";

const SECRET = "ZEBRA-secret-token-0123456789";
/** 含 `-012`、`0123`、`6789` 的任务 ID（UUID）。 */
const TASK_ID = "9a1f6789-0123-4b5c-8d9e-0f1a2b3c4d5e";
const body = JSON.stringify({
	task_id: TASK_ID,
	started_at: "2026-11-29T01:23:45.678Z",
	actions: [{ name: `key=${SECRET_MASK}` }],
});

describe("打码测试的片段检查", () => {
	it("响应里的任务 ID 含有 secret 的片段：旧写法误报，共用的判断不报", () => {
		const old = Array.from({ length: SECRET.length - 3 }, (_, i) => SECRET.slice(i, i + 4));
		expect(old.filter((piece) => body.includes(piece))).toEqual(["-012", "0123", "6789"]);
		expect(leakedFragments(body, [SECRET])).toEqual([]);
	});

	it("真留下的半截照样报出来，写明片段和前后文", () => {
		const cut = JSON.stringify({ task_id: TASK_ID, name: `key=${SECRET.slice(0, 9)}` });
		const hits = leakedFragments(cut, [SECRET]);
		expect(hits.map((hit) => hit.split(" ")[0])).toEqual(
			["ZEBR", "EBRA", "BRA-", "RA-s", "A-se", "-sec"].map((piece) => JSON.stringify(piece)),
		);
		expect(hits[0]).toContain(`"name":"key=ZEBRA-sec"`);
	});
});
