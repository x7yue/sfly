// 进程的环境变量和退出，交给扩展的入口注入。

/** 一个环境变量的值。 */
export function readEnv(name: string): string | undefined {
	return process.env[name];
}

/** 全部环境变量的一份拷贝。 */
export function readAllEnv(): NodeJS.ProcessEnv {
	return { ...process.env };
}

/** 以给定的退出码结束进程。 */
export function exitNow(code: number): never {
	process.exit(code);
}
