// 只读检测器自己的自检（support/write-footprint.ts）：它必须真的看得见写。
//
// 「声明为只读的接口真的不写库」（read-only-routes.test.ts）只有在检测器看得见写的时候才说明问题：
// 这里先证明它对数据库的写（新建行、写回同样的值）、对数据目录的变化（多了、改了、少了文件）都报得出来，
// 什么都不做时前后一样。
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiClient } from "./support/api-client.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";
import { diffFootprints, settledFootprint, takeFootprint } from "./support/write-footprint.js";

describe("只读检测器自己看得见写", () => {
	let cp: TestControlPlane;

	beforeAll(async () => {
		cp = await startTestControlPlane();
	});

	afterAll(async () => {
		await cp?.close();
	});

	const footprint = () => takeFootprint(cp.database.url, cp.dataDir);
	const settled = () => settledFootprint(cp.database.url, cp.dataDir);

	it("有副作用的请求：新建场景", async () => {
		const before = await settled();
		await new ApiClient(cp).createOrchestration("多出来的场景");
		const changes = diffFootprints(before, await settled());
		expect(changes.join("\n")).toContain("表 orchestrations");
	});

	it("写回同样的值也看得见", async () => {
		const before = await settled();
		const client = new pg.Client({ connectionString: cp.database.url });
		await client.connect();
		try {
			await client.query("UPDATE orchestrations SET name = name");
		} finally {
			await client.end();
		}
		const changes = diffFootprints(before, await settled());
		expect(changes.join("\n")).toContain("表 orchestrations");
	});

	it("数据目录里多了、改了、少了文件也看得见", async () => {
		const before = await settled();
		const file = join(cp.dataDir, "stray.txt");
		await writeFile(file, "a");
		const withFile = await footprint();
		expect(diffFootprints(before, withFile)).toEqual(["数据目录新增文件 stray.txt"]);
		await writeFile(file, "abc");
		expect(diffFootprints(withFile, await footprint())).toEqual([
			"数据目录的文件 stray.txt 被改过",
		]);
		await rm(file);
		expect(diffFootprints(withFile, await footprint())).toEqual([
			"数据目录的文件 stray.txt 被删了",
		]);
		expect(diffFootprints(before, await footprint())).toEqual([]);
	});

	it("什么都不做，前后一样", async () => {
		const before = await settled();
		expect(diffFootprints(before, await settled())).toEqual([]);
	});
});
