// 运行期间的内存余量（#1371）：解析 /proc/meminfo、汇总采样、报告里的那一行事实。纯逻辑，不启动进程。
import { describe, expect, it } from "vitest";
import { memoryLine, readMeminfo, summarizeSamples } from "../perf/host.js";

/** 容器里 /proc/meminfo 的样子（只留用得到的行）。 */
const MEMINFO = `MemTotal:        8123456 kB
MemFree:          132000 kB
MemAvailable:     132000 kB
Buffers:           10444 kB
Cached:           210000 kB
SwapTotal:       5120000 kB
SwapFree:         700000 kB
`;

describe("解析 /proc/meminfo", () => {
	it("按 kB（1024 字节）换算总量、可用内存与 swap", () => {
		expect(readMeminfo(MEMINFO)).toEqual({
			totalBytes: 8123456 * 1024,
			availableBytes: 132000 * 1024,
			swapTotalBytes: 5120000 * 1024,
			swapFreeBytes: 700000 * 1024,
		});
	});

	it("没有 MemAvailable 时返回 null（不是 Linux）", () => {
		expect(readMeminfo("MemTotal: 1000 kB\n")).toBeNull();
		expect(readMeminfo("")).toBeNull();
	});

	it("没有 swap 时为 0；没有 MemTotal 时总量为 0（不从别处找分母）", () => {
		expect(readMeminfo("MemAvailable: 1000 kB\n")).toEqual({
			totalBytes: 0,
			availableBytes: 1024 * 1000,
			swapTotalBytes: 0,
			swapFreeBytes: 0,
		});
	});
});

describe("汇总采样", () => {
	const sample = (availableBytes: number, swapUsedBytes = 0) => ({
		totalBytes: 8 * 1024 ** 3,
		availableBytes,
		swapTotalBytes: 1024 ** 3,
		swapFreeBytes: 1024 ** 3 - swapUsedBytes,
	});

	it("取最低可用内存与最高 swap 用量，总量来自同一份 /proc/meminfo", () => {
		const memory = summarizeSamples([sample(500), sample(120), sample(300, 800)]);
		expect(memory).toEqual({
			samples: 3,
			totalBytes: 8 * 1024 ** 3,
			minAvailableBytes: 120,
			maxSwapUsedBytes: 800,
			swapTotalBytes: 1024 ** 3,
		});
	});

	it("一次都没采到时返回 null", () => {
		expect(summarizeSamples([])).toBeNull();
	});
});

describe("报告里的一行事实", () => {
	const total = 8 * 1024 ** 3;
	const memory = (
		minAvailableBytes: number,
		maxSwapUsedBytes = 0,
		swapTotalBytes = 0,
		samples = 3,
	) => ({ samples, totalBytes: total, minAvailableBytes, maxSwapUsedBytes, swapTotalBytes });

	it("写出采样次数、最低可用内存（占 MemTotal 的百分比）与 swap 用量，不下结论", () => {
		const line = memoryLine(memory(4 * 1024 ** 3));
		expect(line).toBe(
			"内存余量（容器所在虚拟机，运行期间 3 次采样）：可用内存最低 4096 MiB（占 50%），swap 最多用掉 0 MiB（共 0 MiB）",
		);
		expect(line).not.toContain("不可信");
	});

	it("可用内存低于 MemTotal 的 10% 时注明记录门槛，恰好 10% 不注明", () => {
		expect(memoryLine(memory(1024 ** 3 * 0.9))).toContain("占 11%");
		expect(memoryLine(memory(1024 ** 3 * 0.9))).not.toContain("记录门槛");
		// 819.2 MiB 正好是 8 GiB 的 10%：不低于门槛。
		expect(memoryLine(memory(Math.ceil(total * 0.1))).includes("低于 10% 的记录门槛")).toBe(false);
		// 8 GiB 的 9%：低于门槛。
		const line = memoryLine(memory(Math.floor(total * 0.09)));
		expect(line).toContain("低于 10% 的记录门槛");
		expect(line).toContain("占 9%");
	});

	it("swap 用掉超过一半（按 SwapTotal 算）时注明记录门槛，恰好一半不注明", () => {
		const swapTotal = 5120 * 1024 ** 2;
		expect(memoryLine(memory(4 * 1024 ** 3, swapTotal / 2, swapTotal))).not.toContain("记录门槛");
		const line = memoryLine(memory(4 * 1024 ** 3, 4608 * 1024 ** 2, swapTotal));
		expect(line).toContain("swap 最多用掉 4608 MiB（共 5120 MiB，超过一半的记录门槛）");
	});
});
