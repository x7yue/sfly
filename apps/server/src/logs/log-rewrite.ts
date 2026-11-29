// 按流重写一个任务的日志文件，每一行的正文按值集合打码（后台迁移历史运行用，`secrets/history-runs.ts`，#503）。
// 一行一行地读、一行一行地写进同目录下的临时文件，写完 fsync 再改名换掉原文件：不整个读进内存，单个日志可以有上百 MB；
// 中途出错时原文件不动，临时文件删掉；没有要打码的行时也不动原文件。打码是幂等的：已经打过的行再打一遍不变，所以做到一半退出、下次重做，结果一样。
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { open, rename, rm, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { LogLineView } from "@sfly/schema";
import type { SecretSet } from "./secrets.js";

/** 重写之后的文件大小（字节）和改了几行。文件不在时返回 undefined（保留期已经清理了它）。 */
export async function rewriteLogFile(
	file: string,
	secrets: SecretSet,
): Promise<{ bytes: number; changed: number } | undefined> {
	try {
		await stat(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const temp = `${file}.masking`;
	const out = createWriteStream(temp, { mode: 0o600 });
	let changed = 0;
	try {
		const lines = createInterface({
			input: createReadStream(file),
			crlfDelay: Number.POSITIVE_INFINITY,
		});
		for await (const line of lines) {
			if (line === "") continue;
			const view = JSON.parse(line) as LogLineView;
			const text = secrets.mask(view.text);
			if (text !== view.text) changed += 1;
			const row = `${text === view.text ? line : JSON.stringify({ ...view, text })}\n`;
			if (!out.write(row)) await once(out, "drain");
		}
		out.end();
		await once(out, "finish");
		if (changed === 0) {
			// 没有要打码的行：原文件不动。
			await rm(temp, { force: true });
			return { bytes: (await stat(file)).size, changed };
		}
		const handle = await open(temp, "r");
		try {
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, file);
	} catch (error) {
		out.destroy();
		await rm(temp, { force: true });
		throw error;
	}
	return { bytes: (await stat(file)).size, changed };
}
