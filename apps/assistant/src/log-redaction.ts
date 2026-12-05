import { readFileSync } from "node:fs";
import { modelSecretValues } from "./models.js";
import { forLog, Redactor } from "./redact.js";
import type { SessionManagerOptions } from "./session-options.js";
import type { Session } from "./session-state.js";

/**
 * 写进助手服务日志的原文（上游的错误、工作台连接上的报错）先打码：按会话的 secret 环境变量的值、模型文件里 `apiKey`、`headers`
 * 位置的值（模型的密钥），再按形状。会话管理和工作区提交（turn-workspace.ts）共用一份。
 *
 * 模型密钥的表只增不减，跟着模型文件走：每个 pi 进程启动时把它用的那份文件里的值登记进来（{@link observeModelValues}），
 * 写日志时文件变了也同步一次。
 */
export class LogRedaction {
	/** 模型密钥的表；`null`：登记的时候出错了，之后日志里不写原文。 */
	#table: Redactor | null = new Redactor();
	/** 上一次登记的模型文件内容：没变就不再算。 */
	#synced: string | undefined;

	constructor(
		private readonly options: Pick<SessionManagerOptions, "modelsFile" | "hostEnv" | "log">,
	) {}

	/**
	 * 一段原文写进日志之前：按这个会话的 secret 环境变量的值和模型密钥的值打码，再按形状打码（`Authorization`、`Bearer`、
	 * 地址里的用户名密码），截到上限（redact.ts 的 `forLog`）。模型密钥的表登记出错时不写原文，只写一句说明。
	 */
	forLog(session: Session, text: string): string {
		this.#sync();
		if (this.#table === null)
			return "（原文没有写进日志：按模型密钥的值打码没有准备好，见前面的记录）";
		return forLog(text, [session.redactor, this.#table]);
	}

	/**
	 * pi 启动时登记它用的那份模型文件里的值（同步，在 pi 起来之前）。出错不往外抛：记一行（只写错误的类型：说明里可能带着值），
	 * 之后写进日志的原文一律换成一句说明。
	 */
	observeModelValues(values: readonly string[]): void {
		this.#register(() => {
			this.#table?.add(values);
		});
	}

	/** 读当前的模型文件，内容和上次登记的不同就登记；读不了时保留已有的表。 */
	#sync(): void {
		let text: string;
		try {
			text = readFileSync(this.options.modelsFile, "utf8");
		} catch {
			return;
		}
		if (text === this.#synced) return;
		this.#register(() => {
			this.#table?.add(modelSecretValues(text, this.options.hostEnv).log);
			this.#synced = text;
		});
	}

	#register(register: () => void): void {
		if (this.#table === null) return;
		try {
			register();
		} catch (error) {
			this.#table = null;
			const kind = error instanceof Error ? error.name : typeof error;
			this.options.log(
				`按模型密钥的值打码准备失败（${kind}）：之后日志里上游的错误、工作台连接上的报错都不写原文。这是助手服务的缺陷，请报告`,
			);
		}
	}
}
