import { readFileSync } from "node:fs";
import { modelEnvRefs } from "./models.js";
import { forLog, Redactor } from "./redact.js";
import type { SessionManagerOptions } from "./session-options.js";
import type { Session } from "./session-state.js";

/**
 * 写进助手服务日志的原文（上游的错误、工作台连接上的报错）先打码：按会话的 secret 环境变量的值、模型文件引用的环境变量的值
 * （模型的密钥，第一次用到时读模型文件准备），再按形状。会话管理和工作区提交（turn-workspace.ts）共用一份。
 */
export class LogRedaction {
	/**
	 * 模型文件引用的环境变量的值（模型的密钥）：写日志时也打码。第一次用到时准备（{@link #modelSecretsRedactor}）；
	 * `null`：准备的时候出错了，之后日志里不写原文。
	 */
	#modelSecrets: Redactor | null | undefined;

	constructor(
		private readonly options: Pick<SessionManagerOptions, "modelsFile" | "hostEnv" | "log">,
	) {}

	/**
	 * 一段原文（上游的错误、工作台连接上的报错）写进日志之前：按这个会话的 secret 环境变量的值和模型文件引用的环境变量的值打码，
	 * 再按形状打码（`Authorization`、`Bearer`、地址里的用户名密码），截到上限（redact.ts 的 `forLog`）。
	 * 按模型密钥的值打码没准备好时（{@link #modelSecretsRedactor} 出错）不写原文，只写一句说明。
	 */
	forLog(session: Session, text: string): string {
		const modelSecrets = this.#modelSecretsRedactor();
		if (modelSecrets === null)
			return "（原文没有写进日志：按模型密钥的值打码没有准备好，见前面的记录）";
		return forLog(text, [session.redactor, modelSecrets]);
	}

	/**
	 * 按模型文件引用的环境变量的值打码的 Redactor，第一次用到时准备（#917 复审）：
	 * - 读不了模型文件是预料之中的（模型没有配置时助手服务也照常启动，#548）：没有密钥可以按值打码，只按形状打码。
	 * - 准备打码器本身出错（找引用的变量、取值、`Redactor.add`）不吞：记一行（只写错误的类型：说明里可能带着值），返回 `null`，
	 *   之后写进日志的原文一律换成一句说明（{@link forLog}）。不往上抛：调用方都在写日志（连接的日志回调、一轮开始失败的 catch），
	 *   抛出去会打断这一轮的收尾；也不在按值打码失效的状态下照常写原文。
	 */
	#modelSecretsRedactor(): Redactor | null {
		if (this.#modelSecrets !== undefined) return this.#modelSecrets;
		let models: string | undefined;
		try {
			models = readFileSync(this.options.modelsFile, "utf8");
		} catch {
			// 读不了模型文件：见上。
		}
		try {
			const redactor = new Redactor();
			if (models !== undefined) {
				const { names } = modelEnvRefs(models);
				// 只取自有的键（#917）：没设的 `toString` 这类名字读到的是原型上的函数。
				const { hostEnv } = this.options;
				redactor.add(
					names.map((name) => (Object.hasOwn(hostEnv, name) ? (hostEnv[name] ?? "") : "")),
				);
			}
			this.#modelSecrets = redactor;
		} catch (error) {
			this.#modelSecrets = null;
			const kind = error instanceof Error ? error.name : typeof error;
			this.options.log(
				`按模型密钥的值打码准备失败（${kind}）：之后日志里上游的错误、工作台连接上的报错都不写原文。这是助手服务的缺陷，请报告`,
			);
		}
		return this.#modelSecrets;
	}
}
