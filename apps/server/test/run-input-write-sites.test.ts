// 写入点扫描：节点输入只经一处记账。扫描器自己的夹具（每种写法一个文件，基底绿、其余红）+ 真实源码上的扫描结果。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";
import { SQL_ALLOW } from "./support/write-site-scan.allow.js";
import {
	type Finding,
	openFixtureProject,
	openProject,
	type Project,
	type SqlAllowEntry,
	scanWriteSites,
} from "./support/write-site-scan.js";

const FIXTURE = join(import.meta.dirname, "fixtures/write-site-scan");
const SERVER = join(import.meta.dirname, "..");

const QUOTA = "src/engine/run-input-quota.ts";
const REWRITE = "src/secrets/ended-run-rewrite.ts";
const REAL_ALLOW = [
	`${QUOTA}:recordTaskInputs`,
	`${QUOTA}:insertTaskWithInputs`,
	`${QUOTA}:insertSubflowStart`,
	`${QUOTA}:insertSucceededTask`,
	`${QUOTA}:endTaskWithOutputs`,
	`${QUOTA}:endTaskCounted`,
	`${REWRITE}:rewriteEndedTaskContent+where-runs`,
	`${REWRITE}:rewriteEndedChainParams+where-runs`,
	"src/engine/engine.ts:trigger+depth-zero",
];

const FIXTURE_ALLOW = [
	"src/quota.ts:recordTaskInputs",
	"src/quota.ts:insertSubflowStart",
	"src/quota.ts:recordTaskInputsText",
	"src/history.ts:rewriteEnded+where-runs",
	"src/history.ts:rewriteNoCondition+where-runs",
	"src/trigger.ts:triggerRoot+depth-zero",
	"src/trigger.ts:triggerNested+depth-zero",
	"src/trigger.ts:triggerNoDepth+depth-zero",
];

const fixtureSqlAllow = JSON.parse(
	readFileSync(join(FIXTURE, "sql-allow.json.fixture"), "utf8"),
) as SqlAllowEntry[];

/** 第 5 轮新增的夹具：不只要报红，还要因为对应的那条规则报红（否则别的规则顺带报红会盖住这一条没生效）。 */
const NAMES_TASKS = "静态文本同时提到 tasks 和 inputs";
const NAMES_CHAIN = "静态文本同时提到 chain_instances 和 params";
const SLOT_WHY = "可能拼成受计量的表名或列名";
const NOT_DRIZZLE_TAG = "标签不是从 drizzle-orm 导入的 sql";
const NOT_DRIZZLE_SYMBOL = "sql 不是从 drizzle-orm 导入的符号";
const CALL_UNPROVEN = "函数调用的返回值，无法证明";
const ROUND5_WHY: Record<string, string> = {
	"44-concat-three-literals": NAMES_TASKS,
	"45-template-static-split": NAMES_TASKS,
	"46-raw-nested-template": NAMES_TASKS,
	"47-join-literal-split": NAMES_TASKS,
	"48-quoted-upper-case": NAMES_TASKS,
	"49-comments-split-names": NAMES_TASKS,
	"50-unknown-slot-inside-name": SLOT_WHY,
	"51-unknown-slot-after-prefix": SLOT_WHY,
	"52-unknown-slot-before-suffix": SLOT_WHY,
	"53-nested-sql-fragments": NAMES_TASKS,
	"54-chain-instances-split": NAMES_CHAIN,
	"55-local-sql-function": NOT_DRIZZLE_TAG,
	"56-parameter-named-sql": CALL_UNPROVEN,
	"57-inner-shadow": CALL_UNPROVEN,
	"58-destructured-raw": CALL_UNPROVEN,
	"59-repo-reexport": NOT_DRIZZLE_TAG,
	"60-local-raw-in-interpolation": NOT_DRIZZLE_SYMBOL,
	"61-local-tag-in-interpolation": NOT_DRIZZLE_SYMBOL,
	"62-assigned-alias": CALL_UNPROVEN,
	"63-concat-outside-sink": "sql 文本静态文本同时提到 tasks 和 inputs",
	"64-raw-split-outside-sink": "sql 文本静态文本同时提到 tasks 和 inputs",
	"65-double-quoted-split": NAMES_TASKS,
	"66-backtick-split": NAMES_TASKS,
	"67-wrapped-pieces": NAMES_TASKS,
	"68-literal-inside-unproven-call": NAMES_TASKS,
	"69-line-comments-split-names": NAMES_TASKS,
	"70-outputs-direct-set": "写 tasks.outputs",
	"71-outputs-insert": "写 tasks.outputs",
	"72-outputs-computed-key": "写 tasks.outputs",
	"73-outputs-text-update": "静态文本同时提到 tasks 和 outputs",
	"74-outputs-text-concat": "静态文本同时提到 tasks 和 outputs",
	"75-outputs-spread-typed": "写 tasks.outputs",
	"76-error-message-set": "写 tasks.error_message",
	"77-error-location-insert": "写 tasks.error_location",
	"78-error-message-text-update": "静态文本同时提到 tasks 和 error_message",
	"79-error-location-text-concat": "静态文本同时提到 tasks 和 error_location",
	"80-error-message-spread-typed": "写 tasks.error_message",
	"81-error-location-set": "写 tasks.error_location",
	"82-error-location-text-update": "静态文本同时提到 tasks 和 error_location",
	"83-error-location-spread-typed": "写 tasks.error_location",
};

