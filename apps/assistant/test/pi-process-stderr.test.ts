import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PiProcess } from "../src/pi-process.js";

const LINE = "[sfly-extension] fixed-code\n";
/** 退出时才发出的部分：足够大，写下它要花一段时间。 */
const REST = LINE.repeat(400_000);
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 起一个写一行标准错误就退出的进程；过滤器在退出时才发出内容。 */
function start(): { process: PiProcess; file: string } {
	const dir = mkdtempSync(join(tmpdir(), "proc-err-"));
	dirs.push(dir);
	const file = join(dir, "err.log");
	const script = `process.stderr.write(${JSON.stringify(LINE)})`;
	const process = new PiProcess({
		argv: [globalThis.process.execPath, "-e", script],
		cwd: dir,
		env: { PATH: globalThis.process.env.PATH ?? "" },
		stderrPath: file,
		filterStderr: { push: () => "", flush: () => REST },
		onRecord: () => {},
		onExit: () => {},
	});
	return { process, file };
}

it("S01", async () => {
	const { process, file } = start();
	await process.wait();
	expect(statSync(file).size).toBe(REST.length);
});

it("S02", async () => {
	const { process, file } = start();
	while (!process.exited) await new Promise((resolve) => setTimeout(resolve, 1));
	await process.terminate();
	expect(statSync(file).size).toBe(REST.length);
});

it("S03", async () => {
	const { process, file } = start();
	while (!process.exited) await new Promise((resolve) => setTimeout(resolve, 1));
	await process.close();
	expect(statSync(file).size).toBe(REST.length);
});
