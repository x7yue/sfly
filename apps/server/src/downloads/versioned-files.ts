import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** 控制面随构建带着、按版本提供下载的文件（SDK wheel、API 客户端安装包）。 */
export interface VersionedFile {
	version: string;
	filename: string;
	sha256: string;
	/** 绝对路径。 */
	file: string;
}

/** 文件名最多多少个码元：文件系统本来就不允许更长的，这一道让下发的地址长度不依赖具体的文件系统。 */
const MAX_VERSIONED_FILENAME_CHARS = 255;

/** 目录里文件名匹配 `pattern` 的文件，`pattern` 的第一个捕获组是版本号；没有配置目录或目录不存在时为空。文件名超过 {@link MAX_VERSIONED_FILENAME_CHARS} 个码元的跳过（`onSkipped` 收到它的长度）。 */
export async function loadVersionedFiles(
	dir: string | undefined,
	pattern: RegExp,
	onSkipped?: (filenameLength: number) => void,
): Promise<VersionedFile[]> {
	if (!dir) return [];
	const names = await readdir(dir).catch(() => [] as string[]);
	const files: VersionedFile[] = [];
	for (const filename of names.sort()) {
		const version = pattern.exec(filename)?.[1];
		if (!version) continue;
		if (filename.length > MAX_VERSIONED_FILENAME_CHARS) {
			onSkipped?.(filename.length);
			continue;
		}
		const file = join(dir, filename);
		const sha256 = createHash("sha256")
			.update(await readFile(file))
			.digest("hex");
		files.push({ version, filename, sha256, file });
	}
	return files;
}
