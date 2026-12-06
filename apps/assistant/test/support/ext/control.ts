// 真 pi 用例的控制目录：和测试进程里 `controlDir(h)`（realpi-turn.ts）是同一个目录（数据目录的上上上级旁边的 `ctl`）。
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { TURN_CONFIG_ENV } from "../../../src/launch-env.js";
import { readEnv } from "../../../src/process-env.js";

/** 控制目录：`<根>/ctl`，本轮配置文件在 `<根>/data/sessions/<会话>/turn.json`。 */
export function controlDir(): string {
	return resolve(String(readEnv(TURN_CONFIG_ENV)), "..", "..", "..", "..", "ctl");
}

/** 测试写在控制目录里的 `spec.json`。 */
export function readSpec<T>(): T {
	return JSON.parse(readFileSync(join(controlDir(), "spec.json"), "utf8")) as T;
}
