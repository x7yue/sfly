import { checkConnectionParts } from "@sfly/orchestration";
import type { StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { messageParts, shownParts } from "./message-parts";
import { untrustedPartsPlain } from "./untrusted-text";

// 共用包的拒绝原因、警告按段显示（#714）：成员写的名字在自己的边界上按字段表处理。

const ZWJ = "‍";

describe("共用包的句子按段显示", () => {
	it("「显示名称（节点 ID）」：括号后面的零宽连接符、名称里的制表符都在自己的边界上写出来", () => {
		const doc = {
			nodes: [
				{ id: "entry", kind: "entry", params: [] },
				{ id: `${ZWJ}a`, kind: "package", display_name: `取数\t甲`, package: "p", node: "n" },
				{ id: "b", kind: "package", package: "p", node: "n" },
				{ id: "c", kind: "package", package: "p", node: "n" },
			],
			edges: [{ from: `${ZWJ}a`, to: "b", kind: "chain" }],
		} as unknown as StoredOrchestrationDocument;
		const parts = checkConnectionParts(doc, { from: `${ZWJ}a`, to: "c", kind: "chain" }) ?? [];
		expect(untrustedPartsPlain(shownParts(parts))).toBe(
			"节点 取数⟨U+0009⟩甲（⟨U+200D⟩a） 已有出线，链不能分叉",
		);
	});

	it("没有登记各段的对象（接口返回的警告）：整句是一段", () => {
		expect(untrustedPartsPlain(messageParts({ message: "节点 x 不存在" }))).toBe("节点 x 不存在");
		expect(untrustedPartsPlain(messageParts({ reason: `${ZWJ}x` }))).toBe("⟨U+200D⟩x");
	});
});
