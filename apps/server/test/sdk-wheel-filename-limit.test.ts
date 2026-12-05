import { beforeEach, describe, expect, it, vi } from "vitest";

const names = vi.hoisted(() => ({ current: [] as string[] }));

vi.mock("node:fs/promises", async (original) => ({
	...(await original<typeof import("node:fs/promises")>()),
	readdir: async () => names.current,
	readFile: async () => Buffer.from("wheel"),
}));

const { loadSdkWheels } = await import("../src/sdk/sdk-wheels.js");

const wheelName = (version: string) => `sfly-${version}-py3-none-any.whl`;
const versionOfLength = (filenameLength: number) =>
	`1.0${"0".repeat(filenameLength - wheelName("1.0").length)}`;

describe("SDK wheel：文件名长度上限（文件系统允许更长的文件名时）", () => {
	beforeEach(() => {
		names.current = [];
	});

	it("文件名过长的跳过并报告长度，其余照常列出", async () => {
		const kept = wheelName(versionOfLength(255));
		const skipped = wheelName(versionOfLength(256));
		expect(kept).toHaveLength(255);
		expect(skipped).toHaveLength(256);
		names.current = [kept, skipped, wheelName("2.0.0")];
		const reported: number[] = [];

		const wheels = await loadSdkWheels("/wheels", (length) => reported.push(length));

		expect(wheels.map((w) => w.version).sort()).toEqual([versionOfLength(255), "2.0.0"].sort());
		expect(reported).toEqual([256]);
	});

	it("没有给报告函数时同样跳过，不抛错", async () => {
		names.current = [wheelName(versionOfLength(300))];
		expect(await loadSdkWheels("/wheels")).toEqual([]);
	});

	it("不是 wheel 命名的文件不受影响，也不报告", async () => {
		names.current = ["notes.txt", `${"a".repeat(300)}.txt`];
		const reported: number[] = [];
		expect(await loadSdkWheels("/wheels", (length) => reported.push(length))).toEqual([]);
		expect(reported).toEqual([]);
	});
});
