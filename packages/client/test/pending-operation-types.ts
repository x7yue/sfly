// `isPendingOperation` 的类型（#496，tsc 跑：`pnpm --filter @sfly/client typecheck` 编译这个文件，不运行）：真分支能读
// `pending_operation.id`，假分支是接口原来的响应；低层 `request()`（返回 unknown）和生成的方法各一条。
import {
	type Client,
	isPendingOperation,
	type PendingOperationAccepted,
	type SavedVersionView,
} from "../src/index.js";

type Equal<A, B> =
	(<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

declare const client: Client;

export async function lowLevel(): Promise<string | undefined> {
	const res = await client.request(
		{ method: "POST", path: "/orchestrations/:id/versions", approvable: "scenario" },
		{ params: { id: "x" }, body: {} },
	);
	if (isPendingOperation(res)) {
		type Narrowed = Expect<Equal<typeof res, PendingOperationAccepted>>;
		const id: string = res.pending_operation.id;
		return id satisfies string as Narrowed extends true ? string : never;
	}
	type Kept = Expect<Equal<typeof res, unknown>>;
	return undefined as Kept extends true ? undefined : never;
}

export async function generatedMethod(): Promise<string | number> {
	const res = await client.orchestrations.saveVersion({
		params: { id: "x" },
		body: { base_version: 1, document: { nodes: [], edges: [] } as never },
	});
	if (isPendingOperation(res)) {
		const id: string = res.pending_operation.id;
		return id;
	}
	type Kept = Expect<Equal<typeof res, SavedVersionView>>;
	// @ts-expect-error 假分支是保存版本原来的响应，没有 pending_operation
	void res.pending_operation;
	const number: number = res.number;
	return number as Kept extends true ? number : never;
}
