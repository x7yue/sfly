import { NODE_RETRIES_MAX } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { SETTINGS, settingBoundError } from "./execution-settings";

describe("执行设置", () => {
	const retries = SETTINGS.find((s) => s.key === "retries");

	it("执行设置：重试次数的取值", () => {
		expect(retries).toMatchObject({ min: 0, max: NODE_RETRIES_MAX });
	});

	it("执行设置：重试次数的提示", () => {
		expect(settingBoundError(retries ?? {}, NODE_RETRIES_MAX + 1)).toBe(
			`不能超过 ${NODE_RETRIES_MAX}`,
		);
		expect(settingBoundError(retries ?? {}, NODE_RETRIES_MAX)).toBeUndefined();
		expect(settingBoundError(retries ?? {}, 0)).toBeUndefined();
	});

	it("执行设置：超时的提示", () => {
		const timeout = SETTINGS.find((s) => s.key === "timeout");
		expect(settingBoundError(timeout ?? {}, 4_294_967_296)).toBe("不能超过 4294967295（秒）");
	});
});
