// 按 ID 读出的场景和运行带着它所在的项目（#499）：控制台的地址带项目（`/p/<项目>/…`），按 ID 打开的页面和旧地址的跳转据此知道
// 它属于哪个项目。真实控制面和数据库：default 和 alpha 各建一个场景、各触发一次运行，读出来的 `project` 是各自的项目。
import type { OrchestrationView, RunView } from "@sfly/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestControlPlane, type TestControlPlane } from "./support/test-control-plane.js";

describe("场景和运行的视图带着项目", () => {
	let cp: TestControlPlane;
	const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
		const res = await cp.fetch(path, {
			method,
			headers: { "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		expect(res.status, `${method} ${path} ${await res.clone().text()}`).toBeLessThan(300);
		return res.json() as Promise<T>;
	};

	beforeAll(async () => {
		cp = await startTestControlPlane();
		await cp.users.joinProject("tester", "alpha", "project_admin");
	});
	afterAll(async () => {
		await cp?.close();
	});

	it("GET /orchestrations/:id 和 GET /runs/:id 的 project 是它所在的项目", async () => {
		for (const project of ["default", "alpha"]) {
			const { id } = await call<{ id: string }>("POST", `/projects/${project}/orchestrations`, {
				name: `${project} 的场景`,
			});
			const scenario = await call<OrchestrationView>("GET", `/orchestrations/${id}`);
			expect(scenario.project).toBe(project);
			await call("POST", `/orchestrations/${id}/versions`, {
				base_version: 0,
				document: { nodes: [{ id: "entry", kind: "entry", params: [] }], edges: [], packages: {} },
			});
			const run = await call<{ id: string }>("POST", `/orchestrations/${id}/runs`, { params: {} });
			expect((await call<RunView>("GET", `/runs/${run.id}`)).project).toBe(project);
		}
	});
});