const reds = (findings: Finding[]) => findings.filter((f) => f.kind === "red");
const inFile = (findings: Finding[], file: string) =>
	findings.filter((f) => f.at.startsWith(`${file}:`));
const ofFn = (findings: Finding[], fn: string) => findings.filter((f) => f.fn === fn);

describe("写入点扫描：夹具", () => {
	let project: Project;
	let scanned: Finding[];
	let sqlScanned: Finding[];

	beforeAll(() => {
		project = openFixtureProject(FIXTURE);
		scanned = scanWriteSites({ root: FIXTURE, project, allow: FIXTURE_ALLOW });
		sqlScanned = scanWriteSites({ root: FIXTURE, project, sqlAllow: fixtureSqlAllow });
	}, 120_000);

	const cases = readdirSync(join(FIXTURE, "src/cases"))
		.map((name) => name.replace(/\.fixture$/, ""))
		.sort();

	it("夹具齐全：基底之外每种写法一个文件", () => {
		expect(cases[0]).toMatch(/^00-/);
		expect(cases.length).toBeGreaterThanOrEqual(79);
	});

	it("基底文件里的合法写法全部通过，没有红", () => {
		expect(reds(inFile(scanned, "src/cases/00-green.ts"))).toEqual([]);
		expect(inFile(scanned, "src/cases/00-green.ts").length).toBeGreaterThan(0);
	});

	it.each(cases.filter((c) => !c.startsWith("00-")))("%s 报红", (name) => {
		expect(reds(inFile(scanned, `src/cases/${name}`)).length).toBeGreaterThan(0);
	});

	it.each(Object.entries(ROUND5_WHY))("%s 因为对应的规则报红", (name, why) => {
		const messages = reds(inFile(scanned, `src/cases/${name}.ts`)).map((f) => f.why);
		expect(
			messages.some((m) => m.includes(why)),
			messages.join("\n"),
		).toBe(true);
	});

	it.each([
		"inputs",
		"outputs",
		"error_message",
		"error_location",
	])("受计量的列 %s：只写这一列的夹具（属性、静态文本）都报红，信息点名这一列", (column) => {
		const messages = reds(scanned).map((f) => f.why);
		expect(messages.some((m) => m.includes(`写 tasks.${column}`))).toBe(true);
		expect(messages.some((m) => m.includes(`静态文本同时提到 tasks 和 ${column}`))).toBe(true);
	});

	it("放行的写入点里新写的原始 SQL 照样按文本检查报红，不被写入点的放行盖过", () => {
		const list = ofFn(scanned, "recordTaskInputsText");
		expect(list.map((f) => f.kind)).toEqual(["red"]);
		expect(list[0]?.why).toContain("静态文本同时提到 tasks 和 inputs");
	});

	it("放行表按（文件，函数）放行写入点；放行位置缺条件或没写字面量 0 的 depth 照样红", () => {
		const kinds = (fn: string) => ofFn(scanned, fn).map((f) => f.kind);
		expect(kinds("recordTaskInputs")).toEqual(["allow"]);
		expect(kinds("insertSubflowStart")).toEqual(["allow"]);
		expect(kinds("rewriteEnded")).toEqual(["allow"]);
		expect(kinds("sneaky")).toEqual(["red"]);
		expect(kinds("rewriteNoCondition")).toEqual(["red"]);
		expect(ofFn(scanned, "rewriteNoCondition")[0]?.why).toContain("已结束条件");
		expect(kinds("triggerRoot")).toEqual(["allow"]);
		expect(kinds("triggerNested")).toEqual(["red"]);
		expect(kinds("triggerNoDepth")).toEqual(["red"]);
		expect(ofFn(scanned, "triggerNoDepth")[0]?.why).toContain("depth");
	});

	describe("放行 SQL 片段的放行表", () => {
		const summary = (fn: string) =>
			ofFn(sqlScanned, fn)
				.map((f) => `${f.kind}:${f.why.split("：")[0]}`)
				.sort();

		it("文本、函数、次数都对得上的片段放行", () => {
			expect(summary("allowedOk")).toEqual([
				"allow:execute(…) 的参数不是封闭形式的 SQL",
				"allow:execute(…) 的参数不是封闭形式的 SQL",
			]);
			expect(summary("allowedControl")).toEqual(["allow:execute(…) 的参数不是封闭形式的 SQL"]);
		});

		it("次数不对、文本对不上、函数没了的放行项报红，并说明是放行项失效", () => {
			expect(ofFn(sqlScanned, "allowedCount").map((f) => f.kind)).toEqual(["red"]);
			expect(ofFn(sqlScanned, "allowedCount")[0]?.why).toContain("命中次数不对（期望 2，实际 1）");
			expect(ofFn(sqlScanned, "allowedStale").map((f) => f.kind)).toEqual(["red"]);
			expect(ofFn(sqlScanned, "gone").map((f) => f.kind)).toEqual(["red"]);
			expect(ofFn(sqlScanned, "gone")[0]?.why).toContain("放行项失效");
		});

		it("放行函数里新增的、没列在表里的片段报红，不被已有的放行项带过", () => {
			const added = ofFn(sqlScanned, "allowedNew");
			expect(added.map((f) => f.kind).sort()).toEqual(["allow", "red"]);
			expect(added.find((f) => f.kind === "red")?.why).toContain("新增命中，没在放行表里");
			const changed = ofFn(sqlScanned, "allowedTextChanged");
			expect(changed.map((f) => f.kind)).toEqual(["red", "red"]);
			expect(changed.map((f) => f.why).join("\n")).toContain("新增命中，没在放行表里");
			expect(changed.map((f) => f.why).join("\n")).toContain("放行项失效");
		});

		it("放行项里的拼接，未知部分紧邻受计量名的一段时也在放行之前报红", () => {
			const list = ofFn(sqlScanned, "allowedSlot");
			expect(list.map((f) => f.kind).sort()).toEqual(["allow", "red"]);
			expect(list.find((f) => f.kind === "red")?.why).toContain("可能拼成受计量的表名或列名");
		});

		it("不在放行表里的函数里同样的片段照旧报红", () => {
			expect(ofFn(sqlScanned, "unlisted").map((f) => f.kind)).toEqual(["red"]);
		});

		it("静态文本写了 tasks.inputs 或 chain_instances.params 的 SQL，放行表也放不过去", () => {
			for (const fn of [
				"allowedWriteTasks",
				"allowedWriteChain",
				"allowedWriteRaw",
				"allowedConcat",
			]) {
				const list = ofFn(sqlScanned, fn);
				expect(list.map((f) => f.kind).sort(), fn).toEqual(["allow", "red"]);
				expect(list.find((f) => f.kind === "red")?.why, fn).toContain("静态文本同时提到");
			}
		});
	});
});

