import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { ownership } from "./in-project";

const belongs = (d: { project: string }) => d.project === "alpha";
const apiError = (status: number) =>
	new ApiError({ status, code: "x", message: "x", method: "GET", path: "/x" });

describe("ownership：按 ID 读到的资源属不属于这里", () => {
	it("读到了：属于就给数据，不属于是 elsewhere；读到过之后重读失败仍以数据为准", () => {
		expect(ownership({ data: { project: "alpha" }, error: null }, belongs)).toEqual({
			status: "ok",
			data: { project: "alpha" },
		});
		expect(ownership({ data: { project: "beta" }, error: null }, belongs)).toEqual({
			status: "elsewhere",
			data: { project: "beta" },
		});
		expect(ownership({ data: { project: "beta" }, error: apiError(500) }, belongs).status).toBe(
			"elsewhere",
		);
	});

	it("没读到：还在读是 pending；失败时 404 是 missing（不给重试），别的错误可以重试", () => {
		expect(ownership({ data: undefined, error: null }, belongs)).toEqual({ status: "pending" });
		expect(ownership({ data: undefined, error: apiError(404) }, belongs)).toMatchObject({
			status: "error",
			missing: true,
		});
		expect(ownership({ data: undefined, error: apiError(503) }, belongs)).toMatchObject({
			status: "error",
			missing: false,
		});
	});
});
