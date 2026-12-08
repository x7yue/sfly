// 认证里的数据库访问的写法检查。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const AUTH_FILE = join(import.meta.dirname, "../src/agents/agent-auth.ts");
const CHECKED = ["#authenticate", "#standing", "#ownerDisabled"];
const UNCHECKED = ["recheck"];

const isStepCall = (node: ts.Node | undefined): boolean => {
	if (node === undefined || !ts.isExpressionStatement(node)) return false;
	const awaited = node.expression;
	if (!ts.isAwaitExpression(awaited) || !ts.isCallExpression(awaited.expression)) return false;
	const call = awaited.expression;
	return (
		ts.isPropertyAccessExpression(call.expression) &&
		ts.isIdentifier(call.expression.expression) &&
		call.expression.expression.text === "check" &&
		call.expression.name.text === "step" &&
		call.arguments.length === 0
	);
};

function methodName(member: ts.ClassElement): string | undefined {
	if (!ts.isMethodDeclaration(member)) return undefined;
	return member.name.getText();
}

function querySites(body: ts.Node): ts.Node[] {
	const sites: ts.Node[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isIdentifier(node) &&
			(node.text === "db" || node.text === "tx") &&
			ts.isPropertyAccessExpression(node.parent) &&
			node.parent.expression === node
		) {
			sites.push(node);
		}
		if (ts.isPropertyAccessExpression(node) && node.name.text === "requireAgentCredential") {
			sites.push(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(body);
	return sites;
}

function enclosingStatement(node: ts.Node): ts.Node | undefined {
	for (let current: ts.Node | undefined = node; current?.parent; current = current.parent) {
		if (ts.isBlock(current.parent) || ts.isSourceFile(current.parent)) return current;
	}
	return undefined;
}

function precededByStep(node: ts.Node): boolean {
	const statement = enclosingStatement(node);
	const block = statement?.parent;
	if (!statement || !block || !(ts.isBlock(block) || ts.isSourceFile(block))) return false;
	const index = block.statements.indexOf(statement as ts.Statement);
	return index > 0 && isStepCall(block.statements[index - 1]);
}

function callsWithoutStep(body: ts.Node, names: string[]): ts.Node[] {
	const found: ts.Node[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isCallExpression(node) &&
			ts.isPropertyAccessExpression(node.expression) &&
			names.includes(node.expression.name.getText()) &&
			!node.arguments.some((arg) => ts.isIdentifier(arg) && arg.text === "check")
		) {
			found.push(node);
		}
		ts.forEachChild(node, visit);
	};
	visit(body);
	return found;
}

function readsPool(body: ts.Node): ts.Node[] {
	const found: ts.Node[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isPropertyAccessExpression(node) && node.name.text === "db") found.push(node);
		ts.forEachChild(node, visit);
	};
	visit(body);
	return found;
}

interface Violation {
	method: string;
	text: string;
}

function scan(source: string, checked: string[]): { violations: Violation[]; seen: string[] } {
	const file = ts.createSourceFile("subject.ts", source, ts.ScriptTarget.Latest, true);
	const violations: Violation[] = [];
	const seen: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isClassDeclaration(node)) {
			for (const member of node.members) {
				const name = methodName(member);
				if (name === undefined || !ts.isMethodDeclaration(member) || !member.body) continue;
				if (!checked.includes(name)) continue;
				seen.push(name);
				for (const site of querySites(member.body)) {
					if (!precededByStep(site)) violations.push({ method: name, text: site.parent.getText() });
				}
				for (const call of callsWithoutStep(member.body, checked)) {
					violations.push({ method: name, text: call.getText() });
				}
				for (const read of readsPool(member.body)) {
					violations.push({ method: name, text: read.getText() });
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return { violations, seen };
}

function methodsWithQueries(source: string): string[] {
	const file = ts.createSourceFile("subject.ts", source, ts.ScriptTarget.Latest, true);
	const names: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isClassDeclaration(node)) {
			for (const member of node.members) {
				const name = methodName(member);
				if (name === undefined || !ts.isMethodDeclaration(member) || !member.body) continue;
				if (querySites(member.body).length > 0) names.push(name);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return names;
}

describe("认证里的数据库访问写法", () => {
	const source = readFileSync(AUTH_FILE, "utf8");

	it("认证的方法里每条数据库访问都符合写法", () => {
		const { violations, seen } = scan(source, CHECKED);
		expect(seen.sort()).toEqual([...CHECKED].sort());
		expect(violations).toEqual([]);
	});

	it("别的方法不发数据库访问，除了登记的那一个", () => {
		expect(methodsWithQueries(source).sort()).toEqual([...CHECKED, ...UNCHECKED].sort());
	});

	it("认证的方法只用传进来的连接工作，不自己另取连接", () => {
		const { violations } = scan(source, CHECKED);
		expect(violations.filter((v) => v.text.includes("deps.db"))).toEqual([]);
	});

	describe("扫描器自己", () => {
		const wrap = (body: string): string => `
			class Subject {
				async #authenticate(db: Db, check: Check) {
					${body}
				}
			}`;
		const flagged = (body: string): number => scan(wrap(body), ["#authenticate"]).violations.length;

		it("符合写法的访问不报", () => {
			expect(flagged("await check.step(); const [row] = await db.select().from(t);")).toBe(0);
			expect(
				flagged(
					"await check.step(); if (await this.deps.requireAgentCredential?.(db)) { return 1; }",
				),
			).toBe(0);
		});

		it("不符合写法的访问报", () => {
			expect(flagged("const [row] = await db.select().from(t);")).toBeGreaterThan(0);
			expect(
				flagged("await check.step(); await db.update(t); await db.update(t);"),
			).toBeGreaterThan(0);
			expect(
				flagged("if (await this.deps.requireAgentCredential?.(db)) { return 1; }"),
			).toBeGreaterThan(0);
		});

		it("中间隔着别的语句也报", () => {
			expect(
				flagged("await check.step(); const x = 1; await db.select().from(t);"),
			).toBeGreaterThan(0);
		});

		it("不符合写法的调用不算", () => {
			expect(flagged("check.step(); await db.select().from(t);")).toBeGreaterThan(0);
			expect(flagged("await check.step(1); await db.select().from(t);")).toBeGreaterThan(0);
		});

		it("写法要求的调用在上一层的块里不算", () => {
			expect(flagged("await check.step(); if (x) { await db.select().from(t); }")).toBeGreaterThan(
				0,
			);
		});

		it("调内部方法时漏传参数就报", () => {
			const source = `
				class Subject {
					async #authenticate(db: Db, check: Check) { await this.#standing(db); }
					async #standing(db: Db, check: Check) { await check.step(); await db.select(); }
				}`;
			expect(scan(source, ["#authenticate", "#standing"]).violations.length).toBeGreaterThan(0);
		});

		it("方法体里另取连接就报", () => {
			expect(flagged("await check.step(); await this.deps.db.select();")).toBeGreaterThan(0);
		});
	});
});
