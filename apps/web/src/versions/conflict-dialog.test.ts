// 保存冲突弹窗（#1402 / 01-D）：并排差异下两个决定——主「保留我的更改」（把本地修改另存为新场景）、
// 次「采用服务端」（放弃本地修改并载入最新版本）；默认焦点在次按钮上，Tab 锁在弹窗里，Esc 关闭后焦点回到打开处。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { pickDialogInitialFocus } from "@/components/ui/dialog-focus";

const source = readFileSync(
	fileURLToPath(new URL("./ConflictDialog.tsx", import.meta.url)),
	"utf8",
);

const candidate = (variant: string) => ({
	getAttribute: (name: string) => (name === "data-variant" ? variant : null),
});

describe("保存冲突弹窗的决定按钮（01-D）", () => {
	it("主按钮是「保留我的更改」（primary），次按钮是「采用服务端」（非 primary）", () => {
		expect(source).toMatch(
			/<Button\s+variant="primary"[^>]*type="submit"[^>]*>\s*\{?[^<]*保留我的更改/,
		);
		expect(source).toMatch(
			/<Button\s+variant="default"[^>]*onClick=\{discard\}[^>]*>\s*采用服务端/,
		);
		expect(source).not.toMatch(/>\s*放弃本地修改并载入最新版本/);
		expect(source).not.toMatch(/>\s*另存为新场景/);
	});

	it("两个按钮都排在 DialogFooter 里，次按钮在默认焦点位置", () => {
		const footer = source.slice(source.indexOf("<DialogFooter>"));
		expect(footer).toContain("采用服务端");
		expect(footer).toContain("保留我的更改");
		// pickDialogInitialFocus 选第一个非 primary/danger 的底部按钮：次按钮。
		const buttons = [candidate("primary"), candidate("default")];
		expect(pickDialogInitialFocus({ querySelectorAll: () => buttons })).toBe(buttons[1]);
	});

	it("「保留我的更改」提交另存表单；「采用服务端」在最新版本读出来之前禁用", () => {
		expect(source).toMatch(/form=\{?formId\}?/);
		expect(source).toContain("保留我的更改");
		expect(source).toMatch(/disabled=\{!fresh\}\s+onClick=\{discard\}/);
	});
});
