import { lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

// pi 的会话文件在会话目录的 `pi-session/` 下（launch.ts 起 pi 时给的 `--session-dir`）；会话管理恢复上下文时用（sessions.ts）。

/** 会话目录 `dir` 的 `pi-session/` 里有没有东西（这个会话以前存过会话文件）。目录不存在是没有；读不了、不是目录都算有。 */
export function hasPiSessionFiles(dir: string): boolean {
	try {
		return readdirSync(join(dir, "pi-session")).length > 0;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
}

/**
 * 把 pi 的会话目录挪到 `pi-session.broken/`（排查用，只留最近一份，挪的时候上一份删掉）：pi 起来时在里面找不到这个会话
 * （读不了、坏了、工作目录对不上），之后它再起也是新的；挪开之后新的会话文件在干净的目录里。目录本来就不在：什么也不做。
 */
export function quarantine(dir: string): void {
	const sessionFiles = join(dir, "pi-session");
	const aside = join(dir, "pi-session.broken");
	// 没有东西可挪（目录不在）时不动上一份：上一份是排查用的，不能被一次什么也没挪的「换会话」删掉。
	try {
		lstatSync(sessionFiles);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	rmSync(aside, { recursive: true, force: true });
	renameSync(sessionFiles, aside);
}
