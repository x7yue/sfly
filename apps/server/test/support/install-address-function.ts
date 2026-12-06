// 取出安装脚本里的控制面地址比较函数，并在指定的 shell 里运行成对用例。
import { execFile, execFileSync } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	type AddressCase,
	type AddressMismatch,
	addressDriverScript,
	addressMismatches,
} from "./install-address-cases.js";

const INSTALL_SCRIPT = new URL("../../src/agent-binaries/install.sh", import.meta.url);

/** 安装脚本里从 `cp_valid_name` 到 `same_control_plane` 结束的那一段源码。 */
async function addressFunctionSource(): Promise<string> {
	const lines = (await readFile(INSTALL_SCRIPT, "utf8")).split("\n");
	const start = lines.findIndex((line) => line.startsWith("cp_valid_name() {"));
	const last = lines.findIndex((line) => line.startsWith("same_control_plane() {"));
	if (start < 0 || last < 0) throw new Error("安装脚本里没有控制面地址的比较函数");
	const end = lines.indexOf("}", last);
	return `${lines.slice(start, end + 1).join("\n")}\n`;
}

interface TestShell {
	name: string;
	command: string[];
}

/** 这台机器上有的 shell（每个都要按 POSIX sh 的写法能运行安装脚本）；命令用绝对路径。 */
export function availableShells(): TestShell[] {
	const candidates: TestShell[] = [
		{ name: "dash", command: ["dash"] },
		{ name: "bash", command: ["bash"] },
		{ name: "/bin/sh", command: ["/bin/sh"] },
		{ name: "ksh", command: ["ksh"] },
		{ name: "zsh", command: ["zsh", "--emulate", "sh"] },
	];
	const found: TestShell[] = [];
	for (const { name, command } of candidates) {
		try {
			const path = execFileSync("sh", ["-c", 'command -v "$0"', command[0] as string], {
				encoding: "utf8",
			}).trim();
			found.push({ name, command: [path, ...command.slice(1)] });
		} catch {
			// 这台机器上没有这个 shell。
		}
	}
	return found;
}

/**
 * 在 `shell` 里对 `cases` 逐条比较，返回不符的条目。`python` 为假时，PATH 上只有 `tr`：
 * 没有 python3，比较过程要用到的别的工具都是 shell 内建的。
 */
export async function runAddressCases(
	shell: TestShell,
	cases: readonly AddressCase[],
	options: { python: boolean; dir: string },
): Promise<AddressMismatch[]> {
	const functionsFile = join(options.dir, "address-functions.sh");
	await writeFile(functionsFile, await addressFunctionSource());
	const driverFile = join(options.dir, "address-driver.sh");
	await writeFile(
		driverFile,
		addressDriverScript(
			functionsFile,
			join(options.dir, "compare.out"),
			join(options.dir, "compare.err"),
			cases,
		),
	);
	let path = process.env.PATH ?? "";
	if (!options.python) {
		const bin = join(options.dir, "bin");
		await mkdir(bin);
		const tr = execFileSync("sh", ["-c", "command -v tr"], { encoding: "utf8" }).trim();
		await symlink(tr, join(bin, "tr"));
		path = bin;
	}
	const [command, ...args] = shell.command;
	const { stdout } = await promisify(execFile)(command as string, [...args, driverFile], {
		env: { PATH: path },
		maxBuffer: 16 * 1024 * 1024,
	});
	return addressMismatches(cases, stdout);
}
