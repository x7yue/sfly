#!/usr/bin/env node
// 受控并行运行仓库 lint 检查（`pnpm lint` 与 CI `ts` job 的 lint 子集共用）。
// 所有命令均从 package.json 的 scripts 读取（单一真源），按预计耗时降序调度，
// 以有界并发避免 16GB 本机或 4 核 CI 发生资源争用/OOM；各子项输出隔离缓存，
// 结束时按固定顺序打印耗时与失败详情，任意一项非零则总退出码必为非零。

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 固定展示顺序（与原 package.json 串行列表一致）。
const DEFAULT_TASKS = [
	"lint:ts",
	"lint:conflicts",
	"lint:proto",
	"lint:rust",
	"lint:py",
	"lint:versions",
	"lint:docs",
	"lint:migrations",
	"lint:actions",
	"lint:shell",
	"lint:knip",
	"lint:lines",
];

// 调度权重（越大越先启动，减少长尾拖累总耗时）。
const TASK_WEIGHT = new Map([
	["lint:ts", 100],
	["lint:rust", 90],
	["lint:shell", 80],
	["lint:docs", 70],
	["lint:knip", 60],
	["lint:actions", 50],
	["lint:conflicts", 40],
	["lint:proto", 30],
	["lint:lines", 25],
	["lint:versions", 20],
	["lint:migrations", 15],
	["lint:py", 10],
]);

const DEFAULT_MAX_CONCURRENCY = 4;

function parsePositiveInt(raw, label) {
	if (!/^[1-9][0-9]*$/.test(raw)) {
		throw new Error(`${label} 必须是正整数，收到：${raw}`);
	}
	return Number.parseInt(raw, 10);
}

function parseArgs(argv) {
	let concurrency = null;
	let cwd = DEFAULT_REPO_ROOT;
	let packageJsonPath = null;
	const tasks = [];

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--concurrency" || arg === "-j") {
			const next = argv[i + 1];
			if (next === undefined) {
				throw new Error(`${arg} 缺少正整数参数`);
			}
			concurrency = parsePositiveInt(next, arg);
			i += 1;
		} else if (arg.startsWith("--concurrency=")) {
			concurrency = parsePositiveInt(arg.slice("--concurrency=".length), "--concurrency");
		} else if (arg === "--cwd") {
			const next = argv[i + 1];
			if (next === undefined) {
				throw new Error("--cwd 缺少目录参数");
			}
			cwd = resolve(next);
			i += 1;
		} else if (arg === "--package-json") {
			const next = argv[i + 1];
			if (next === undefined) {
				throw new Error("--package-json 缺少文件路径参数");
			}
			packageJsonPath = resolve(next);
			i += 1;
		} else if (arg === "--help" || arg === "-h") {
			console.log(
				"用法：node scripts/lint-all.mjs [--concurrency N] [--cwd DIR] [--package-json FILE] [lint:* ...]",
			);
			process.exit(0);
		} else if (arg.startsWith("-")) {
			throw new Error(`未知选项：${arg}`);
		} else {
			tasks.push(arg);
		}
	}

	if (concurrency === null) {
		const envVal = process.env.SFLY_LINT_CONCURRENCY?.trim();
		if (envVal) {
			concurrency = parsePositiveInt(envVal, "SFLY_LINT_CONCURRENCY");
		} else {
			const cpus = Math.max(1, availableParallelism());
			concurrency = Math.max(2, Math.min(DEFAULT_MAX_CONCURRENCY, cpus));
		}
	}

	const pkgPath = packageJsonPath ?? join(cwd, "package.json");
	const selected = tasks.length > 0 ? tasks : DEFAULT_TASKS;
	return { concurrency, cwd, pkgPath, tasks: selected };
}

function loadScripts(pkgPath) {
	const raw = readFileSync(pkgPath, "utf8");
	const parsed = JSON.parse(raw);
	if (
		!parsed ||
		typeof parsed !== "object" ||
		!parsed.scripts ||
		typeof parsed.scripts !== "object"
	) {
		throw new Error(`${pkgPath} 缺少有效的 scripts 字段`);
	}
	return parsed.scripts;
}

function buildChildEnv(cwd) {
	const localBin = join(cwd, "node_modules", ".bin");
	const currentPath = process.env.PATH ?? "";
	const nextPath = currentPath ? `${localBin}${delimiter}${currentPath}` : localBin;
	return { ...process.env, PATH: nextPath };
}

