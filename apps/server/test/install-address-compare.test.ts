// 安装脚本里控制面地址的比较。
import { rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addressCases } from "./support/install-address-cases.js";
import { availableShells, runAddressCases } from "./support/install-address-function.js";
import { makeTempDir } from "./support/temp-dir.js";

describe("控制面地址的比较", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await makeTempDir("sfly-address-");
	});
	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	const shells = availableShells();
	it("至少有一个 shell 可以运行", () => {
		expect(shells.length).toBeGreaterThan(0);
	});

	describe.each(shells)("$name", (shell) => {
		it("成对用例的结果都符合预期，比较过程没有标准输出和标准错误", async () => {
			const cases = addressCases({ python: true });
			expect(cases).toHaveLength(523);
			expect(await runAddressCases(shell, cases, { python: true, dir })).toEqual([]);
		});

		it("没有 python3：整类 IPv6 按不同比较，其余用例不变", async () => {
			const cases = addressCases({ python: false });
			expect(cases).toHaveLength(512);
			expect(await runAddressCases(shell, cases, { python: false, dir })).toEqual([]);
		});
	});
});
