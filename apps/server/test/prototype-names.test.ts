// 名字是 JavaScript 里原型上的名字（#917 第二部分）：包名 constructor（包名规则放过了它）、输入名和输出名 __proto__。
// `packages[包名]` 在没锁定时会读到原型上的 `Object` 函数，当成锁定了；叫 `__proto__` 的输入、输出在解析时被悄悄去掉。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planRun } from "../src/engine/chain.js";
import { ApiClient } from "./support/api-client.js";
import { FakeAgent } from "./support/fake-agent.js";
import { nodePackageArchive, publishInit, publishPackage } from "./support/package-archive.js";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

const scenario = (packages: Record<string, string>) => ({
	default_agent: "agent-a",
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{ id: "c", kind: "package", package: "constructor", node: "scan", inputs: {} },
	],
	edges: [{ from: "entry", to: "c", kind: "chain" }],
	packages,
});

describe("执行计划：包名叫 constructor、没锁定版本（#917）", () => {
	it("报没有锁定版本（以前把原型上的 Object 函数当成锁定的版本，不报）", () => {
		const plan = planRun({ ...scenario({}), annotations: [] } as never);
		expect(plan).toEqual({ errors: ["node c: package constructor has no locked version"] });
	});
});

describe("控制面：名字是原型上的名字（#917）", () => {
	let cp: TestControlPlane;
	let api: ApiClient;
	let agent: FakeAgent;
	beforeAll(async () => {
		cp = await startTestControlPlane();
		api = new ApiClient(cp);
		await publishPackage(cp, "constructor", "1.0.0", { scan: [] });
		agent = await FakeAgent.connect(cp.grpcUrl, { name: "agent-a" });
	});
	afterAll(async () => {
		await agent.disconnect();
		await cp.close();
	});

	it("触发没锁定 constructor 的场景：拒绝，说没有锁定版本；同一台 Agent 上 constructor@1.0.0 正在执行也不报版本冲突", async () => {
		// 另一个场景锁定了 constructor@1.0.0，它的任务正在 agent-a 上执行。
		const locked = await api.orchestrationWith(scenario({ constructor: "1.0.0" }), "锁定了");
		await api.triggerOk(locked);
		await agent.nextAssign();

		const unlocked = await api.orchestrationWith(scenario({}), "没锁定");
		const res = await api.trigger(unlocked);
		const text = await res.text();
		expect(res.status, text).toBe(400);
		expect(text).toContain("节点包 constructor 没有锁定版本");
		// 以前：没锁定的版本读成原型上的 Object 函数，预检拿它和正在执行的 1.0.0 比，报出版本冲突。
		expect(text).not.toContain("package_version_in_use");
		expect(text).not.toContain("native code");
	});

	it("局部编辑 add_node 加 constructor 的节点、场景还没锁定它：锁定到最新的 1.0.0", async () => {
		const id = await api.orchestrationWith(
			{ default_agent: "agent-a", nodes: [{ id: "entry", kind: "entry", params: [] }], edges: [] },
			"加节点",
		);
		const res = await api.post(`/orchestrations/${id}/edits`, {
			base_version: 1,
			operations: [{ op: "add_node", id: "c", package: "constructor", node: "scan" }],
		});
		const text = await res.text();
		expect(res.status, text).toBe(201);
		expect(JSON.parse(text).document.packages).toEqual({ constructor: "1.0.0" });
	});

	it("局部编辑 set inputs.__proto__：400 invalid_operation，写明原因（以前 201、什么都没改）", async () => {
		const id = await api.orchestrationWith(scenario({ constructor: "1.0.0" }), "改输入");
		const res = await api.post(`/orchestrations/${id}/edits`, {
			base_version: 1,
			operations: [{ op: "set", node: "c", field: "inputs.__proto__", value: "x" }],
		});
		const { error } = (await res.json()) as { error: { code: string; message: string } };
		expect(res.status).toBe(400);
		expect(error.code).toBe("invalid_operation");
		expect(error.message).toContain(
			"输入名 __proto__ 不能用：它是 JavaScript 里对象原型的名字，按名字取值、赋值都会出错。换一个名字",
		);
	});

	it("发布：输入或输出叫 __proto__ 的节点包被拒绝，写明是哪个节点（以前这个名字被悄悄去掉、照样发布）；叫 constructor、toString 的照常", async () => {
		const publish = (archive: Uint8Array) =>
			cp.fetch("/projects/default/packages", publishInit(archive));
		const inputs = await publish(
			nodePackageArchive("proto-in", "1.0.0", {
				probe: {
					outputs: [],
					inputs: { properties: JSON.parse('{"__proto__": {"type": "string"}}') },
				},
			}),
		);
		expect(inputs.status).toBe(400);
		expect(((await inputs.json()) as { error: unknown }).error).toMatchObject({
			code: "invalid_package",
			message:
				"节点 probe 的输入名 __proto__ 不能用：它是 JavaScript 里对象原型的名字，按名字取值、赋值都会出错。换一个名字",
		});
		const outputs = await publish(
			nodePackageArchive("proto-out", "1.0.0", { probe: { outputs: ["ok", "__proto__"] } }),
		);
		expect(outputs.status).toBe(400);
		expect(((await outputs.json()) as { error: { message: string } }).error.message).toBe(
			"节点 probe 的输出名 __proto__ 不能用：它是 JavaScript 里对象原型的名字，按名字取值、赋值都会出错。换一个名字",
		);
		const ordinary = await publish(
			nodePackageArchive("proto-ok", "1.0.0", {
				probe: {
					outputs: ["constructor", "toString"],
					inputs: { properties: { constructor: { type: "string" }, toString: { type: "string" } } },
				},
			}),
		);
		expect(ordinary.status, await ordinary.clone().text()).toBe(201);
	});
});
