import { describe, expect, it } from "vitest";
import { queueCancelModel } from "./queue-cancel";

/** 02-C「取消排队」的确认弹窗文案（#1403 切片 2）：复用取消运行的确认件，说明这次运行还没开始。 */
describe("queueCancelModel", () => {
	it("按钮与确认都是「取消排队」，安全默认是「继续排队」", () => {
		const model = queueCancelModel("4822");
		expect(model.label).toBe("取消排队");
		expect(model.confirm).toBe("取消排队");
		expect(model.keep).toBe("继续排队");
	});

	it("标题带运行号，说明写明还在等槽位、取消后不会开始", () => {
		const model = queueCancelModel("4822");
		expect(model.title).toContain("#4822");
		expect(model.title).toContain("取消排队");
		expect(model.description).toContain("等待 Agent 槽位");
		expect(model.description).toContain("不会开始");
	});
});
