import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Toast } from "#/components/feedback/toast";
import {
	TOAST_ENTER_MS,
	TOAST_EXIT_MS,
	TOAST_HOLD_MS,
	TOAST_HOLD_REDUCED_MS,
	TOAST_IDLE,
	TOAST_SLIDE_PX,
	type ToastEvent,
	type ToastState,
	toastActive,
	toastHoldMs,
	toastReducer,
} from "#/components/feedback/toast-timing";
import { CodeBlock, codeBlockHeight, tokenizeCodeLine } from "@/components/ui/code-block";
import { pickDialogInitialFocus } from "@/components/ui/dialog-focus";
import { inputClass } from "@/components/ui/input";
import { paginationItems, paginationSummary } from "@/components/ui/pagination";

const run = (events: ToastEvent[], from: ToastState = TOAST_IDLE) =>
	events.reduce(toastReducer, from);

describe("#1399 Toast：停留 2200ms、hover 暂停、减少动效停留 4s 且不位移", () => {
	it("常量与 SPEC 5.7 / 6.2 / 6.3 一致", () => {
		expect(TOAST_HOLD_MS).toBe(2200);
		expect(TOAST_HOLD_REDUCED_MS).toBe(4000);
		expect(TOAST_EXIT_MS).toBe(150);
		expect(TOAST_ENTER_MS).toBe(200);
		expect(TOAST_SLIDE_PX).toBe(8);
		expect(toastHoldMs(false)).toBe(2200);
		expect(toastHoldMs(true)).toBe(4000);
	});

	it("出现 → 停留 2200 → 离场 150 后消失", () => {
		let s = toastReducer(TOAST_IDLE, { type: "show" });
		expect(s.phase).toBe("holding");
		expect(s.remaining).toBe(2200);
		expect(toastActive(s)).toBe(true);
		s = toastReducer(s, { type: "hold-elapsed" });
		expect(s.phase).toBe("exiting");
		expect(toastActive(s)).toBe(false);
		// 离场期间 hover 不再改状态
		expect(toastReducer(s, { type: "hover-in" }).hovered).toBe(false);
		s = toastReducer(s, { type: "exit-done" });
		expect(s).toEqual(TOAST_IDLE);
	});

	it("hover 暂停：悬停时 hold-elapsed 不离场，移出后恢复停留时间", () => {
		let s = toastReducer(TOAST_IDLE, { type: "show" });
		s = toastReducer(s, { type: "hover-in" });
		expect(s.hovered).toBe(true);
		expect(toastActive(s)).toBe(false);
		expect(s.remaining).toBe(2200);
		// 悬停中到点：不离场
		expect(toastReducer(s, { type: "hold-elapsed" }).phase).toBe("holding");
		s = toastReducer(s, { type: "hover-out" });
		expect(s.hovered).toBe(false);
		expect(toastActive(s)).toBe(true);
		expect(toastReducer(s, { type: "hold-elapsed" }).phase).toBe("exiting");
	});

	it("减少动效：停留 4s，不做位移", () => {
		const s = toastReducer(TOAST_IDLE, { type: "show", reducedMotion: true });
		expect(s.reducedMotion).toBe(true);
		expect(s.remaining).toBe(4000);
		const html = renderToStaticMarkup(
			createElement(Toast, { message: "已保存", phase: "holding", reducedMotion: true }),
		);
		expect(html).toContain("translate-y-0");
		expect(html).not.toContain("translate-y-2");
		expect(html).toContain("transition-none");
	});

	it("新条替换旧条：从「出现」重新计时", () => {
		let s = run([{ type: "show" }, { type: "hover-in" }]);
		s = toastReducer(s, { type: "show" });
		expect(s.phase).toBe("holding");
		expect(s.hovered).toBe(false);
		expect(s.remaining).toBe(2200);
	});

	it("SSR：容器 role=status aria-live=polite；卡片 320×48 r-lg 实体浮层距底 32 居中；进入时从 translate-y-2 开始", () => {
		const empty = renderToStaticMarkup(createElement(Toast, { message: "x", phase: "hidden" }));
		expect(empty).toContain('role="status"');
		expect(empty).toContain('aria-live="polite"');
		expect(empty).not.toContain('data-slot="toast"');
		const html = renderToStaticMarkup(
			createElement(Toast, { message: "已保存", phase: "holding" }),
		);
		expect(html).toContain('role="status"');
		expect(html).toContain('aria-live="polite"');
		for (const c of [
			"bg-popover",
			"border border-border",
			"h-12",
			"w-80",
			"rounded-lg",
			"bottom-8",
			"justify-center",
			"shadow-menu",
			"duration-(--dur-3)",
			"ease-out-strong",
		]) {
			expect(html, c).toContain(c);
		}
		expect(html).toContain("translate-y-0");
		const exiting = renderToStaticMarkup(
			createElement(Toast, { message: "已保存", phase: "exiting" }),
		);
		expect(exiting).toContain("duration-(--dur-1)");
		expect(exiting).toContain("translate-y-2");
	});
});

