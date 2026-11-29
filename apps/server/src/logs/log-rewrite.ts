// 按流重写一个任务的日志文件，每一行的正文按值集合打码（后台迁移历史运行用，`secrets/history-runs.ts`，#503）。
// 一行一行地读、成批写进同目录下的临时文件（不整个读进内存，单个日志可以有上百 MB），fsync 之后改名换掉原文件。
// 打码不是幂等的（掩码可能和相邻的文字拼成另一个 secret 值，值里有 `*` 时掩码还会越打越长），所以**每次都从同一份原文打**：
// 第一次先把原文件硬链接成 `<文件>.orig`，之后读的都是它；事务提交之后（{@link RewrittenLog.commit}）才删掉它，没提交就把它放回原处
// （{@link RewrittenLog.rollback}）。控制面在提交之后、删掉之前崩溃，留下的 `.orig` 由 {@link leftoverOriginals} 找出来，迁移完的运行的删掉。
// `.orig`、`.masking` 是控制面自己起的名字，不会和日志文件撞：任务日志的路径只有一种写法 `logs/<运行>/<任务>.jsonl`（`TaskLogs`）。
// 读写出错都是这次重写的 promise 拒绝（落到调用方逐个运行的失败处理里），说明里不带日志的内容。
import { createReadStream } from "node:fs";
import { link, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SecretSet } from "./secrets.js";

const ORIGINAL = ".orig";
const TEMP = ".masking";
/** 攒够这么多字符写一次。 */
const CHUNK_CHARS = 256 * 1024;

/** 重写好的文件：大小、改了几行；事务提交之后 `commit`，没提交 `rollback`。 */
export interface RewrittenLog {
	bytes: number;
	changed: number;
	commit(): Promise<void>;
	rollback(): Promise<void>;
}

const exists = async (path: string) => {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
};

/** 一行打码：按 JSON 解析出正文打码；不是合法的 JSON（控制面写到一半崩溃留下的半行）按文件里的原文打码，和读取时一样（`log-mask.ts`）。 */
function maskLine(line: string, secrets: SecretSet): string {
	let view: { text?: unknown };
	try {
		view = JSON.parse(line) as { text?: unknown };
	} catch {
		return secrets.mask(line);
	}
	if (typeof view.text !== "string") return line;
	const text = secrets.mask(view.text);
	return text === view.text ? line : JSON.stringify({ ...view, text });
}

/**
 * 重写 `file`。文件不在时返回 undefined（保留期已经清理了它）。上一次留下了 `.orig`（没提交、或者提交之后没来得及删）时从它打码。
 */
export async function rewriteLogFile(
	file: string,
	secrets: SecretSet,
): Promise<RewrittenLog | undefined> {
	const original = file + ORIGINAL;
	const temp = file + TEMP;
	if (!(await exists(original))) {
		if (!(await exists(file))) return undefined;
		await link(file, original);
	}
	await rm(temp, { force: true });
	let changed = 0;
	const out = await open(temp, "w", 0o600);
	try {
		const input = createReadStream(original);
		const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
		let chunk: string[] = [];
		let size = 0;
		for await (const line of lines) {
			const masked = maskLine(line, secrets);
			if (masked !== line) changed += 1;
			chunk.push(masked, "\n");
			size += masked.length + 1;
			if (size >= CHUNK_CHARS) {
				await out.write(chunk.join(""));
				chunk = [];
				size = 0;
			}
		}
		if (chunk.length > 0) await out.write(chunk.join(""));
		await out.sync();
	} catch (error) {
		await out.close();
		await rm(temp, { force: true });
		// 说明里只有出错的代码（ENOSPC 之类），不带出错的那一行。
		throw new Error(
			`重写日志文件 ${file} 失败：${(error as NodeJS.ErrnoException).code ?? "读写出错"}`,
		);
	}
	await out.close();
	// 原文和打码之后一样（没有要盖的）时也换上：内容相同，「从 `.orig` 打码」这条路只有一种结局。
	await rename(temp, file);
	return {
		bytes: (await stat(file)).size,
		changed,
		commit: () => rm(original, { force: true }),
		rollback: () => rename(original, file),
	};
}

/** 数据目录里上次留下的 `.orig`（运行 ID、文件路径）：迁移完的运行的要删掉，没迁移完的留给下一次迁移当原文。 */
export async function leftoverOriginals(
	dataDir: string,
): Promise<Array<{ runId: string; path: string }>> {
	const logs = join(dataDir, "logs");
	const found: Array<{ runId: string; path: string }> = [];
	let runs: string[];
	try {
		runs = await readdir(logs);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return found;
		throw error;
	}
	for (const runId of runs) {
		let files: string[];
		try {
			files = await readdir(join(logs, runId));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOTDIR") continue;
			throw error;
		}
		for (const name of files) {
			if (name.endsWith(ORIGINAL)) found.push({ runId, path: join(logs, runId, name) });
		}
	}
	return found;
}
