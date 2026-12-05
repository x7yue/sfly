import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { packageArchive, packageMetadata, publishInit } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const agent = { type: "string", "x-sfly-type": "agent" };
const wide = (count: number, name = "wide") => ({
	name,
	title: name,
	entry: `demo.nodes:${name}`,
	inputs: {
		type: "object",
		properties: Object.fromEntries(Array.from({ length: count }, (_, i) => [`a${i}`, agent])),
	},
	outputs: { type: "object", properties: {} },
});
const archive = (name: string, nodes: unknown[]) =>
	packageArchive(packageMetadata({ name, version: "1.0.0", nodes }));

describe("发布节点包：「Agent」类型的输入的个数上限", () => {
	let cp: TestControlPlane;
	beforeAll(async () => {
		cp = await startTestControlPlane();
	});
	afterAll(async () => {
		await cp.close();
	});

	const publish = (bytes: Uint8Array) => cp.fetch("/projects/default/packages", publishInit(bytes));

	it("正好上限个可以发布", async () => {
		expect((await publish(archive("limit-ok", [wide(64)]))).status).toBe(201);
	});

	it("多一个就拒绝：指出节点和上限，包没有存下来", async () => {
		const res = await publish(archive("limit-over", [wide(65)]));
		expect(res.status).toBe(400);
		expect(JSON.stringify(await res.json())).toContain(
			"节点 wide 的「Agent」类型的输入超过上限 64 个",
		);
		expect((await cp.fetch("/projects/default/packages/limit-over")).status).toBe(404);
	});

	it("声明得再多也只是拒绝", async () => {
		const res = await publish(archive("limit-huge", [wide(5000)]));
		expect(res.status).toBe(400);
	});

	it("只要有一个节点类型超限整个包都不能发布", async () => {
		const res = await publish(archive("limit-mixed", [wide(2, "small"), wide(65, "big")]));
		expect(res.status).toBe(400);
		expect(JSON.stringify(await res.json())).toContain("节点 big 的");
	});
});