describe("#1399 弹窗默认焦点在次按钮（dialog-focus）", () => {
	const fake = (slot: string, variant: string | null, disabled = false) => ({
		getAttribute: (n: string) =>
			n === "data-slot"
				? slot
				: n === "data-variant"
					? variant
					: n === "disabled"
						? disabled
							? ""
							: null
						: null,
	});
	const popup = (buttons: ReturnType<typeof fake>[]) => ({
		querySelectorAll: () => buttons.filter((b) => !b.getAttribute("disabled")),
	});

	it("取消（默认）+ 保存（primary）→ 焦点在取消", () => {
		const cancel = fake("button", "default");
		const save = fake("button", "primary");
		expect(pickDialogInitialFocus(popup([cancel, save]))).toBe(cancel);
	});

	it("取消 + 危险按钮 → 焦点在取消，不在危险按钮", () => {
		const cancel = fake("button", "default");
		const danger = fake("button", "danger");
		expect(pickDialogInitialFocus(popup([cancel, danger]))).toBe(cancel);
	});

	it("dialog.tsx 默认焦点用弹窗自己的 ref（popupRef），不按文档顺序找第一个 dialog-content", () => {
		const source = readFileSync(new URL("./dialog.tsx", import.meta.url), "utf8");
		expect(source).not.toMatch(/document\.querySelector[^\n]*dialog-content/);
		expect(source).toContain("useRef<HTMLDivElement>(null)");
		expect(source).toContain("ref={setPopupRef}");
		expect(source).toContain("pickDialogInitialFocus(popupRef.current)");
	});

	it("dialog.tsx 调用方传的 ref（命令面板的 focusSearch）和 popupRef 两个都接上", () => {
		const source = readFileSync(new URL("./dialog.tsx", import.meta.url), "utf8");
		// 调用方 ref 写在展开属性里：直接 ref={popupRef} 会被 {…props} 盖掉，popupRef 就成了空的。
		expect(source).toContain('if (typeof ref === "function") return ref(node);');
		expect(source).toContain("if (ref) ref.current = node;");
		expect(source).toContain("\tref,\n\t...props\n");
		const popup = source.slice(source.indexOf("ref={setPopupRef}"));
		expect(popup.indexOf("{...props}")).toBeGreaterThan(0);
	});

	it("只有主按钮 / 危险按钮时退回第一个可用按钮；没有按钮返回 null", () => {
		const primary = fake("button", "primary");
		expect(pickDialogInitialFocus(popup([primary]))).toBe(primary);
		expect(pickDialogInitialFocus(popup([]))).toBeNull();
		expect(pickDialogInitialFocus(null)).toBeNull();
	});
});