describe("写入点扫描：真实源码", () => {
	let project: Project;
	let scanned: Finding[];

	beforeAll(() => {
		project = openProject(SERVER);
		scanned = scanWriteSites({
			root: SERVER,
			project,
			allow: REAL_ALLOW,
			sqlAllow: SQL_ALLOW,
		});
	}, 120_000);

	it("没有红：写 tasks.inputs、tasks.outputs 和 chain_instances.params 的位置都在放行表里，放行表里的项都还对得上", () => {
		expect(reds(scanned).map((f) => `${f.at} ${f.fn}: ${f.why}`)).toEqual([]);
	});

	it("放行的写入点就是记账模块和已结束运行的改写，加上主链的触发", () => {
		const writes = scanned
			.filter((f) => f.kind === "allow" && !f.why.includes("不是封闭形式"))
			.map((f) => `${f.at.split(":")[0]}:${f.fn}`);
		expect([...new Set(writes)].sort()).toEqual(
			[
				`${QUOTA}:endTaskWithOutputs`,
				`${QUOTA}:endTaskCounted`,
				`${QUOTA}:insertSubflowStart`,
				`${QUOTA}:insertSucceededTask`,
				`${QUOTA}:insertTaskWithInputs`,
				`${QUOTA}:recordTaskInputs`,
				`${REWRITE}:rewriteEndedChainParams`,
				`${REWRITE}:rewriteEndedTaskContent`,
				"src/engine/engine.ts:trigger",
			].sort(),
		);
	});

	const sourceFiles = () =>
		project.program
			.getSourceFiles()
			.filter((sf) => sf.fileName.startsWith(`${join(SERVER, "src")}/`));

	it("run_quotas 只在记账模块和表定义里出现", () => {
		const hits = sourceFiles()
			.filter((sf) => sf.text.includes("run_quotas"))
			.map((sf) => relative(SERVER, sf.fileName))
			.sort();
		expect(hits).toEqual(["src/db/run-schema.ts", QUOTA]);
	});

	it("记账模块的调用方只在引擎里，已结束运行的改写只由历史打码调用", () => {
		const importers = (module: string) =>
			sourceFiles()
				.filter((sf) => new RegExp(`from "[^"]*/${module}\\.js"`).test(sf.text))
				.map((sf) => relative(SERVER, sf.fileName))
				.sort();
		for (const file of importers("run-input-quota")) expect(file).toMatch(/^src\/engine\//);
		expect(importers("ended-run-rewrite")).toEqual(["src/secrets/history-runs.ts"]);
	});

	it("引擎里记终态任务的行类型不含 inputs、outputs、errorMessage、errorLocation，这条路径写不了输入、结果和失败文字", () => {
		const { checker } = project;
		const engine = sourceFiles().find((sf) => sf.fileName.endsWith("src/engine/engine.ts"));
		expect(engine).toBeDefined();
		let method: ts.MethodDeclaration | undefined;
		const visit = (node: ts.Node) => {
			if (ts.isMethodDeclaration(node) && node.name.getText() === "#insertEnded") method = node;
			ts.forEachChild(node, visit);
		};
		if (engine) visit(engine);
		const row = method?.parameters.find((p) => p.name.getText() === "row");
		expect(row).toBeDefined();
		const type = checker.getTypeAtLocation(row as ts.ParameterDeclaration);
		const parts = type.isIntersection() || type.isUnion() ? type.types : [type];
		expect(parts.some((t) => t.getStringIndexType() !== undefined)).toBe(false);
		for (const t of parts) {
			for (const name of ["inputs", "outputs", "errorMessage", "errorLocation"]) {
				expect(checker.getPropertyOfType(t, name)).toBeUndefined();
			}
		}
	});

	it("已有任务的终态（endTask）不带结果也不带文字：成功和带文字的终态只经记账模块", () => {
		const { checker } = project;
		const step = sourceFiles().find((sf) => sf.fileName.endsWith("src/engine/step.ts"));
		expect(step).toBeDefined();
		let end: ts.ParameterDeclaration | undefined;
		const visit = (node: ts.Node) => {
			if (ts.isFunctionDeclaration(node) && node.name?.text === "endTask") {
				end = node.parameters.find((p) => p.name.getText() === "end");
			}
			ts.forEachChild(node, visit);
		};
		if (step) visit(step);
		expect(end).toBeDefined();
		const type = checker.getTypeAtLocation(end as ts.ParameterDeclaration);
		const parts = type.isUnion() ? type.types : [type];
		for (const t of parts) {
			for (const name of ["outputs", "kind", "message", "location"]) {
				expect(checker.getPropertyOfType(t, name)).toBeUndefined();
			}
			expect(t.getStringIndexType()).toBeUndefined();
		}
		const statuses = parts.map((t) =>
			checker.typeToString(
				checker.getTypeOfSymbol(checker.getPropertyOfType(t, "status") as ts.Symbol),
			),
		);
		expect(statuses).not.toContain('"success"');
	});
});
