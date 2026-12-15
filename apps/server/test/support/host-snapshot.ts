// 主机快照的种数据（#287）：只读接口的响应里 disks / tasks / problems 这些数组至少要非空一次，
// 元素 schema 才对过真实数据（read-only-routes.test.ts）。
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { HostSnapshotSchema } from "@sfly/proto";

/** 一份完整的主机快照：一块磁盘（Agent 主目录所在的分区）、一个任务的占用、一条没采到的原因。 */
export function hostSnapshotPayload(): MessageInitShape<typeof HostSnapshotSchema> {
	return {
		host: {
			hostname: "box",
			osPrettyName: "Debian GNU/Linux 13",
			kernelRelease: "6.12.0",
			cpuCount: 2,
			uptimeSeconds: 60n,
		},
		cpu: { percent: 1, load1: 0.1, load5: 0.1, load15: 0.1 },
		memory: { totalBytes: 100n, availableBytes: 50n, usedBytes: 50n, usedPercent: 50 },
		disks: [
			{
				mountPoint: "/",
				device: "/dev/vda1",
				fsType: "ext4",
				totalBytes: 100n,
				availableBytes: 50n,
				usedBytes: 50n,
				usedPercent: 50,
				agentHome: true,
			},
		],
		tasks: [
			{
				taskId: "11111111-1111-4111-8111-111111111111",
				attempt: 1,
				processes: 1,
				cpuPercent: 0.5,
				rssBytes: 1_000n,
			},
		],
		problems: [{ text: "读不到 /proc/meminfo" }],
	};
}
