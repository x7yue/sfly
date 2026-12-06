// 本轮配置、扩展加载两组真 pi 用例的共用部分：起服务、写控制文件、逐轮发话、读各个目标。
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventually } from "./eventually.js";
import { modelsJson } from "./fake-model.js";
import { Harness, type HarnessOptions } from "./harness.js";
import { type LeakReport, windowsOf } from "./output-scan.js";

export const KEY = "sk-synth-Zq7Xk93mW2vN8pR4tY6";
const HDR = "hv-synth-Jd5Lc81bF0gH3sQ7uE9";
export const SEC = "se-synth-Rw4Nv72kQ9xYb1Tj5Pc";
export const SEC2 = "s2-synth-Gm6Hd30aZ8wUe4Lx1Vb";
export const VALUES = [KEY, HDR, SEC, SEC2];
export const WINDOWS = windowsOf(VALUES);

/** 两种占位文字。 */
export const OMITTED = "内容未保存";
export const MASK_FAILED = "内容未保存：打码失败";

/** 固定文案：窗口不得出现在其中。 */
export const FIXED_TEXTS = [
	OMITTED,
	MASK_FAILED,
	"[sfly-extension] turn-config-unreadable",
	"[sfly-extension] message-omitted",
	"[sfly-extension] mask-failed",
	"[sfly-extension] failed",
	"[sfly-extension] tools-missing:read",
	"[sfly-extension] tools-missing:bash",
	"[sfly-extension] tools-missing:edit",
	"[sfly-extension] tools-missing:write",
	"助手的工具扩展没有装全（缺：read、bash、edit、write），这个会话起不来",
	"助手的工具扩展没能加载，这个会话起不来",
];

/** 假模型每一轮的回复文字。 */
const echo = (turn: number): string =>
	`好的。值：${KEY} ${HDR} ${SEC}${turn >= 2 ? ` ${SEC2}` : ""}`;
/** 打码之后的样子。 */
export const masked = (turn: number): string =>
	VALUES.reduce((text, value) => text.split(value).join("******"), echo(turn));

/** 模型文件：带一个自定义请求头，值是 {@link HDR}。 */
function modelsWithHeader(baseUrl: string): string {
	const base = JSON.parse(modelsJson({ baseUrl })) as {
		providers: { fake: Record<string, unknown> };
	};
	base.providers.fake.headers = { "X-Extra": "$EXTRA_HDR" };
	return JSON.stringify(base);
}

/** 控制目录：和 `test/support/ext/control.ts` 的 `controlDir()` 同一个目录。 */
const controlDir = (h: Harness): string => join(h.root, "ctl");

/** 起服务：扩展用 `entry`，`spec` 写进控制目录。 */
export async function startHarness(
	entry: string,
	spec: unknown,
	options: Partial<HarnessOptions> = {},
): Promise<Harness> {
	const h = await Harness.start({
		extensionEntry: entry,
		hostEnv: {
			PATH: process.env.PATH,
			FAKE_MODEL_KEY: KEY,
			EXTRA_HDR: HDR,
			SFLY_ASSISTANT_SECRET: "assistant-test-shared-secret-0123456789abcdef",
			UNRELATED: "x",
		},
		...options,
	});
	writeFileSync(h.managerOptions.modelsFile, modelsWithHeader(h.model.baseUrl));
	mkdirSync(controlDir(h), { recursive: true });
	writeSpec(h, spec);
	return h;
}

function writeSpec(h: Harness, spec: unknown): void {
	writeFileSync(join(controlDir(h), "spec.json"), JSON.stringify(spec));
}

/** 控制目录里本轮配置文件的各种形态。 */
export type Control =
	| "one"
	| "both"
	| "missing"
	| "locked"
	| "directory"
	| "bad-json"
	| "truncated"
	| "no-secrets"
	| "mixed";

