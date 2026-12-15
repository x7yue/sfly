import { describe, expect, it } from "vitest";
import { partsText } from "#/lib/untrusted-text";
import {
	type HostSnapshotView,
	type HostTaskUsageView,
	hostPanel,
	hostReadings,
	hostState,
	LOW_DISK_FREE_BYTES,
	type Reading,
	SNAPSHOT_STALE_TITLE,
	taskUsage,
	taskUsageIndex,
	taskUsageOf,
} from "./host-view";

const GiB = 1024 ** 3;

const disk = (
	patch: Partial<HostSnapshotView["disks"][number]> = {},
): HostSnapshotView["disks"][number] => ({
	mount_point: "/",
	device: "/dev/vda1",
	fs_type: "ext4",
	total_bytes: 100 * GiB,
	available_bytes: 40 * GiB,
	used_bytes: 60 * GiB,
	used_percent: 60,
	inode_used_percent: 12.5,
	agent_home: false,
	...patch,
});

const host = (patch: Partial<HostSnapshotView> = {}): HostSnapshotView => ({
	host: {
		hostname: "box",
		os_pretty_name: "Debian GNU/Linux 13",
		kernel_release: "6.12.0-1-amd64",
		cpu_count: 8,
		uptime_seconds: 3 * 86_400 + 2 * 3_600,
	},
	cpu: { percent: 12.3, load1: 0.42, load5: 0.5, load15: 0.61 },
	memory: {
		total_bytes: 16 * GiB,
		available_bytes: 7 * GiB,
		used_bytes: 9 * GiB,
		used_percent: 56.3,
		swap_total_bytes: 0,
		swap_used_bytes: 0,
	},
	disks: [disk()],
	tasks: [],
	problems: [],
	...patch,
});

const usage = (patch: Partial<HostTaskUsageView> = {}): HostTaskUsageView => ({
	task_id: "t1",
	attempt: 1,
	processes: 3,
	cpu_percent: 12.5,
	rss_bytes: 96 * 1024 * 1024,
	...patch,
});

/** 一项读数在界面上的全文（label 和 value 之间是一个空白）。 */
const line = (reading: Reading) => `${partsText(reading.label)} ${partsText(reading.value)}`;

const find = (readings: Reading[], key: string) => {
	const reading = readings.find((r) => r.key === key);
	if (reading === undefined) throw new Error(`没有 ${key} 这一项：${readings.map((r) => r.key)}`);
	return reading;
};

const measured = { measuredAt: "2026-01-01T00:00:00.000Z", stale: false };

describe("主机读数：三种「没有数据」", () => {
	it("从未采到：状态是 never，只有一行「主机 还没有收到过快照」，没有快照时间", () => {
		const view = hostPanel(null, measured);
		expect(view.state).toBe("never");
		expect(view.readings).toHaveLength(1);
		expect(line(view.readings[0] as Reading)).toBe("主机 还没有收到过快照");
		expect(view.readings[0]?.tone).toBe("muted");
		expect(view.snapshot).toBeNull();
	});

	it("采过但这一项为空：状态是 partial，这一项写「— 这轮没采到」，其余照常", () => {
		const view = hostPanel(host({ cpu: null }), measured);
		expect(view.state).toBe("partial");
		expect(line(find(view.readings, "cpu"))).toBe("整机 CPU — 这轮没采到");
		expect(find(view.readings, "cpu").tone).toBe("muted");
		expect(line(find(view.readings, "memory"))).toContain("56.3%");
		expect(line(find(view.readings, "host"))).toContain("box");

		expect(hostState(host({ memory: null }))).toBe("partial");
		expect(hostState(host({ host: null }))).toBe("partial");
	});

	it("整轮都没采到主机信息、磁盘列表为空也算 partial，各有自己的占位行", () => {
		const view = hostPanel(host({ host: null, disks: [] }), measured);
		expect(view.state).toBe("partial");
		expect(line(find(view.readings, "host"))).toBe("主机 — 这轮没采到");
		expect(line(find(view.readings, "disk"))).toBe("磁盘 — 这轮没采到");
	});

	it("过期：数值照旧，状态不变，快照写着已过期和原因", () => {
		const fresh = hostPanel(host(), measured);
		const stale = hostPanel(host(), { ...measured, stale: true });
		expect(stale.state).toBe("ready");
		expect(stale.readings).toEqual(fresh.readings);
		expect(fresh.snapshot?.stale).toBe(false);
		expect(fresh.snapshot?.title).toBeNull();
		expect(stale.snapshot?.stale).toBe(true);
		expect(stale.snapshot?.title).toBe(SNAPSHOT_STALE_TITLE);
	});

	it("never、partial、ready 互不混淆", () => {
		expect(hostState(null)).toBe("never");
		expect(hostState(host({ cpu: null }))).toBe("partial");
		expect(hostState(host())).toBe("ready");
	});
});

