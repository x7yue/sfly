// 待批准的「发布正式版本」的归档（#496）：会话令牌上传的节点包归档不进库，按流写在数据目录的 `pending-operations/` 下，
// 批准后原样当请求体重放。一条操作一个文件 `<操作 ID>.sflypkg`；写到一半的是 `<随机>.part`。
// 文件只在操作还待批准、执行中时有用：执行完、拒绝之后马上删；会话结束失效、作废的，以及进程在写完和登记之间退出留下的，
// 由启动时和周期清理按「有没有对应的待批准、执行中的操作」删掉（`sweep`）。
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { errorCodes } from "fastify";

/** 数据目录下放待批准的归档的子目录。 */
export const PENDING_ARCHIVE_DIR = "pending-operations";

/**
 * 写好、还没登记到操作上的归档。是一个类：只有 `PendingArchives.spool` 造得出来，契约路由按 `instanceof` 认它，
 * 请求体解析出来的 JSON（长得一样的对象）认不成它，也就指不到别的文件。
 */
export class SpooledArchive {
	constructor(
		/** 临时文件（`.part`）的绝对路径。 */
		readonly file: string,
		readonly sha256: string,
		readonly size: number,
	) {}
}

/** 清理时不动多新的文件：正在写、刚写完还没登记的不能删。 */
export const PENDING_ARCHIVE_GRACE_MS = 60 * 60 * 1000;

const ARCHIVE_NAME = /^([0-9a-f-]{36})\.sflypkg$/;

export class PendingArchives {
	readonly dir: string;

	constructor(dataDir: string) {
		this.dir = join(dataDir, PENDING_ARCHIVE_DIR);
	}

	/** 操作的归档文件。 */
	path(id: string): string {
		return join(this.dir, `${id}.sflypkg`);
	}

	/**
	 * 把请求体按流写进临时文件，边写边算 sha256；超过 `limit` 字节时删掉临时文件、抛和框架一样的 413（`FST_ERR_CTP_BODY_TOO_LARGE`）。
	 * 请求带了 `Content-Length` 的，先按它判断（不读就拒绝），读完再核对实际长度（对不上是 400，和框架一样）。
	 */
	async spool(stream: Readable, limit: number, declared?: number): Promise<SpooledArchive> {
		if (declared !== undefined && declared > limit)
			throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
		await mkdir(this.dir, { recursive: true });
		const file = join(this.dir, `${randomBytes(12).toString("hex")}.part`);
		const hash = createHash("sha256");
		let size = 0;
		// 先建好文件再开始读：交给写入流去打开的话，出错时文件可能在下面删掉之后才被它建出来，留下没人管的临时文件。
		const handle = await open(file, "wx");
		try {
			await pipeline(
				stream,
				async function* (source: AsyncIterable<Buffer>) {
					for await (const chunk of source) {
						size += chunk.byteLength;
						if (size > limit) throw new errorCodes.FST_ERR_CTP_BODY_TOO_LARGE();
						hash.update(chunk);
						yield chunk;
					}
				},
				handle.createWriteStream(),
			);
			if (declared !== undefined && declared !== size) {
				throw new errorCodes.FST_ERR_CTP_INVALID_CONTENT_LENGTH();
			}
		} catch (error) {
			await handle.close().catch(() => {});
			await rm(file, { force: true });
			throw error;
		}
		return new SpooledArchive(file, hash.digest("hex"), size);
	}

	/** 登记到操作上：临时文件改名成 `<操作 ID>.sflypkg`。 */
	async keep(spooled: SpooledArchive, id: string): Promise<void> {
		await rename(spooled.file, this.path(id));
	}

	/** 不要了的临时文件（重复提交、没登记上）。 */
	async discard(spooled: SpooledArchive): Promise<void> {
		await rm(spooled.file, { force: true });
	}

	/** 删掉一条操作的归档（没有也不报错）。 */
	async remove(id: string): Promise<void> {
		await rm(this.path(id), { force: true });
	}

	/** 重新算一条操作的归档的 sha256 和大小；文件不在时为 undefined。 */
	async digest(id: string): Promise<{ sha256: string; size: number } | undefined> {
		const file = this.path(id);
		const hash = createHash("sha256");
		let size = 0;
		try {
			for await (const chunk of createReadStream(file)) {
				size += (chunk as Buffer).byteLength;
				hash.update(chunk as Buffer);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		return { sha256: hash.digest("hex"), size };
	}

	/** 读归档当请求体重放。 */
	open(id: string): Readable {
		return createReadStream(this.path(id));
	}

	/**
	 * 删掉没人要的文件：`<ID>.sflypkg` 里 ID 不在 `active`（还待批准、执行中的操作）里的，写到一半的 `.part`，
	 * 都只删比 `now - grace` 更早改过的（正在写、刚写完还没登记的不动）。返回删了几个。
	 */
	async sweep(
		active: (ids: string[]) => Promise<ReadonlySet<string>>,
		now: Date,
		grace = PENDING_ARCHIVE_GRACE_MS,
	): Promise<number> {
		let names: string[];
		try {
			names = await readdir(this.dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw error;
		}
		const old: string[] = [];
		for (const name of names) {
			try {
				const info = await stat(join(this.dir, name));
				if (info.isFile() && info.mtimeMs < now.getTime() - grace) old.push(name);
			} catch {
				// 同时被删掉了。
			}
		}
		const ids = old.flatMap((name) => ARCHIVE_NAME.exec(name)?.[1] ?? []);
		const keep = ids.length === 0 ? new Set<string>() : await active(ids);
		let removed = 0;
		for (const name of old) {
			const id = ARCHIVE_NAME.exec(name)?.[1];
			if (id !== undefined && keep.has(id)) continue;
			if (id === undefined && !name.endsWith(".part")) continue;
			await rm(join(this.dir, name), { force: true });
			removed += 1;
		}
		return removed;
	}
}
