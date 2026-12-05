/**
 * 产物的地址（#434 CODE-5）：控制面拼出对 Agent 可见的完整下载地址（节点输出里的产物引用，SDK 返回给节点的就是它），
 * 运行监控把输出里的产物引用认出来、换成浏览器的下载地址。拼和认只在这里写一次，路径改了两边一起变。
 * 地址是 `<对外地址>/tasks/<任务 ID>/artifacts/<名称>`：名称按 `/` 分段，每段百分号编码。
 */

/** 任务 ID 是 UUID。 */
const TASK_ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SCHEME = /^https?:\/\//i;
const EXCLUDED = /[\s"]/;
const ARTIFACT_PATH = new RegExp(`/tasks/(${TASK_ID})/artifacts/`, "iy");
/** `/tasks/<UUID>/artifacts/` 的长度：7 + 36 + 11。 */
const ARTIFACT_PATH_LENGTH = 54;

/** 任务产物的上传 / 下载地址前缀（以 `/` 结尾），后面接按路径段编码的产物名称。 */
export function artifactBaseUrl(publicHttpUrl: string, taskId: string): string {
	return `${publicHttpUrl}/tasks/${taskId}/artifacts/`;
}

/** 某个产物的下载地址（也是 SDK 返回给节点的产物引用）。 */
export function artifactUrl(publicHttpUrl: string, taskId: string, name: string): string {
	return artifactBaseUrl(publicHttpUrl, taskId) + name.split("/").map(encodeURIComponent).join("/");
}

/**
 * 认出 `https?://` 开头、整串没有空白和引号、以 `/tasks/<UUID>/artifacts/<名称>` 结尾的地址，名称里没有 `?` 和 `#`。
 * 有多个 `/tasks/<UUID>/artifacts/` 时取最靠后的、后面的名称合法的那个。从后往前逐个 `/` 试，名称一旦会盖住最后一个
 * `?` 或 `#` 就停：每个位置只做定长比较，总共线性。
 */
function matchArtifactRef(value: string): { taskId: string; rest: string } | null {
	const scheme = SCHEME.exec(value);
	if (!scheme || EXCLUDED.test(value)) return null;
	const stop = Math.max(value.lastIndexOf("?"), value.lastIndexOf("#"));
	for (
		let at = value.lastIndexOf("/");
		at >= scheme[0].length;
		at = value.lastIndexOf("/", at - 1)
	) {
		if (at + ARTIFACT_PATH_LENGTH <= stop) return null;
		if (at + ARTIFACT_PATH_LENGTH >= value.length) continue;
		ARTIFACT_PATH.lastIndex = at;
		const m = ARTIFACT_PATH.exec(value);
		if (m?.[1]) return { taskId: m[1], rest: value.slice(at + ARTIFACT_PATH_LENGTH) };
	}
	return null;
}

/** {@link artifactUrl} 拼出的地址拆回任务 ID 和产物名称（解码之后）；不是产物引用、或百分号编码不合法时为 null。 */
export function parseArtifactUrl(value: string): { taskId: string; name: string } | null {
	const m = matchArtifactRef(value);
	if (!m) return null;
	try {
		return { taskId: m.taskId, name: m.rest.split("/").map(decodeURIComponent).join("/") };
	} catch {
		return null;
	}
}