describe("主机读数：内容", () => {
	it("主机行写主机名、系统、内核、核数和运行时长，主机名和系统是 Agent 报的", () => {
		const view = hostPanel(host(), measured);
		expect(line(find(view.readings, "host"))).toBe(
			"主机 box · Debian GNU/Linux 13 · 6.12.0-1-amd64 · 8 核 · 运行 3d 02h",
		);
		// 主机名和系统各是一段不可信文字：方向隔离、控制字符写出来。
		const value = find(view.readings, "host").value;
		expect(value[0]).toEqual({ untrusted: "box" });
	});

	it("CPU 写整机使用率和三段负载", () => {
		const view = hostPanel(host(), measured);
		expect(line(find(view.readings, "cpu"))).toBe("整机 CPU 12.3% · 负载 0.42 / 0.50 / 0.61");
	});

	it("内存写占用率和已用 / 总量；交换分区容量为 0 时不写交换", () => {
		expect(line(find(hostPanel(host(), measured).readings, "memory"))).toBe(
			"内存 56.3% · 9.0 GB / 16.0 GB",
		);
		const swap = host({
			memory: {
				total_bytes: 16 * GiB,
				available_bytes: 7 * GiB,
				used_bytes: 9 * GiB,
				used_percent: 56.3,
				swap_total_bytes: 2 * GiB,
				swap_used_bytes: GiB / 2,
			},
		});
		expect(line(find(hostPanel(swap, measured).readings, "memory"))).toBe(
			"内存 56.3% · 9.0 GB / 16.0 GB · 交换 512.0 MB / 2.0 GB",
		);
	});

	it("每个磁盘一项，SFLY_HOME 所在的那块带标记，磁盘挂载点是 Agent 报的", () => {
		const view = hostPanel(
			host({
				disks: [
					disk({ mount_point: "/data", agent_home: true }),
					disk({ mount_point: "/", available_bytes: 40 * GiB }),
				],
			}),
			measured,
		);
		const data = find(view.readings, "disk:/data");
		expect(line(data)).toBe("/data 60.0% · 可用 40.0 GB · SFLY_HOME");
		expect(data.label[0]).toEqual({ untrusted: "/data" });
		expect(line(find(view.readings, "disk:/"))).toBe("/ 60.0% · 可用 40.0 GB");
	});

	it("problems 非空时末尾一段是 warn 色，多条用「；」连起来", () => {
		const view = hostPanel(
			host({ problems: ["磁盘: 读取超时", "内存: 读不到 /proc/meminfo"] }),
			measured,
		);
		const last = view.readings.at(-1) as Reading;
		expect(last.key).toBe("problems");
		expect(last.tone).toBe("warn");
		expect(line(last)).toBe("采集问题： 磁盘: 读取超时；内存: 读不到 /proc/meminfo");
	});

	it("文案里写「整机」，不是单核的口径", () => {
		const texts = hostPanel(host(), measured).readings.map(line).join(" ");
		expect(texts).toContain("整机 CPU");
	});
});

