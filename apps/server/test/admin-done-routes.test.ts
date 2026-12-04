// 「平台管理员的操作」的写法覆盖到每个属于项目的写接口（#1119）：对照契约检查 ADMIN_DONE_BY_ROUTE / ADMIN_DONE_EXEMPT。
// 以后新增属于项目的写接口（`effect: "write"`、资源不是账号）而没有写法时，这里报错并写明怎么改。表和真实行为对得上由
// project-admin-actions-http.test.ts 的最后一条核对。
import { httpContract, type RouteDef } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import { routeKey } from "../src/auth/access-rules.js";
import {
	ADMIN_DONE_BY_ROUTE,
	ADMIN_DONE_EXEMPT,
	ADMIN_DONE_KINDS,
	checkAdminDoneRoutes,
	isProjectWrite,
} from "../src/auth/admin-done-routes.js";

const route = (method: string, path: string): RouteDef => {
	const found = httpContract.find((def) => def.method === method && def.path === path);
	if (found === undefined) throw new Error(`契约里没有 ${method} ${path}`);
	return found;
};

describe("平台管理员的操作的写法覆盖到每个属于项目的写接口", () => {
	it("契约里每个属于项目的写接口都写了记哪几种，或者写明原因放行；表里的接口、契约的每一种都对得上", () => {
		expect(checkAdminDoneRoutes(httpContract)).toEqual([]);
		const writes = httpContract.filter(isProjectWrite).map(routeKey).sort();
		expect([...Object.keys(ADMIN_DONE_BY_ROUTE), ...Object.keys(ADMIN_DONE_EXEMPT)].sort()).toEqual(
			writes,
		);
		// 放行的只有平台管理员走不到的上传产物。
		expect(Object.keys(ADMIN_DONE_EXEMPT)).toEqual(["PUT /tasks/:id/artifacts/*"]);
		expect(ADMIN_DONE_KINDS.length).toBeGreaterThan(0);
	});

	it("新增一个属于项目的写接口而没有写法：报错，写明要改哪几处；只读接口、账号类接口不要求", () => {
		const template = route("POST", "/orchestrations/:id/archive");
		const added = { ...template, path: "/orchestrations/:id/pin" };
		expect(checkAdminDoneRoutes([...httpContract, added])).toEqual([
			expect.stringMatching(
				/^POST \/orchestrations\/:id\/pin 是属于项目的写接口.*AdminActionDone.*noteAdminDone.*admin-actions\.tsx.*project-admin-actions-http\.test\.ts.*ADMIN_DONE_BY_ROUTE.*ADMIN_DONE_EXEMPT/,
			),
		]);
		const read = { ...route("GET", "/orchestrations/:id"), path: "/orchestrations/:id/pin" };
		expect(checkAdminDoneRoutes([...httpContract, read])).toEqual([]);
		const account = { ...route("POST", "/projects"), path: "/account/pin" };
		expect(checkAdminDoneRoutes([...httpContract, account])).toEqual([]);
	});

	it("表里的接口改名、删掉或改成只读了：报出那一项", () => {
		const without = httpContract.filter(
			(def) => routeKey(def) !== "POST /orchestrations/:id/archive",
		);
		expect(checkAdminDoneRoutes(without)).toEqual([
			"ADMIN_DONE_BY_ROUTE 里的 POST /orchestrations/:id/archive 不是契约里属于项目的写接口：接口改名、删掉或者改成了只读，把这一项改掉或删掉",
		]);
	});
});
