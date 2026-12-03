// pi 进程退出之后的清理（#1134）：递归删的只能是「当前这个会话的准确目录」；真的目录、真的删。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupLaunch } from "../src/launch.js";

const ID = "0c9d6b0a-2f4e-4a53-9e6b-7d1f3a5c8e22";
const OTHER = "11111111-2222-4333-8444-555555555555";
let base: string;
let sessionsRoot: string;
let launch: { agentDir: string; tmpDir: string };

const dir = (path: string) => {
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "keep.txt"), "x");
	return path;
};

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "sfly-cleanup-")));
	sessionsRoot = join(base, "work", "sessions");
	launch = { agentDir: dir(join(base, "agent")), tmpDir: dir(join(base, "tmp")) };
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("cleanupLaunch：删的是当前会话的准确目录", () => {
	it("当前会话自己的目录和这次启动的设置、临时目录都删，别的会话的目录不动", () => {
		const mine = dir(join(sessionsRoot, ID));
		const other = dir(join(sessionsRoot, OTHER));
		cleanupLaunch(launch, mine, ID, sessionsRoot);
		expect(existsSync(mine)).toBe(false);
		expect(existsSync(launch.agentDir) || existsSync(launch.tmpDir)).toBe(false);
		expect(existsSync(join(other, "keep.txt"))).toBe(true);
	});

	it("不是这个会话的目录一律不删：别的会话的、根本身、带 .. 绕出去的、子目录、共用的旧 /work", () => {
		const other = dir(join(sessionsRoot, OTHER));
		const shared = dir(join(base, "work"));
		const inside = dir(join(sessionsRoot, ID, "sub"));
		const escaped = `${join(sessionsRoot, ID)}/../${OTHER}`;
		for (const workdir of [other, sessionsRoot, shared, inside, escaped, `${sessionsRoot}/`]) {
			cleanupLaunch(
				{ agentDir: dir(join(base, "a2")), tmpDir: dir(join(base, "t2")) },
				workdir,
				ID,
				sessionsRoot,
			);
		}
		for (const kept of [other, shared, inside, sessionsRoot]) {
			expect(existsSync(join(kept, "keep.txt")) || existsSync(kept), kept).toBe(true);
		}
		expect(existsSync(join(other, "keep.txt"))).toBe(true);
		expect(existsSync(join(inside, "keep.txt"))).toBe(true);
		expect(existsSync(join(shared, "keep.txt"))).toBe(true);
	});

	it("会话 ID 不是 UUID（协议只保证非空字符串）：不删工作区目录", () => {
		const odd = dir(join(sessionsRoot, "..", "evil"));
		cleanupLaunch(launch, odd, "../evil", sessionsRoot);
		expect(existsSync(join(odd, "keep.txt"))).toBe(true);
	});
});
