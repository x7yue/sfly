// 模型密钥的值（按值打码用）：pi 启动时读的模型文件在它自己的配置目录里（助手服务按这一轮读到的内容写进去），
// 扩展加载时读一次，算出要打码的值；这些值只用来打码，不进这一轮的配置文件（turn.json）。

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { modelSecretValues } from "../models.js";

/** pi 读配置的目录（pi 自己的环境变量）。 */
const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** 读不到（没有目录、没有文件）就是没有：这一轮的模型文件由助手服务写，读不到时没有可打码的值。 */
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
