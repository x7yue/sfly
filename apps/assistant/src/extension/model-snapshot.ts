// 扩展加载时读 pi 的模型文件，算出要按值打码的模型密钥。

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { modelSecretValues } from "../models.js";

/** pi 的配置目录的环境变量。 */
const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** 取模型密钥的值，读不到返回空。 */
export function modelSnapshot(env: NodeJS.ProcessEnv = process.env): string[] {
	const dir = env[AGENT_DIR_ENV];
	if (!dir) return [];
	let text: string;
	try {
		text = readFileSync(join(dir, "models.json"), "utf8");
	} catch {
		return [];
	}
	return modelSecretValues(text, env).session;
}