describe("磁盘告警：按可用空间的绝对量，不按百分比", () => {
	it("正好 2 GiB 不标，少一个字节就标，0 也标", () => {
		const at = (available: number) =>
			hostPanel(host({ disks: [disk({ available_bytes: available })] }), measured).readings;
		expect(find(at(LOW_DISK_FREE_BYTES), "disk:/").tone).toBe("normal");
		expect(find(at(LOW_DISK_FREE_BYTES - 1), "disk:/").tone).toBe("warn");
		expect(find(at(0), "disk:/").tone).toBe("warn");
	});

	it("百分比高但可用空间够时不标；根分区和 SFLY_HOME 分区同一口径", () => {
		const view = hostPanel(
			host({
				disks: [
					// 用了 99.9% 但总量大，可用还剩 3 GiB：不标。
					disk({ mount_point: "/", used_percent: 99.9, available_bytes: 3 * GiB }),
					// 用了 10% 但可用不足 2 GiB：标。
					disk({ mount_point: "/home", used_percent: 10, available_bytes: GiB, agent_home: true }),
				],
			}),
			measured,
		);
		expect(find(view.readings, "disk:/").tone).toBe("normal");
		expect(find(view.readings, "disk:/home").tone).toBe("warn");
		// 百分比照旧显示。
		expect(line(find(view.readings, "disk:/"))).toContain("99.9%");
	});
});

describe("任务占用", () => {
	it("有 CPU 时写整机 CPU、内存和进程数", () => {
		expect(taskUsage(usage())).toEqual({
			text: "整机 CPU 12.5% · 96.0 MB · 3 个进程",
			ariaLabel:
				"整机 CPU 12.5% · 96.0 MB · 3 个进程。CPU 占整台机器的比例，所有核的平均，可以直接和主机的整机 CPU 相比",
		});
	});

	it("还没有两个采样点时写「CPU 待下次采样」，内存和进程数照写", () => {
		expect(taskUsage(usage({ cpu_percent: null }))?.text).toBe(
			"CPU 待下次采样 · 96.0 MB · 3 个进程",
		);
	});

	it("没有这一项的占用时返回 null（不画那一行，不写 0）", () => {
		expect(taskUsage(undefined)).toBeNull();
	});

	it("rss 和进程数是 0 照实写", () => {
		expect(taskUsage(usage({ rss_bytes: 0, processes: 0 }))?.text).toBe(
			"整机 CPU 12.5% · 0 B · 0 个进程",
		);
	});

	it("按 task_id + attempt 匹配：上一次尝试的数不能出现在新一次尝试的格子里", () => {
		const index = taskUsageIndex(host({ tasks: [usage({ task_id: "t1", attempt: 1 })] }));
		expect(taskUsageOf(index, { task_id: "t1", attempt: 1 })?.attempt).toBe(1);
		expect(taskUsageOf(index, { task_id: "t1", attempt: 2 })).toBeUndefined();
		expect(taskUsageOf(index, { task_id: "t2", attempt: 1 })).toBeUndefined();
	});

	it("没有快照时索引是空的", () => {
		expect(taskUsageOf(taskUsageIndex(null), { task_id: "t1", attempt: 1 })).toBeUndefined();
	});
});

describe("极端输入", () => {
	it("120 核、4 个磁盘、超长内核版本号：不抛异常、不出现 NaN", () => {
		const view = hostPanel(
			host({
				host: {
					hostname: "h".repeat(300),
					os_pretty_name: "Debian GNU/Linux 13 (trixie)",
					kernel_release: "6.12.0-1-amd64-".repeat(20),
					cpu_count: 120,
					uptime_seconds: 0,
				},
				cpu: { percent: 100, load1: 120, load5: 119.5, load15: 118 },
				disks: ["/", "/data", "/home", "/var"].map((mount_point) =>
					disk({ mount_point, available_bytes: LOW_DISK_FREE_BYTES - 1 }),
				),
			}),
			measured,
		);
		expect(view.state).toBe("ready");
		const text = view.readings.map(line).join(" ");
		expect(text).not.toContain("NaN");
		expect(find(view.readings, "host")).toBeDefined();
		expect(view.readings.filter((r) => r.key.startsWith("disk:")).length).toBe(4);
		expect(text).toContain("120 核");
		expect(text).toContain("整机 CPU 100.0%");
	});

	it("host 有但各项字段是空字符串：不写出空的一段", () => {
		const view = hostPanel(
			host({
				host: {
					hostname: "",
					os_pretty_name: "",
					kernel_release: "",
					cpu_count: 2,
					uptime_seconds: 90,
				},
			}),
			measured,
		);
		expect(line(find(view.readings, "host"))).toBe("主机 2 核 · 运行 1m 30s");
	});
});

describe("hostReadings 单独使用", () => {
	it("和 hostPanel 的读数一致", () => {
		expect(hostReadings(host())).toEqual(hostPanel(host(), measured).readings);
	});
});
