// 能力端口票据的管理命令（#504），在控制面所在的主机或容器里执行，要读得到数据目录里的 secrets.key：
//   node main.mjs peer-ticket <项目> <Agent> [--minutes N]   给这台 Agent 签一张短期票据（默认 10 分钟，最长 60），印在标准输出
//   node main.mjs rotate-peer-key [--revoke-old]           轮换签名钥匙（见 PeerTickets 的 rotatePeerKey）
// 签票据的能力只留在碰得到钥匙文件的人手里，不开网络上能调的签发入口。每次签发在数据目录的 peer-tickets.log 记一行（谁、给哪台、到期时间）。
import { appendFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { systemClock } from "../clock.js";
import { openDatabase } from "../db/database.js";
import { agents } from "../db/schema.js";
import { vaultKey } from "../db/vault-schema.js";
import { parseProjectId } from "../projects/project-id.js";
import { openVaultKey } from "../secrets/vault-key.js";
import { describeError } from "../util/output.js";
import { PeerKeyLimitError, PeerTickets, rotatePeerKey } from "./peer-tickets.js";

export const PEER_TICKET_LOG = "peer-tickets.log";
const DEFAULT_MINUTES = 10;
const MAX_MINUTES = 60;

export interface PeerTicketIo {
	databaseUrl: string;
	dataDir: string;
	stdout: NodeJS.WritableStream;
	stderr: NodeJS.WritableStream;
	/** 执行命令的系统用户，记进签发日志；默认取当前用户（经 sudo 时带上原来的用户）。 */
	operator?: string;
	now?: () => Date;
}

const USAGE = [
	"用法：node main.mjs peer-ticket <项目> <Agent> [--minutes N]",
	`  给这台 Agent 签一张能力端口的票据，默认 ${DEFAULT_MINUTES} 分钟、最长 ${MAX_MINUTES} 分钟，印在标准输出。`,
	"      node main.mjs rotate-peer-key [--revoke-old]",
	"  轮换签名钥匙：新钥匙 2 分钟后启用，旧钥匙签过的票据到期前照样有效；--revoke-old 让旧钥匙立即失效（钥匙泄露时用）。",
	"  连的是 DATABASE_URL 指向的数据库，读 SFLY_DATA_DIR 里的 secrets.key。",
].join("\n");

function currentOperator(): string {
	const sudo = process.env.SUDO_USER;
	const user = userInfo().username;
	return sudo ? `${user}（sudo，原用户 ${sudo}）` : user;
}

/** 命令的退出码：0 成功，1 失败，2 用法不对。`command` 是 `peer-ticket` 或 `rotate-peer-key`。 */
export async function runPeerTicketCommand(
	command: "peer-ticket" | "rotate-peer-key",
	argv: string[],
	io: PeerTicketIo,
): Promise<number> {
	const fail = (text: string) => io.stderr.write(`${text}\n`);
	const parsed = parse(command, argv);
	if (typeof parsed === "string") {
		fail(`${parsed}\n${USAGE}`);
		return 2;
	}
	const now = io.now ?? (() => systemClock.now());
	const database = openDatabase(io.databaseUrl, () => {});
	try {
		const db = database.db;
		let key: Buffer;
		try {
			const [recorded] = await db.select().from(vaultKey);
			if (recorded === undefined) {
				fail("控制面还没有在这个数据库上启动过：先启动一次控制面（它生成 secrets.key 和签名钥匙）");
				return 1;
			}
			key = await openVaultKey(io.dataDir, db);
		} catch (error) {
			fail(`读不了钥匙：${describeError(error)}`);
			return 1;
		}
		if (parsed.kind === "rotate") {
			let rotated: Awaited<ReturnType<typeof rotatePeerKey>>;
			try {
				rotated = await rotatePeerKey(db, key, now(), parsed.revokeOld);
			} catch (error) {
				if (!(error instanceof PeerKeyLimitError)) throw error;
				fail(`没有轮换：${error.message}`);
				return 1;
			}
			io.stdout.write(
				`新钥匙 ${rotated.kid} 在 ${rotated.activatesAt.toISOString()} 启用；旧钥匙在 ${rotated.retiresAt.toISOString()} 停用。` +
					"在线的 Agent 最晚 30 秒后收到新公钥。\n",
			);
			return 0;
		}
		const project = parseProjectId(parsed.project);
		const [agent] = project
			? await db
					.select({ name: agents.name })
					.from(agents)
					.where(and(eq(agents.name, parsed.agent), eq(agents.projectId, project)))
			: [];
		if (agent === undefined) {
			fail(`项目 ${parsed.project} 里没有登记过 Agent ${parsed.agent}`);
			return 1;
		}
		const at = now();
		const expiresAt = new Date(at.getTime() + parsed.minutes * 60_000);
		const operator = io.operator ?? currentOperator();
		const ticket = (await PeerTickets.open(db, key, at)).sign(
			{
				project: parsed.project,
				audience: parsed.agent,
				subject: `admin:${operator}`,
				expiresAt,
			},
			at,
		);
		const line = {
			at: at.toISOString(),
			operator,
			project: parsed.project,
			agent: parsed.agent,
			expires_at: expiresAt.toISOString(),
		};
		// 先记日志再给票据：日志写不了就不签出去。
		await appendFile(join(io.dataDir, PEER_TICKET_LOG), `${JSON.stringify(line)}\n`, {
			mode: 0o600,
		});
		fail(
			`已给项目 ${parsed.project} 的 Agent ${parsed.agent} 签了一张票据，${expiresAt.toISOString()} 到期（记在 ${PEER_TICKET_LOG}）`,
		);
		io.stdout.write(`${ticket}\n`);
		return 0;
	} catch (error) {
		fail(`失败（没有签出票据）：${describeError(error)}`);
		return 1;
	} finally {
		await database.close().catch(() => {});
	}
}

type Parsed =
	| { kind: "ticket"; project: string; agent: string; minutes: number }
	| { kind: "rotate"; revokeOld: boolean };

function parse(command: "peer-ticket" | "rotate-peer-key", argv: string[]): Parsed | string {
	if (command === "rotate-peer-key") {
		const unknown = argv.filter((arg) => arg !== "--revoke-old");
		if (unknown.length > 0) return `不认识的参数：${unknown.join(" ")}`;
		return { kind: "rotate", revokeOld: argv.includes("--revoke-old") };
	}
	const names: string[] = [];
	let minutes = DEFAULT_MINUTES;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (arg === "--minutes") {
			const value = Number(argv[++i]);
			if (!Number.isInteger(value) || value < 1 || value > MAX_MINUTES) {
				return `--minutes 要是 1 到 ${MAX_MINUTES} 的整数`;
			}
			minutes = value;
		} else if (arg.startsWith("--")) {
			return `不认识的参数：${arg}`;
		} else {
			names.push(arg);
		}
	}
	const [project, agent] = names;
	if (project === undefined || agent === undefined || names.length > 2) {
		return "要给项目和 Agent 名称";
	}
	return { kind: "ticket", project, agent, minutes };
}
