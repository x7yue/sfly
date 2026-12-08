// 下载产物时，响应接过文件流之前出了错：打开的文件和流都被关掉，不留着占文件描述符；正常下载不受影响。
import { type FileHandle, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ArtifactRow, ArtifactStore } from "../src/artifacts/artifact-store.js";
import type { AccessGuard } from "../src/auth/access-guard.js";
import { installAccessGuard } from "../src/http/access.js";
import { makeTempDir } from "./support/temp-dir.js";

/** 路由打开的文件，按打开的先后；`createReadStream` 可以按用例换成会抛错的。 */
const opened = vi.hoisted(() => ({
	handles: [] as FileHandle[],
	failStream: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const open = async (...args: Parameters<typeof actual.open>) => {
		const handle = await actual.open(...args);
		opened.handles.push(handle);
		if (opened.failStream) {
			handle.createReadStream = (() => {
				throw new Error("建流失败");
			}) as typeof handle.createReadStream;
		}
		return handle;
	};
	return { ...actual, default: { ...actual, open }, open };
});

const { registerArtifactRoutes } = await import("../src/http/artifact-routes.js");

describe("下载产物：响应接过文件流之前出错", () => {
	let dir: string;
	let file: string;
	let app: FastifyInstance;
	/** 每个请求里，交给响应的流（响应替身收到它时记下）。 */
	const handed: Readable[] = [];
	let sabotage: "send" | "header" | undefined;

	beforeAll(async () => {
		dir = await makeTempDir("sfly-dl-handoff-");
		await mkdir(dir, { recursive: true });
		file = join(dir, "report.bin");
		await writeFile(file, Buffer.alloc(4096, 7));
		const record: ArtifactRow = {
			taskId: "11111111-1111-4111-8111-111111111111",
			name: "report.bin",
			file,
			size: 4096,
			sha256: "0".repeat(64),
			createdAt: new Date(0),
			agentModifiedAt: null,
		};
		app = Fastify();
		// 访问检查不是这里要测的：一律放行。
		installAccessGuard(app, {
			check: async () => ({ ok: true, access: {} }),
			finishAdminWrite: async () => {},
		} as unknown as AccessGuard);
		// 响应替身：`send` 或设头同步抛错。
		app.addHook("onRequest", async (_request, reply) => {
			const send = reply.send.bind(reply);
			const header = reply.header.bind(reply);
			// 只抛这一次：之后框架自己回错误响应还要用 `send`、`header`。
			if (sabotage === "send") {
				reply.send = ((payload: unknown) => {
					handed.push(payload as Readable);
					reply.send = send;
					throw new Error("响应拒收");
				}) as typeof reply.send;
			} else if (sabotage === "header") {
				reply.header = (() => {
					reply.header = header;
					throw new Error("设头失败");
				}) as typeof reply.header;
			} else {
				reply.send = ((payload: unknown) => {
					if (payload && typeof (payload as Readable).pipe === "function") {
						handed.push(payload as Readable);
					}
					return send(payload);
				}) as typeof reply.send;
			}
		});
		registerArtifactRoutes(app, {
			artifacts: { get: async () => record } as unknown as ArtifactStore,
			publicHttpUrl: () => "http://localhost",
		});
		await app.ready();
	});
	afterAll(async () => {
		await app?.close();
		await rm(dir, { recursive: true, force: true });
	});
	afterEach(() => {
		sabotage = undefined;
		opened.failStream = false;
		opened.handles.length = 0;
		handed.length = 0;
	});

	const get = () =>
		app.inject({
			method: "GET",
			url: "/tasks/11111111-1111-4111-8111-111111111111/artifacts/report.bin",
		});
	/** 打开的文件都关了（关闭后 fd 是 -1）。 */
	const allClosed = () => opened.handles.every((handle) => handle.fd === -1);

	it("响应收流时同步抛错：流销毁、文件关闭", async () => {
		sabotage = "send";
		const res = await get();
		expect(res.statusCode).toBe(500);
		expect(opened.handles).toHaveLength(1);
		expect(handed).toHaveLength(1);
		expect(handed[0]?.destroyed).toBe(true);
		await vi.waitFor(() => expect(allClosed()).toBe(true));
	});

	it("设响应头抛错（还没建流）：文件关闭", async () => {
		sabotage = "header";
		const res = await get();
		expect(res.statusCode).toBe(500);
		expect(opened.handles).toHaveLength(1);
		await vi.waitFor(() => expect(allClosed()).toBe(true));
	});

	it("建流抛错：文件关闭", async () => {
		opened.failStream = true;
		const res = await get();
		expect(res.statusCode).toBe(500);
		expect(opened.handles).toHaveLength(1);
		await vi.waitFor(() => expect(allClosed()).toBe(true));
	});

	it("没有出错：照常下载，交接之后由框架关闭文件", async () => {
		const res = await get();
		expect(res.statusCode).toBe(200);
		expect(res.rawPayload.equals(Buffer.alloc(4096, 7))).toBe(true);
		expect(opened.handles).toHaveLength(1);
		await vi.waitFor(() => expect(allClosed()).toBe(true));
	});
});
