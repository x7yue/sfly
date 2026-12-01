import { describe, expect, it, test } from "vitest";
import { hasAllScopes, issuableScopes, splitByState, type TokenState, tokenState } from "./state";

const NOW = Date.parse("2026-11-21T12:00:00Z");
const token = (revoked_at: string | null, expires_at: string | null) => ({
	revoked_at,
	expires_at,
});

describe("tokenState：控制面认的是吊销和过期，列表照这两条给出状态", () => {
	test.each<[string, ReturnType<typeof token>, TokenState]>([
		["没有吊销、没有过期时间：有效", token(null, null), "active"],
		["过期时间还没到：有效", token(null, "2026-11-21T12:00:01Z"), "active"],
		[
			"过期时间正好是此刻：已过期（和控制面一样，到点就失效）",
			token(null, "2026-11-21T12:00:00Z"),
			"expired",
		],
		["过期时间已过：已过期", token(null, "2026-11-01T00:00:00Z"), "expired"],
		["已吊销：已吊销", token("2026-11-20T00:00:00Z", null), "revoked"],
		[
			"既吊销又过期：已吊销（吊销是人做的决定，优先说）",
			token("2026-11-20T00:00:00Z", "2026-11-01T00:00:00Z"),
			"revoked",
		],
	])("%s", (_name, view, expected) => {
		expect(tokenState(view, NOW)).toBe(expected);
	});
});

describe("列表分成有效的和已吊销或过期的（#1077）", () => {
	const at = (iso: string) => Date.parse(iso);
	const named = (name: string, revoked_at: string | null, expires_at: string | null) => ({
		name,
		revoked_at,
		expires_at,
	});
	it("有效的在前一组，已吊销、已过期的在后一组，组内保持原来的先后", () => {
		const tokens = [
			named("a", "2026-01-01T00:00:00Z", null),
			named("b", null, null),
			named("c", null, "2026-01-02T00:00:00Z"),
			named("d", null, "2026-03-01T00:00:00Z"),
		];
		const { live, past } = splitByState(tokens, at("2026-02-01T00:00:00Z"));
		expect(live.map((t) => t.name)).toEqual(["b", "d"]);
		expect(past.map((t) => t.name)).toEqual(["a", "c"]);
	});
});

describe("全部范围（#1077）", () => {
	const five = ["read", "run", "edit", "session_build", "publish"];
	it("个人令牌：六个范围都在（不论先后）才算全部", () => {
		expect(hasAllScopes("personal", ["manage", ...five])).toBe(true);
		expect(hasAllScopes("personal", five)).toBe(false);
		expect(hasAllScopes("personal", [])).toBe(false);
	});
	it("项目令牌：能签的是除「管理」之外的五个，五个都在就是全部", () => {
		expect(issuableScopes("project")).not.toContain("manage");
		expect(hasAllScopes("project", [...five].reverse())).toBe(true);
		expect(hasAllScopes("project", five.slice(1))).toBe(false);
	});
});
