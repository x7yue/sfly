// 「平台管理员的操作」的几条记录，直接写库（由谁写的不要紧）：只读接口的核对（read-only-routes.test.ts）要记录页的列表非空，
// 「做了什么」里的数组字段（改了场景的哪几项、签发的项目令牌的范围，#1119）也要非空。
import type pg from "pg";

/** 在默认项目里写三条：一条没有「做了什么」，两条带数组的（`scenario` 是一个场景的 ID）。 */
export async function seedAdminActions(client: pg.Client, scenario: string): Promise<void> {
	const rows = [
		["PUT /projects/:project/members/:login_name", "project", "default", null],
		[
			"PATCH /orchestrations/:id",
			"scenario",
			scenario,
			{
				kind: "scenario_updated",
				scenario_id: scenario,
				name: "巡检",
				from_name: "旧名",
				changed: ["name", "description"],
			},
		],
		[
			"POST /projects/:project/tokens",
			"project",
			"default",
			{ kind: "token_issued", name: "巡检令牌", scopes: ["read", "run"] },
		],
	] as const;
	for (const [route, kind, id, done] of rows) {
		await client.query(
			`insert into platform_admin_actions
				(id, project_id, user_id, at, route, resource_kind, resource_id, token_name, member_role, status, done)
			 select gen_random_uuid(), 'default', id, now(), $1, $2, $3, null, null, 200, $4::jsonb from users limit 1`,
			[route, kind, id, done === null ? null : JSON.stringify(done)],
		);
	}
}