describe("#1399 分页页码与摘要", () => {
	it("7 页以内全部列出", () => {
		expect(paginationItems(1, 1)).toEqual([1]);
		expect(paginationItems(2, 5)).toEqual([1, 2, 3, 4, 5]);
		expect(paginationItems(4, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
	});

	it("多页：首尾常驻，中间用省略号", () => {
		expect(paginationItems(1, 12)).toEqual([1, 2, 3, 4, "…", 12]);
		expect(paginationItems(6, 12)).toEqual([1, "…", 5, 6, 7, "…", 12]);
		expect(paginationItems(12, 12)).toEqual([1, "…", 9, 10, 11, 12]);
		expect(paginationItems(3, 12)).toEqual([1, 2, 3, 4, "…", 12]);
	});

	it("摘要文案：共 N 条 · 每页 M 条 / 每页 M 条 · 第 a–b 条", () => {
		expect(paginationSummary(1, 20, 128)).toBe("共 128 条 · 每页 20 条");
		expect(paginationSummary(1, 10, 128, "range")).toBe("每页 10 条 · 第 1–10 条");
		expect(paginationSummary(13, 10, 128, "range")).toBe("每页 10 条 · 第 121–128 条");
		expect(paginationSummary(1, 10, 0, "range")).toBe("每页 10 条 · 第 0–0 条");
		expect(paginationSummary(1, 10, 128, "runs")).toBe("共 128 条运行 · 每页 10 条 · 第 1–10 条");
		expect(paginationSummary(13, 10, 128, "runs")).toBe(
			"共 128 条运行 · 每页 10 条 · 第 121–128 条",
		);
		expect(paginationSummary(1, 10, 0, "runs")).toBe("共 0 条运行 · 每页 10 条");
	});
});

describe("#1399 代码块：语法着色与高度", () => {
	it("键 running、字符串 ok、数字 warn、注释 fg-3、标点 fg-2", () => {
		const toks = tokenizeCodeLine('"name": "abc", // note');
		expect(toks.filter((t) => t.kind !== "plain")).toEqual([
			{ kind: "string", text: '"name"' },
			{ kind: "punct", text: ":" },
			{ kind: "string", text: '"abc"' },
			{ kind: "punct", text: "," },
			{ kind: "comment", text: "// note" },
		]);
		const num = tokenizeCodeLine('"count": 42,');
		expect(num.find((t) => t.kind === "number")).toEqual({ kind: "number", text: "42" });
		// URL 里的 `//` 和 `#片段` 不是注释：后面的 `--version 1.2.3` 仍要着成数字，不能被吞进注释。
		const sh = tokenizeCodeLine("sfly init --server http://127.0.0.1:21060 --version 1.2.3 # 注释");
		expect(sh.some((t) => t.kind === "number" && t.text === "1.2")).toBe(true);
		expect(sh.find((t) => t.kind === "comment")?.text).toBe("# 注释");
		expect(sh.some((t) => t.kind === "comment" && t.text.includes("http"))).toBe(false);
		// 连在词里的数字（agent-1）不单独着色。
		expect(tokenizeCodeLine("--name agent-1").some((t) => t.kind === "number")).toBe(false);
		const key = tokenizeCodeLine('{"url": 1}');
		expect(key.find((t) => t.text === '"url"')?.kind).toBe("string");
		expect(tokenizeCodeLine("abc: 1")[0]).toEqual({ kind: "key", text: "abc" });
	});

	it("高度 = 行数 × 20 + 16（px-3 py-2 与 text-mono 13/20 · --dur-3 对齐 4px 网格）；渲染用变量写法着色（不写 text-ok 等状态文字类）", () => {
		expect(codeBlockHeight(3)).toBe(3 * 20 + 16);
		const html = renderToStaticMarkup(
			createElement(CodeBlock, { code: '{\n  "a": "b",\n  n: 2\n}\n' }),
		);
		expect(html).toContain("bg-surface-inset");
		expect(html).toContain("rounded-md");
		expect(html).toContain("text-mono");
		expect(html).toContain("height:96px");
		expect(html).toContain("text-(--running)");
		expect(html).toContain("text-(--ok)");
		expect(html).toContain("text-(--warn)");
		for (const forbidden of ["text-ok", "text-warn", "text-running", "text-danger"]) {
			expect(html).not.toContain(forbidden);
		}
	});
});

describe("#1399 输入框外观：secondary 底、36 高、禁用两 token、无 opacity", () => {
	it("inputClass 含默认 / hover / focus / disabled 全部状态且不含 opacity-", () => {
		for (const c of [
			"h-9",
			"rounded-md",
			"border-input",
			"bg-secondary",
			"px-3",
			"hover:bg-muted",
			"focus:border-ring",
			"focus:focus-glow",
			"disabled:border-border",
			"disabled:bg-disabled-bg",
			"disabled:text-disabled-fg",
			"disabled:cursor-not-allowed",
		]) {
			expect(inputClass.split(/\s+/), c).toContain(c);
		}
		expect(inputClass).not.toMatch(/\bopacity-/);
	});
});
