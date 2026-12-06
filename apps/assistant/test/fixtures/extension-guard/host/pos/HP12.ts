import { once as wait } from "node:events";
export async function ready(target: unknown): Promise<void> {
	await wait(target as never, "ready");
}
