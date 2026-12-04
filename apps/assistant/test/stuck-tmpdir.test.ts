// 卡住的 pi 进程的临时目录（#1072 第 5 节，变异检查里存活的 M16）。
// 停止一轮到了硬上限、SIGKILL 之后 pi 进程还没退出（`stuck`）时，助手服务把它挪到「正在退出」里、这一轮照样结束。
// 它的临时目录（`TMPDIR`）仍属于这个会话：这一轮结束时要清空（命令的完整输出已经传到工作台上，助手容器里的临时文件不占
// 所有会话共用的磁盘），不能等进程退出——退出可能很久以后才来。以前没有测试守着这一句：挪走进程时顺手丢了临时目录，
// 所有用例照样全绿。
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ASSISTANT_ABORT_SETTLE_MS, ASSISTANT_STOP_WAIT_MS } from "@sfly/schema";
import { afterEach, expect, it } from "vitest";
import { eventually } from "./support/eventually.js";
import { Harness } from "./support/harness.js";
import { ManualClock } from "./support/manual-clock.js";

const FAKE_PI = [process.execPath, join(import.meta.dirname, "support", "fake-pi.mjs")];

let current: Harness | undefined;
afterEach(async () => {
	await current?.close();
	current = undefined;
});

/** 这个会话的 pi 原始事件（`events.jsonl`）的类型；只读以换行结尾的行（最后一行可能正写到一半）。 */
const rawTypes = (h: Harness, id: string): string[] => {
	const path = join(h.dataDir, "sessions", id, "events.jsonl");
	if (!existsSync(path)) return [];
	const lines = readFileSync(path, "utf8").split("\n");
	lines.pop();
	return lines.filter(Boolean).map((line) => (JSON.parse(line) as { type: string }).type);
};

it("硬上限到了、SIGKILL 之后还没退出的进程：这一轮结束时它的临时目录清空，不等进程退出", async () => {
	const clock = new ManualClock();
	const h = await Harness.start({ piArgv: FAKE_PI, clock });
	current = h;
	const id = crypto.randomUUID();
	await h.prompt(id, { text: "hold-stdout:8" });
	await eventually(() => expect(rawTypes(h, id)).toContain("turn_start"));
	// 这个 pi 进程的临时目录（`tmpRoot` 下一个进程一个目录）；放一个文件当这一轮留下的输出。
	const dirs = readdirSync(h.sessions.tmpRoot);
	expect(dirs).toHaveLength(1);
	const tmpDir = join(h.sessions.tmpRoot, dirs[0] as string);
	writeFileSync(join(tmpDir, "leftover.txt"), "x");
	// 停止：宽限到了 SIGTERM（假 pi 不理），硬上限到了 SIGKILL。
	await h.abort(id);
	clock.advance(ASSISTANT_ABORT_SETTLE_MS);
	await eventually(() => expect(rawTypes(h, id)).toContain("fake_ignored_sigterm"));
	clock.advance(ASSISTANT_STOP_WAIT_MS - ASSISTANT_ABORT_SETTLE_MS);
	expect(await h.turnEnd(id, 1)).toMatchObject({ outcome: "stopped" });
	// 进程还没退出（留下的 `sleep` 拿着标准输出，还算在活着的进程里），临时目录还在，但里面清空了。
	expect(h.sessions.activeProcesses).toBe(1);
	expect(existsSync(tmpDir)).toBe(true);
	await eventually(() => expect(readdirSync(tmpDir)).toEqual([]));
}, 60_000);
