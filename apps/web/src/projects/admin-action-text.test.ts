import { describe, expect, it } from "vitest";
import { untrustedPartsPlain } from "#/lib/untrusted-text";
import {
	actionOutcome,
	memberRoleText,
	outcomeText,
	resourceKindLabel,
	resourceNameField,
	viaParts,
} from "./admin-action-text";

describe("平台管理员的操作记录的说法", () => {
	it("结果：2xx、3xx 做成了，4xx 被拒绝，没有状态码和 5xx 都是结果未知", () => {
		expect([201, 204, 302, 400, 404, 409, 500, 503, null].map(actionOutcome)).toEqual([
			"done",
			"done",
			"done",
			"refused",
			"refused",
			"refused",
			"unknown",
			"unknown",
			"unknown",
		]);
		expect(outcomeText(201)).toBe("做成了（201）");
		expect(outcomeText(409)).toBe("被拒绝（409）");
		expect(outcomeText(500)).toBe("结果未知（500）");
		expect(outcomeText(null)).toBe("结果未知");
	});

	it("当时的角色、经哪个凭据、资源类别", () => {
		expect(memberRoleText(null)).toBe("不是成员");
		expect(memberRoleText("read_only")).toBe("只读（角色不够）");
		expect(untrustedPartsPlain(viaParts(null))).toBe("控制台登录");
		expect(untrustedPartsPlain(viaParts("巡检脚本"))).toBe("令牌「巡检脚本」");
		// 令牌名是人写的：在自己的边界上按单行处理，改变方向的字符写出来，影响不到后面的「」」。
		const hostile = untrustedPartsPlain(viaParts("巡检\u202Egpj.exe"));
		expect(hostile).not.toContain("\u202E");
		expect(hostile).toContain("U+202E");
		expect(hostile.endsWith("」")).toBe(true);
		expect(resourceNameField("feishu_bot")).toBe("feishu_bot.name");
		expect(resourceNameField("package")).toBe("package.name");
		expect(resourceNameField("scenario")).toBeUndefined();
		expect(resourceKindLabel("scenario")).toBe("场景");
		expect(resourceKindLabel("member")).toBe("成员");
		expect(resourceKindLabel("something_new")).toBe("something_new");
	});
});
