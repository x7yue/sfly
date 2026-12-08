// 认证的数据库访问测试用的夹具。
import net from "node:net";
import type pg from "pg";
import type { DbTimers } from "../../src/db/auth-gate.js";
import { type Db, databaseOn } from "../../src/db/database.js";
import { CheckedPool } from "../../src/db/transaction-context.js";

export interface AuthDatabase {
	db: Db;
	pool: pg.Pool;
	statements: string[];
	close(): Promise<void>;
}

export function authDatabase(url: string, max: number): AuthDatabase {
	const pool = new CheckedPool({ connectionString: url, max });
	pool.on("error", () => {});
	const statements: string[] = [];
	pool.on("connect", (client) => {
		client.on("error", () => {});
		const query = client.query.bind(client) as (...args: unknown[]) => unknown;
		client.query = ((...args: unknown[]) => {
			const first = args[0];
			statements.push(
				typeof first === "string" ? first : String((first as { text?: string })?.text ?? ""),
			);
			return query(...args);
		}) as typeof client.query;
	});
	return {
		db: databaseOn(pool),
		pool,
		statements,
		close: () => pool.end().catch(() => {}),
	};
}

export class ManualTimers implements DbTimers {
	now = 0;
	readonly delays: number[] = [];
	#pending: Array<{ at: number; callback: () => void; handle: object }> = [];

	set(callback: () => void, ms: number): unknown {
		const handle = {};
		this.delays.push(ms);
		this.#pending.push({ at: this.now + ms, callback, handle });
		return handle;
	}

	clear(handle: unknown): void {
		this.#pending = this.#pending.filter((p) => p.handle !== handle);
	}

	get pending(): number {
		return this.#pending.length;
	}

	advance(ms: number): void {
		const end = this.now + ms;
		for (;;) {
			const next = this.#pending.filter((p) => p.at <= end).sort((a, b) => a.at - b.at)[0];
			if (next === undefined) break;
			this.#pending = this.#pending.filter((p) => p !== next);
			this.now = Math.max(this.now, next.at);
			next.callback();
		}
		this.now = end;
	}
}

export interface BlackholeProxy {
	url(original: string): string;
	blackhole(on: boolean): void;
	close(): Promise<void>;
}

export async function startBlackholeProxy(original: string): Promise<BlackholeProxy> {
	const target = new URL(original);
	let on = false;
	const sockets = new Set<net.Socket>();
	const server = net.createServer((client) => {
		const upstream = net.connect(Number(target.port || 5432), target.hostname);
		sockets.add(client);
		sockets.add(upstream);
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		client.on("end", () => upstream.end());
		upstream.on("end", () => client.end());
		client.on("close", () => {
			sockets.delete(client);
			upstream.destroy();
		});
		upstream.on("close", () => {
			sockets.delete(upstream);
			client.destroy();
		});
		client.on("data", (chunk) => {
			if (!upstream.write(chunk)) client.pause();
			if (on) client.pause();
		});
		upstream.on("drain", () => {
			if (!on) client.resume();
		});
		upstream.on("data", (chunk) => {
			if (!client.write(chunk)) upstream.pause();
			if (on) upstream.pause();
		});
		client.on("drain", () => {
			if (!on) upstream.resume();
		});
		if (on) {
			client.pause();
			upstream.pause();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as net.AddressInfo).port;
	return {
		url(connectionString) {
			const url = new URL(connectionString);
			url.hostname = "127.0.0.1";
			url.port = String(port);
			return url.toString();
		},
		blackhole(next) {
			on = next;
			for (const socket of sockets) {
				if (next) socket.pause();
				else socket.resume();
			}
		},
		async close() {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

export async function aliveBackends(admin: pg.Client, pids: number[]): Promise<number[]> {
	const { rows } = await admin.query<{ pid: number }>(
		"select pid from pg_stat_activity where pid = any($1::int[])",
		[pids],
	);
	return rows.map((row) => row.pid);
}
