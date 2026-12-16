// 运行期间的内存余量（#1371）：bench-control-plane 卡到 vitest 的 900 秒超时、measurements=0 时，报告里只剩一个
// ok=false，看不出是容器所在的虚拟机内存不够，还是代码变慢。这里在整轮运行期间定时采样可用内存与 swap，
// 把采样次数、最低可用内存与最高 swap 用量写进报告。
//
// 坑：容器里的 /proc/meminfo 读到的是 Docker 虚拟机的内存，不是 Mac 的——Mac 上内存已经用掉四分之三时，
// 容器里仍报 MemTotal 约 8 GB、swap 只用 7%（与容器里 df 看到的是 Docker.raw 是同一类坑）。所以这里的读数
// 只描述容器所在的虚拟机；MemTotal 也从同一份 /proc/meminfo 里读，不用 os.totalmem() 当分母。
//
// 只记录，不下结论：手上还没有一次坏跑的读数可以标定阈值，先把数据攒下来；越过记录门槛时在报告里注明
// 这是门槛值，不据此说哪一项不可信。
//
// 数据来自 /proc/meminfo（Linux，容器内同样可读）；读不到时返回 null，报告里不出现这一节。单测见 test/perf-host.test.ts。
import { readFileSync } from "node:fs";

/** 一次采样的读数（字节）。 */
export interface HostSample {
	/** MemTotal：容器所在虚拟机的内存总量。 */
	totalBytes: number;
	/** MemAvailable：可用内存（含可回收的页缓存）。 */
	availableBytes: number;
	swapTotalBytes: number;
	swapFreeBytes: number;
}

/** 整轮运行期间的内存余量：采样期间出现过的最低可用内存与最高 swap 用量。 */
export interface HostMemory {
	/** 采到的次数。 */
	samples: number;
	/** 采样到的 MemTotal：各项百分比的分母。 */
	totalBytes: number;
	minAvailableBytes: number;
	maxSwapUsedBytes: number;
	swapTotalBytes: number;
}

/**
 * 记录门槛（只用来在报告里注明，不判定）：可用内存低于 MemTotal 的 10%，或 swap 用掉超过 SwapTotal 的一半。
 * 没有一次坏跑的读数可以标定，先按下限记录。
 */
const LOW_AVAILABLE_RATIO = 0.1;
const HIGH_SWAP_RATIO = 0.5;

/** 解析 /proc/meminfo 的内容；没有 MemAvailable（不是 Linux，或格式不认识）时返回 null。 */
export function readMeminfo(text: string): HostSample | null {
	const values = new Map<string, number>();
	for (const line of text.split("\n")) {
		const colon = line.indexOf(":");
		if (colon < 0) continue;
		// 单位都是 kB（1 kB = 1024 字节）；没有单位的行（例如 HugePages_Total）也按数值读，用不到的不看。
		const value = Number.parseFloat(line.slice(colon + 1));
		if (Number.isFinite(value)) values.set(line.slice(0, colon).trim(), value * 1024);
	}
	const available = values.get("MemAvailable");
	if (available === undefined) return null;
	return {
		totalBytes: values.get("MemTotal") ?? 0,
		availableBytes: available,
		swapTotalBytes: values.get("SwapTotal") ?? 0,
		swapFreeBytes: values.get("SwapFree") ?? 0,
	};
}

const swapUsed = (s: HostSample) => Math.max(0, s.swapTotalBytes - s.swapFreeBytes);

/** 汇总采样：最低可用内存、最高 swap 用量；一次都没有时返回 null。 */
export function summarizeSamples(samples: readonly HostSample[]): HostMemory | null {
	const first = samples[0];
	if (first === undefined) return null;
	return {
		samples: samples.length,
		totalBytes: first.totalBytes,
		minAvailableBytes: Math.min(...samples.map((s) => s.availableBytes)),
		maxSwapUsedBytes: Math.max(...samples.map(swapUsed)),
		swapTotalBytes: first.swapTotalBytes,
	};
}

const mib = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MiB`;
const percent = (part: number, total: number) => `${((part / total) * 100).toFixed(0)}%`;

/**
 * 报告里的一行事实（#1371）：采了多少次、可用内存最低多少（占 MemTotal 百分之几）、swap 最多用掉多少（共多少）。
 * 越过记录门槛时在同一行注明「低于 10% 的记录门槛」「超过一半的记录门槛」——只是注明门槛，不下结论。
 */
export function memoryLine(memory: HostMemory): string {
	let available = `可用内存最低 ${mib(memory.minAvailableBytes)}`;
	if (memory.totalBytes > 0) {
		const low = memory.minAvailableBytes / memory.totalBytes < LOW_AVAILABLE_RATIO;
		available += `（占 ${percent(memory.minAvailableBytes, memory.totalBytes)}${low ? "，低于 10% 的记录门槛" : ""}）`;
	}
	const highSwap =
		memory.swapTotalBytes > 0 && memory.maxSwapUsedBytes / memory.swapTotalBytes > HIGH_SWAP_RATIO;
	const swap = `swap 最多用掉 ${mib(memory.maxSwapUsedBytes)}（共 ${mib(memory.swapTotalBytes)}${highSwap ? "，超过一半的记录门槛" : ""}）`;
	return `内存余量（容器所在虚拟机，运行期间 ${memory.samples} 次采样）：${available}，${swap}`;
}

/**
 * 定时采样（默认每 5 秒一次）；stop() 清掉定时器、补采一次并返回整轮的汇总，一次都没采到时返回 null。
 * 读不到 /proc/meminfo 时（macOS 上直接跑、或容器没有这个文件）什么都不记，不打断运行。
 */
export function sampleHostMemory(intervalMs = 5_000): { stop: () => HostMemory | null } {
	const samples: HostSample[] = [];
	const take = () => {
		try {
			const sample = readMeminfo(readFileSync("/proc/meminfo", "utf8"));
			if (sample) samples.push(sample);
		} catch {
			// 不是 Linux：这一轮不记内存余量。
		}
	};
	take();
	const timer = setInterval(take, intervalMs);
	// 定时器不拖住进程退出。
	timer.unref();
	return {
		stop: () => {
			clearInterval(timer);
			take();
			return summarizeSamples(samples);
		},
	};
}
