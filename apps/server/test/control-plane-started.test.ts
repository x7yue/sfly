import { describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { controlPlaneStarted } from "./support/control-plane-started.js";

const line = (version: string) =>
	`sfly control plane ${version}: http http://127.0.0.1:8080, grpc http://127.0.0.1:50051`;

describe("控制面启动行的匹配正则", () => {
	it.each([
		"0.5.0",
		"0.6.0+beta.1",
		"0.7.0+beta.12",
		"1.2.3+local.build",
	])("把版本号当字面量：%s 的启动行能匹配", (version) => {
		const match = controlPlaneStarted(version).exec(line(version));
		expect(match?.slice(1)).toEqual(["http://127.0.0.1:8080", "http://127.0.0.1:50051"]);
	});

	it("版本号里的正则元字符（+、. 等）不是通配：别的版本不会被当成同一个", () => {
		// 没转义时 `+` 是量词：`0.6.0+beta.1` 会匹配 `0.6.0beta.1` 和 `0.6.0betabeta.1`。
		expect(controlPlaneStarted("0.6.0+beta.1").test(line("0.6.0beta.1"))).toBe(false);
		expect(controlPlaneStarted("0.6.0+beta.1").test(line("0.6.00beta.1"))).toBe(false);
		expect(controlPlaneStarted("0.6.0+beta.1").test(line("0.6.0-beta.1"))).toBe(false);
		expect(controlPlaneStarted("0.6.0+beta.1").test(line("0.6.0+beta.2"))).toBe(false);
		expect(controlPlaneStarted("0.6.0+beta.1").test(line("0X6.0+beta.1"))).toBe(false);
	});

	it("只匹配整行，前后多出字符的不算", () => {
		const started = controlPlaneStarted("0.6.0+beta.1");
		expect(started.test(`前缀 ${line("0.6.0+beta.1")}`)).toBe(false);
		expect(started.test(`${line("0.6.0+beta.1")} 后缀`)).toBe(false);
	});

	it("当前仓库的版本号（含测试版的 +beta.N）也能匹配启动行", () => {
		const match = controlPlaneStarted(packageJson.version).exec(line(packageJson.version));
		expect(match?.[1]).toBe("http://127.0.0.1:8080");
		expect(match?.[2]).toBe("http://127.0.0.1:50051");
	});
});