/** 把本轮配置文件摆成 `kind` 的样子。 */
export function setControl(h: Harness, kind: Control): void {
	const file = join(controlDir(h), "turn.json");
	try {
		chmodSync(file, 0o600);
	} catch {}
	rmSync(file, { recursive: true, force: true });
	if (kind === "one") writeFileSync(file, JSON.stringify({ secrets: [SEC] }));
	if (kind === "both") writeFileSync(file, JSON.stringify({ secrets: [SEC, SEC2] }));
	if (kind === "locked") {
		writeFileSync(file, JSON.stringify({ secrets: [SEC, SEC2] }));
		chmodSync(file, 0o000);
	}
	if (kind === "directory") mkdirSync(file);
	if (kind === "bad-json") writeFileSync(file, `{"secrets":["${SEC}", "${KEY}",,]}`);
	if (kind === "truncated") writeFileSync(file, `{"secrets":["${SEC.slice(0, 14)}`);
	if (kind === "no-secrets") writeFileSync(file, JSON.stringify({ address: "x:1" }));
	if (kind === "mixed") writeFileSync(file, JSON.stringify({ secrets: [SEC, 123] }));
}

/** 等 pi 的原始事件里写到第 `turn` 个 `agent_settled`。 */
async function settled(h: Harness, id: string, turn: number): Promise<void> {
	const path = join(h.dataDir, "sessions", id, "events.jsonl");
	await eventually(() => {
		const text = existsSync(path) ? readFileSync(path, "utf8") : "";
		if (text.split('"type":"agent_settled"').length - 1 < turn) throw new Error("还没写到");
	}, 15_000);
}

export interface Ended {
	outcome: string;
	reason?: string;
}

/** 发 `turns` 轮话（每轮开始前调 `before`），返回每轮的结局和 `turn_end` 原文。 */
export async function runTurns(
	h: Harness,
	id: string,
	turns: number,
	before: (turn: number) => void = () => {},
): Promise<{ ends: Ended[]; texts: string[] }> {
	const ends: Ended[] = [];
	const texts: string[] = [];
	for (let turn = 1; turn <= turns; turn++) {
		before(turn);
		h.model.fallback = [{ text: echo(turn) }];
		const res = await h.prompt(id, {
			turn,
			text: `第 ${turn} 轮`,
			secret_env: { SYNTH_SEC: SEC, SYNTH_SEC2: SEC2 },
		});
		if (res.status !== 202) throw new Error(`第 ${turn} 轮被拒：${res.status}`);
		const end = await h.turnEnd(id, turn, 60_000);
		texts.push(JSON.stringify(end));
		ends.push({ outcome: end.outcome, reason: "reason" in end ? end.reason : undefined });
		await settled(h, id, turn);
	}
	return { ends, texts };
}

const textOf = (report: LeakReport, name: string): string =>
	report.targets.find((t) => t.name === name)?.text ?? "";

interface Block {
	type: string;
	text?: string;
}
interface PiMessage {
	role: string;
	content: Block[];
}

/** pi 退出之后各个目标，按用例里要看的角度整理。 */
export function view(report: LeakReport) {
	const stderr = textOf(report, "file:pi-stderr.log");
	const lines: Record<string, number> = {};
	for (const line of stderr.split("\n")) {
		if (line.startsWith("[sfly-extension] ")) {
			const code = line.slice("[sfly-extension] ".length);
			lines[code] = (lines[code] ?? 0) + 1;
		}
	}
	const events = textOf(report, "file:events.jsonl");
	const session = report.targets
		.filter((t) => t.name.startsWith("file:pi-session/"))
		.map((t) => t.text)
		.join("\n");
	const messages = session
		.split("\n")
		.filter((line) => line.includes('"type":"message"'))
		.map((line) => (JSON.parse(line) as { message: PiMessage }).message);
	const assistant = messages
		.filter((m) => m.role === "assistant")
		.map((m) => m.content.map((b) => b.text ?? "").join(""));
	return {
		stderr,
		lines,
		extensionErrors: events.split("\n").filter((line) => line.includes('"extension_error"')).length,
		assistant,
		session,
		hits: report.targets
			.filter((t) => t.scan.hits.length > 0 || t.scan.full.length > 0)
			.map((t) => t.name),
	};
}
