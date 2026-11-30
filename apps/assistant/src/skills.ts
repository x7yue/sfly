import { randomBytes } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { type AgentClient, WorkbenchError } from "./agent.js";
import { StartError } from "./start-error.js";

/**
 * skill 由助手服务从自己的镜像写到两边（#540 要求 2：不从工作台往回复制任何东西）。镜像里的那份是
 * `docs/guide/skills/` 下的两份（和 `sfly init` 放进节点包的是同一份）。两边路径相同：助手容器里和工作台上
 * 都放在 `<工作区>/.agents/skills/`，pi 经 `--skill` 读助手容器里的这份，系统提示里写的位置就是工作台上的那份，
 * 模型用读工具读的是工作台上的。
 */

/** 镜像里 skill 目录下的全部文件（相对路径，用 `/` 分隔），按路径排序。 */
export function skillFiles(skillsDir: string): string[] {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else files.push(relative(skillsDir, path).split(sep).join("/"));
		}
	};
	walk(skillsDir);
	return files;
}

/** skill 在工作台上的目录。 */
export const workbenchSkillsDir = (workdir: string) => posix.join(workdir, ".agents", "skills");

/**
 * 助手容器里的 `<工作区>/.agents/skills/` 换成镜像里的那份：内容已经一样时不动（这个目录所有会话共用，
 * 两个会话同时拉起 pi 时不能一个在删、一个在读）；不一样时先复制到旁边的临时目录，再换上去，不留镜像之外的东西。
 * 工作区和镜像里的 skill 是同一个目录时（开发时直接用仓库里的）不动。
 */
export function mirrorSkillsLocally(skillsDir: string, workdir: string): string {
	const target = workbenchSkillsDir(workdir);
	const same = (() => {
		try {
			return realpathSync(target) === realpathSync(skillsDir);
		} catch {
			return false;
		}
	})();
	if (same || sameContent(skillsDir, target)) return target;
	const staging = `${target}.new-${randomBytes(4).toString("hex")}`;
	const old = `${target}.old-${randomBytes(4).toString("hex")}`;
	mkdirSync(dirname(target), { recursive: true });
	cpSync(skillsDir, staging, { recursive: true, dereference: true });
	try {
		renameSync(target, old);
	} catch {
		// 原来没有这个目录。
	}
	renameSync(staging, target);
	rmSync(old, { recursive: true, force: true });
	return target;
}

/** 两个目录下的文件（相对路径和内容）是不是一样。 */
function sameContent(a: string, b: string): boolean {
	try {
		const files = skillFiles(a);
		const other = skillFiles(b);
		return (
			files.length === other.length &&
			files.every(
				(file, i) =>
					other[i] === file && readFileSync(join(a, file)).equals(readFileSync(join(b, file))),
			)
		);
	} catch {
		return false;
	}
}

/** 在工作台上建 skill 目录的命令（`mkdir -p`）的超时；期限是它加上回复的余量（agent.ts 的 `REPLY_SLACK_MS`）。 */
export const SKILL_SETUP_TIMEOUT_MS = 10_000;

/**
 * 一轮开头把 skill 写到工作台上，用完关掉这条连接。失败时的原因写工作台的名字（#640）：这条连接上的错误已经换成能给人看的
 * （agent.ts），别的不放行原文。
 */
export async function writeTurnSkills(
	agent: AgentClient,
	options: { skillsDir: string; skillSetupTimeoutMs?: number | undefined },
	workbench: { name: string; workdir: string },
): Promise<void> {
	try {
		await writeSkillsToWorkbench(
			agent,
			options.skillsDir,
			workbench.workdir,
			options.skillSetupTimeoutMs,
		);
	} catch (error) {
		const why =
			error instanceof WorkbenchError ? error.message : "助手服务内部出错（原文记在日志里）";
		throw new StartError(`往工作台 ${workbench.name} 上写 skill 失败：${why}`, error);
	} finally {
		agent.close();
	}
}

/** 把镜像里的 skill 原样写到工作台上（父目录经命令 `mkdir -p` 建）。 */
export async function writeSkillsToWorkbench(
	agent: AgentClient,
	skillsDir: string,
	workdir: string,
	setupTimeoutMs = SKILL_SETUP_TIMEOUT_MS,
): Promise<void> {
	const target = workbenchSkillsDir(workdir);
	const files = skillFiles(skillsDir);
	const dirs = [...new Set(files.map((file) => posix.dirname(posix.join(target, file))))];
	// 工作区本身也建：工作台上还没有这个目录时，命令的工作目录不能是它（Agent 会报工作目录不存在）。
	const code = await agent.run(["mkdir", "-p", workdir, ...dirs], {
		cwd: "/",
		timeoutMs: setupTimeoutMs,
	});
	if (code !== 0) {
		throw new WorkbenchError(
			`在工作台上建工作区 ${workdir} 和 skill 目录失败（mkdir 退出码 ${code}）`,
		);
	}
	for (const file of files) {
		await agent.writeFile(posix.join(target, file), readFileSync(join(skillsDir, file)));
	}
}