function runCommand(name, command, cwd, env) {
	return new Promise((resolveResult) => {
		const startedAt = performance.now();
		const chunks = [];
		const child = spawn("sh", ["-c", command], {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		child.stdout.on("data", (chunk) => chunks.push(chunk));
		child.stderr.on("data", (chunk) => chunks.push(chunk));

		child.on("error", (error) => {
			const elapsedMs = performance.now() - startedAt;
			chunks.push(Buffer.from(`启动失败：${error.message}\n`, "utf8"));
			resolveResult({
				name,
				code: 1,
				signal: null,
				elapsedMs,
				output: Buffer.concat(chunks).toString("utf8"),
			});
		});

		child.on("close", (code, signal) => {
			const elapsedMs = performance.now() - startedAt;
			resolveResult({
				name,
				code,
				signal,
				elapsedMs,
				output: Buffer.concat(chunks).toString("utf8"),
			});
		});
	});
}

async function runWithConcurrency(items, maxConcurrency, worker) {
	const results = new Map();
	const limit = Math.max(1, Math.min(maxConcurrency, items.length));
	let cursor = 0;

	async function loop() {
		while (true) {
			const index = cursor;
			cursor += 1;
			if (index >= items.length) {
				return;
			}
			const item = items[index];
			const result = await worker(item);
			results.set(item.name, result);
		}
	}

	await Promise.all(Array.from({ length: limit }, () => loop()));
	return results;
}

function formatSeconds(ms) {
	return `${(ms / 1000).toFixed(2)}s`;
}

async function main() {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(`lint-all: ${error.message}`);
		process.exit(2);
	}

	const scripts = loadScripts(options.pkgPath);
	const seen = new Set();
	const displayOrder = [];
	for (const name of options.tasks) {
		if (seen.has(name)) continue;
		seen.add(name);
		const command = scripts[name];
		if (typeof command !== "string" || command.trim() === "") {
			console.error(`lint-all: ${options.pkgPath} 中未找到脚本 "${name}"`);
			process.exit(2);
		}
		displayOrder.push({ name, command });
	}

	const scheduleOrder = [...displayOrder].sort((a, b) => {
		const weightDiff = (TASK_WEIGHT.get(b.name) ?? 0) - (TASK_WEIGHT.get(a.name) ?? 0);
		if (weightDiff !== 0) return weightDiff;
		return displayOrder.indexOf(a) - displayOrder.indexOf(b);
	});

	const effectiveConcurrency = Math.min(options.concurrency, scheduleOrder.length);
	const childEnv = buildChildEnv(options.cwd);
	const totalStart = performance.now();

	console.log(`lint: 并行运行 ${displayOrder.length} 项（最大并发 ${effectiveConcurrency}）`);

	const resultMap = await runWithConcurrency(
		scheduleOrder,
		effectiveConcurrency,
		({ name, command }) => runCommand(name, command, options.cwd, childEnv),
	);

	const totalMs = performance.now() - totalStart;
	const failed = [];

	for (const { name } of displayOrder) {
		const res = resultMap.get(name);
		const ok = res.code === 0 && res.signal === null;
		if (ok) {
			console.log(`  ✓ ${name} (${formatSeconds(res.elapsedMs)})`);
		} else {
			const status = res.signal ? `signal ${res.signal}` : `exit ${res.code}`;
			console.log(`  ✗ ${name} (${formatSeconds(res.elapsedMs)}, ${status})`);
			failed.push(res);
		}
	}

	if (failed.length > 0) {
		for (const res of failed) {
			const status = res.signal ? `signal ${res.signal}` : `exit ${res.code}`;
			console.error(`\n--- ${res.name} 失败详情（${status}）---`);
			const text = res.output.trimEnd();
			if (text) {
				console.error(text);
			} else {
				console.error("（无标准输出/标准错误）");
			}
		}
		console.error(
			`\nlint: ${failed.length}/${displayOrder.length} 项失败（总耗时 ${formatSeconds(totalMs)}）`,
		);
		process.exit(1);
	}

	console.log(`lint: 全部通过（${displayOrder.length} 项，总耗时 ${formatSeconds(totalMs)}）`);
}

await main();
