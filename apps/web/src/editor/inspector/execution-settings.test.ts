import { NODE_RETRIES_MAX } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { SETTINGS, settingBoundError } from "./execution-settings";

describe("执行设置的取值范围", () => {
	const retries = SETTINGS.find((s) => s.key === "retries");

	it("重试次数有上限，和保存时的检查是同一个数", () => {
		expect(retries).toMatchObject({ min: 0, max: NODE_RETRIES_MAX });
	});

	it("超过上限的输入给出提示，上限本身和以内的没有提示", () => {
		expect(settingBoundError(retries ?? {}, NODE_RETRIES_MAX + 1)).toBe(
			`不能超过 ${NODE_RETRIES_MAX}`,
		);
		expect(settingBoundError(retries ?? {}, NODE_RETRIES_MAX)).toBeUndefined();
		expect(settingBoundError(retries ?? {}, 0)).toBeUndefined();
	});

	it("超时类的提示带单位", () => {
		const timeout = SETTINGS.find((s) => s.key === "timeout");
		expect(settingBoundError(timeout ?? {}, 4_294_967_296)).toBe("不能超过 4294967295（秒）");
	});
});
