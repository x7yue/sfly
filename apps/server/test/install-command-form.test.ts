// 安装命令写法检查的夹具，以及仓库里现有安装命令的写法。
import { rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FIXTURES } from "./support/install-command-fixtures.js";
import {
	checkPython,
	checkSource,
	checkTree,
	type Finding,
} from "./support/install-command-form.js";
import { makeTempDir } from "./support/temp-dir.js";

const repoRoot = resolve(import.meta.dirname, "../../..");

let dir = "";
beforeAll(async () => {
	dir = await makeTempDir("install-command-form-");
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

function checkFixture(file: string, src: string): Finding[] {
	if (!file.endsWith(".py")) return checkSource(file, src);
	const path = join(dir, file);
	writeFileSync(path, src);
	return checkPython(path);
}

describe("安装命令的写法：夹具", () => {
	it("夹具名不重复", () => {
		const names = FIXTURES.map((fx) => fx.n.split(" ")[0]);
		expect(new Set(names).size).toBe(names.length);
	});

	for (const fx of FIXTURES) {
		const expected = fx.e === 0 ? "合格" : `不合格（${fx.k ?? "形式"}）`;
		it(`${fx.n}：${expected}`, () => {
			const kinds = checkFixture(fx.f, fx.s).map((found) => found.kind);
			if (fx.e === 0) expect(kinds).toEqual([]);
			else expect(kinds).toContain(fx.k ?? "形式");
		});
	}
});

// 仓库里认出的合格写法：文件 → 个数（只许多不许少：取文字的办法坏了、什么都没看到时，这一项先红）
const ACCEPTED_AT_LEAST: Record<string, number> = {
	"apps/server/src/agent-binaries/install.sh": 1,
	"apps/web/src/agents/credentials/credential-command.ts": 1,
	"docs/guide/install-agent.md": 6,
	"sdk/python/src/sfly/cli/agent.py": 2,
};

describe("安装命令的写法：仓库里的文件", () => {
	let tree: ReturnType<typeof checkTree>;
	beforeAll(() => {
		tree = checkTree(repoRoot);
	});

	it("读令牌的写法都合格", () => {
		expect(tree.found.filter((f) => f.kind === "形式")).toEqual([]);
	});

	it("认出的合格写法不少于记录的清单", () => {
		for (const [file, count] of Object.entries(ACCEPTED_AT_LEAST)) {
			expect(tree.accepted[file] ?? 0, file).toBeGreaterThanOrEqual(count);
		}
	});
});
