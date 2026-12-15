import type { Page } from "@playwright/test";
import {
	createEditorScenario,
	dock,
	headOf,
	inspector,
	nodeCard,
	openEditor,
	typedDocument,
	typedNodes,
	zoomLevel,
} from "./editor-support";
import { expect, test } from "./fixtures";
import { box, createScenario, publishPackage } from "./support";

// 检查器里的引用：输入 $ 或点「插入引用」补全、引用标签、补全弹层的宽度。

/** 补全弹层的几何：弹层、控件、检查器、名字最长的候选、包住字段的滚动容器。 */
const popupMetrics = (page: Page, control: string) =>
	page.evaluate((selector) => {
		const rect = (el: Element) => el.getBoundingClientRect();
		const must = (el: HTMLElement | null | undefined, what: string) => {
			if (!el) throw new Error(`找不到${what}`);
			return el;
		};
		const aside = must(document.querySelector<HTMLElement>('aside[aria-label="检查器"]'), "检查器");
		const list = must(
			aside.querySelector<HTMLElement>('[role="listbox"][aria-label="可引用的值"]'),
			"补全列表",
		);
		const field = must(list.closest<HTMLElement>('[data-slot="field"]'), "补全列表所在的字段");
		const controlEl = must(aside.querySelector<HTMLElement>(selector), "控件");
		// 取名字最长的候选（真实的引用路径 `nodes.dispatch.outputs.chain_instance_id`）。
		const option = must(
			[...list.querySelectorAll<HTMLElement>('[role="option"]')].find((o) =>
				o.textContent?.includes("chain_instance_id"),
			),
			"chain_instance_id 候选",
		);
		const first = option.firstElementChild;
		if (!(first instanceof HTMLElement)) throw new Error("找不到候选的名字");
		const name = first;
		// 包住字段的滚动容器：弹层不能让它出现横向滚动。
		let scroller: HTMLElement | null = field.parentElement;
		while (scroller && !/auto|scroll|hidden/.test(getComputedStyle(scroller).overflowX)) {
			scroller = scroller.parentElement;
		}
		return {
			list: {
				left: rect(list).left,
				right: rect(list).right,
				top: rect(list).top,
				width: rect(list).width,
			},
			field: {
				left: rect(field).left,
				right: rect(field).right,
				bottom: rect(field).bottom,
				width: rect(field).width,
			},
			control: { left: rect(controlEl).left, width: rect(controlEl).width },
			aside: { left: rect(aside).left, right: rect(aside).right, width: rect(aside).width },
			name: {
				text: name.textContent,
				scrollWidth: name.scrollWidth,
				clientWidth: name.clientWidth,
			},
			scroller: {
				overflowX: scroller ? getComputedStyle(scroller).overflowX : null,
				scrollWidth: scroller?.scrollWidth ?? -1,
				clientWidth: scroller?.clientWidth ?? -1,
			},
		};
	}, control);

type PopupMetrics = Awaited<ReturnType<typeof popupMetrics>>;

/**
 * 两种补全（输入框里的、「插入引用」的）用同一条规则：弹层占满字段一整行、比控件宽，
 * 最长的真实引用路径完整显示；弹层不出检查器，检查器没有横向滚动。
 */
const expectPopupFits = (label: string, m: PopupMetrics) => {
	// 软断言：一次把两端的测量结果都报出来，不用跑两遍。
	expect.soft(m.list.width, `${label}：弹层不比控件宽`).toBeGreaterThan(m.control.width);
	expect.soft(m.list.width, `${label}：弹层没占满字段一行`).toBeCloseTo(m.field.width, 0);
	// 两种补全都紧挨字段底边（top-full），不压在字段内容上、也不各自用别的偏移。
	expect.soft(m.list.top, `${label}：弹层压在字段上`).toBeGreaterThanOrEqual(m.field.bottom - 1);
	expect.soft(m.name.text).toBe("nodes.dispatch.outputs.chain_instance_id");
	expect
		.soft(m.name.scrollWidth, `${label}：表达式被截断了`)
		.toBeLessThanOrEqual(m.name.clientWidth + 1);
	expect.soft(m.list.left, `${label}：弹层伸出了检查器左边`).toBeGreaterThanOrEqual(m.aside.left);
	expect.soft(m.list.right, `${label}：弹层伸出了检查器右边`).toBeLessThanOrEqual(m.aside.right);
	expect.soft(m.scroller.overflowX, `${label}：找不到滚动容器`).toBe("auto");
	expect
		.soft(m.scroller.scrollWidth, `${label}：检查器出现了横向滚动`)
		.toBeLessThanOrEqual(m.scroller.clientWidth);
};

test("检查器：字符串参数只有一个输入框，输入 $ 或点「插入引用」补全，引用整块高亮、整块删除；补全不拦截画布缩放", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "ping").click();
	const panel = inspector(page);
	await expect(panel.getByRole("tab")).toHaveText(["参数", "执行", "说明与指标"]);

	// ping.host 是整值引用：没有模式切换，输入框里就是这个引用，高亮成一块；打开不算修改。
	await expect(panel.getByRole("group", { name: "host 的取值方式" })).toHaveCount(0);
	const host = panel.getByRole("combobox", { name: "输入 host" });
	await expect(host).toHaveText("${{ nodes.fetch.outputs.status }}");
	await expect(host.locator("[data-reference]")).toHaveText(["${{ nodes.fetch.outputs.status }}"]);
	await expect(page.getByText("有未保存的修改")).toHaveCount(0);

	// 光标在引用后面，退格一次整块删除。
	await host.click();
	await page.keyboard.press("ControlOrMeta+End");
	await page.keyboard.press("Backspace");
	// 空的输入框显示占位文字。
	await expect(host).toHaveText("必填");

	// 输入 $ 弹出补全，按入口参数 / 运行状态 / 前序节点分组（包节点才有运行状态）。
	await page.keyboard.type("$");
	const list = panel.getByRole("listbox", { name: "可引用的值" });
	await expect(list.getByRole("group")).toHaveText([/^入口参数/, /^运行状态/, /^前序节点/]);
	await expect(list.getByRole("group", { name: "入口参数" }).getByRole("option")).toHaveText([
		/params\.biz_date\s*string/,
		/params\.api_token\s*string · secret/,
	]);
	// 名字比类型说明重要：名字被截短只会是因为它比整行还长，不会是类型说明（比如「string · secret」）占了地方。
	const names = await list.getByRole("option").evaluateAll((options) =>
		options.map((option) => {
			const name = option.firstElementChild as HTMLElement;
			const row = option.getBoundingClientRect().width - 16; // 左右各 8 px 的内边距
			return {
				text: name.textContent,
				truncated: name.scrollWidth > name.clientWidth,
				fillsRow: name.getBoundingClientRect().width >= row - 1,
			};
		}),
	);
	expect(names.length).toBeGreaterThan(0);
	for (const name of names) {
		if (name.truncated) expect(name.fillsRow, `${name.text} 被类型说明挤短了`).toBe(true);
	}
	await expect(list.getByRole("group", { name: "运行状态" }).getByRole("option")).toHaveText([
		/run\.state\s*object · 这次运行/,
	]);
	await expect(list.getByRole("group", { name: "前序节点" }).getByRole("option")).toHaveText([
		/nodes\.fetch\.outputs\.status\s*integer · fetch/,
		/nodes\.dispatch\.outputs\.chain_instance_id\s*dispatch/,
	]);

	// 补全列表打开时，滚轮照常缩放画布，列表不关闭。
	const zoom = await zoomLevel(page);
	const canvas = await box(nodeCard(page, "entry"));
	await page.mouse.move(canvas.x + 20, canvas.y - 40);
	await page.mouse.wheel(0, 300);
	await expect.poll(() => zoomLevel(page)).toBeLessThan(zoom);
	await expect(list).toBeVisible();

	// Esc 只关掉补全，焦点留在输入框里；继续输入又弹出。
	await page.keyboard.press("Escape");
	await expect(list).toHaveCount(0);
	await expect(host).toBeFocused();
	await page.keyboard.type("biz");
	await expect(list.getByRole("option")).toHaveText([/params\.biz_date/]);
	// 输入 $ 触发的补全不预选：用方向键选中后 Enter 才插入。
	await expect(list.getByRole("option", { selected: true })).toHaveCount(0);
	await page.keyboard.press("ArrowDown");
	await expect(list.getByRole("option", { selected: true })).toHaveText(/params\.biz_date/);
	await page.keyboard.press("Enter");
	await expect(host).toHaveText("${{ params.biz_date }}");
	await expect(list).toHaveCount(0);

	// 切到 fetch：文字和引用混写。「插入引用」弹出同样的补全，选中的引用插在光标处。
	await nodeCard(page, "fetch").click();
	const url = panel.getByRole("combobox", { name: "输入 url" });
	await expect(url).toHaveText("https://example.test/snap");
	await expect(url.locator("[data-reference]")).toHaveCount(0);
	await url.fill("https://example.test/?d=");
	await panel.getByRole("button", { name: "在 url 中插入引用" }).click();
	await expect(url).toBeFocused();
	// fetch 是链上第一个节点：只有入口参数和运行状态可以引用。「插入引用」打开的补全预选第一项。
	await expect(list.getByRole("option")).toHaveText([
		/params\.biz_date/,
		/params\.api_token/,
		/run\.state/,
	]);
	await expect(list.getByRole("option", { selected: true })).toHaveText(/params\.biz_date/);
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowUp");
	await page.keyboard.press("Enter");
	await expect(url).toHaveText("https://example.test/?d=${{ params.biz_date }}");
	// 光标停在引用后面：接着写文字，再把光标移到最前面用 ${{ 插入一个引用。
	await page.keyboard.type("&x=1");
	await page.keyboard.press("ControlOrMeta+Home");
	await page.keyboard.type("${{ api");
	await list.getByRole("option", { name: /params\.api_token/ }).click();
	await expect(url).toHaveText(
		"${{ params.api_token }}https://example.test/?d=${{ params.biz_date }}&x=1",
	);
	await expect(url.locator("[data-reference]")).toHaveText([
		"${{ params.api_token }}",
		"${{ params.biz_date }}",
	]);
	// 刚插入的引用后面退格：整块删除。
	await page.keyboard.press("Backspace");
	await expect(url).toHaveText("https://example.test/?d=${{ params.biz_date }}&x=1");
	// 写普通的 $ 不受影响：没有匹配的引用时不弹出。
	await page.keyboard.type("$HOME ");
	await expect(list).toHaveCount(0);
	await expect(url).toHaveText("$HOME https://example.test/?d=${{ params.biz_date }}&x=1");

	await expect(page.getByText("有未保存的修改")).toBeVisible();
	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	const head = await headOf(controlPlane, id);
	expect(head.number).toBe(2);
	// 整个值恰好是一个引用：整值引用；混写：内嵌引用。都是原来的字符串格式。
	expect(head.document.nodes.find((n) => n.id === "ping")?.inputs).toEqual({
		host: "${{ params.biz_date }}",
	});
	expect(head.document.nodes.find((n) => n.id === "fetch")?.inputs).toEqual({
		url: "$HOME https://example.test/?d=${{ params.biz_date }}&x=1",
	});
});

test("检查器：引用补全的弹层占满字段一行、比输入框宽，最长的真实引用路径完整显示，不把检查器撑出横向滚动；面板最窄与宽都验", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);

	// 面板宽度从 localStorage 读，换宽度要刷新一次让字段重新挂载。
	const openAt = async (width: number) => {
		await page.evaluate((w) => localStorage.setItem("sfly.panel.width", String(w)), width);
		await page.reload();
		await expect(nodeCard(page, "sub_ping")).toBeVisible();
		await nodeCard(page, "ping").click();
		const host = inspector(page).getByRole("combobox", { name: "输入 host" });
		// 清空后输入 $ 弹出补全（上一轮改过字段时，刷新后恢复的是本地草稿）。
		await host.click();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.press("Backspace");
		await page.keyboard.type("$");
		await expect(inspector(page).getByRole("listbox", { name: "可引用的值" })).toBeVisible();
	};

	const measure = () => popupMetrics(page, '[data-slot="reference-editor"]');

	// 372 是面板下限（默认宽度）；640 在视口 1440 的上限 662 以内，读到的就是 640。
	for (const { label, width } of [
		{ label: "最窄面板 372", width: 372 },
		{ label: "宽面板 640", width: 640 },
	]) {
		await openAt(width);
		expectPopupFits(label, await measure());
	}
});

test("检查器：$HOME 这样的写法匹配到候选时，Enter 和 Tab 不插入引用；方向键或鼠标选中后才插入", async ({
	page,
	controlPlane,
}) => {
	const id = await createEditorScenario(controlPlane);
	await openEditor(page, id);
	await nodeCard(page, "fetch").click();
	const panel = inspector(page);
	const url = panel.getByRole("combobox", { name: "输入 url" });
	const list = panel.getByRole("listbox", { name: "可引用的值" });

	// $b 匹配到 params.biz_date：补全弹出，但没有选中项，Enter 照常换行。
	await url.fill("echo ");
	await page.keyboard.type("$b");
	await expect(list.getByRole("option")).toHaveText([/params\.biz_date/]);
	await expect(list.getByRole("option", { selected: true })).toHaveCount(0);
	await page.keyboard.press("Enter");
	await page.keyboard.type("x");
	await expect(url.locator(".cm-line")).toHaveText(["echo $b", "x"]);
	await expect(url.locator("[data-reference]")).toHaveCount(0);

	// Tab 也不插入，焦点照常移到下一个控件。
	await url.fill("echo ");
	await page.keyboard.type("$b");
	await expect(list.getByRole("option")).toHaveCount(1);
	await page.keyboard.press("Tab");
	await expect(url).not.toBeFocused();
	await expect(url).toHaveText("echo $b");
	await expect(list).toHaveCount(0);

	// 方向键选中后 Tab 插入；继续输入后选中项清掉，要重新选。
	await url.fill("echo ");
	await page.keyboard.type("$");
	await page.keyboard.press("ArrowUp");
	// 向上到最后一项：入口参数之后是运行状态。
	await expect(list.getByRole("option", { selected: true })).toHaveText(/run\.state/);
	await page.keyboard.type("b");
	await expect(list.getByRole("option", { selected: true })).toHaveCount(0);
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Tab");
	await expect(url).toHaveText("echo ${{ params.biz_date }}");
	await expect(url).toBeFocused();

	// 鼠标点选不需要先用方向键。
	await page.keyboard.type(" $a");
	await list.getByRole("option", { name: /params\.api_token/ }).click();
	await expect(url).toHaveText("echo ${{ params.biz_date }} ${{ params.api_token }}");
});

test("检查器：非字符串参数没有模式切换；「插入引用」选中后显示引用标签，点 × 回到类型控件", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { nodes: typedNodes });
	const id = await createScenario(controlPlane, "各种类型的参数", typedDocument);
	await page.goto(`/orchestrations/${id}`);
	await nodeCard(page, "typed").click();
	const panel = inspector(page);
	const list = panel.getByRole("listbox", { name: "可引用的值" });
	const chip = (name: string) => panel.getByRole("group", { name: `输入 ${name}` });

	// 界面上没有「常量 / 引用」切换。
	await expect(panel.getByRole("button", { name: "常量", exact: true })).toHaveCount(0);
	await expect(panel.getByRole("button", { name: "引用", exact: true })).toHaveCount(0);

	// 旧场景里的整值引用（count）直接显示为引用标签；常量显示类型控件。打开不算修改。
	await expect(chip("count")).toHaveText("${{ nodes.probe.outputs.status }}");
	await expect(panel.getByRole("textbox", { name: "输入 count" })).toHaveCount(0);
	await expect(panel.getByRole("textbox", { name: "输入 ratio" })).toHaveValue("0.5");
	await expect(panel.getByRole("combobox", { name: "输入 strict" })).toHaveValue("true");
	await expect(panel.getByRole("combobox", { name: "输入 level" })).toHaveValue('"low"');
	await expect(page.getByText("有未保存的修改")).toHaveCount(0);

	// 点 ×：回到整数输入框，焦点跟过去；这个输入不再写进文档。
	await chip("count").getByRole("button", { name: "移除 count 的引用" }).click();
	const count = panel.getByRole("textbox", { name: "输入 count" });
	await expect(count).toBeFocused();
	await expect(count).toHaveValue("");
	await expect(chip("count")).toHaveCount(0);

	// 整数框里没生效的输入（abc）被引用整个换掉，不再阻止保存。
	await count.fill("abc");
	await count.blur();
	await expect(page.getByText("1 处字段错误")).toBeVisible();
	const insert = panel.getByRole("button", { name: "在 count 中插入引用" });
	await insert.click();
	await expect(list.getByRole("group")).toHaveText([/^入口参数/, /^运行状态/, /^前序节点/]);
	await list.getByRole("option", { name: /params\.n/ }).click();
	await expect(chip("count")).toHaveText("${{ params.n }}");
	await expect(page.getByText("1 处字段错误")).toHaveCount(0);
	await expect(list).toHaveCount(0);

	// 键盘：焦点在「插入引用」上，Enter 打开，方向键选择，Esc 只关掉补全，Enter 确认后焦点到标签的 ×。
	const insertStrict = panel.getByRole("button", { name: "在 strict 中插入引用" });
	await insertStrict.focus();
	await page.keyboard.press("Enter");
	await expect(list).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(list).toHaveCount(0);
	await expect(insertStrict).toBeFocused();
	await page.keyboard.press("Enter");
	await page.keyboard.press("ArrowDown");
	await expect(list.getByRole("option", { selected: true })).toHaveText(/params\.flag/);
	await page.keyboard.press("Enter");
	await expect(chip("strict")).toHaveText("${{ params.flag }}");
	await expect(panel.getByRole("button", { name: "移除 strict 的引用" })).toBeFocused();
	// × 回到下拉选择。
	await page.keyboard.press("Enter");
	await expect(panel.getByRole("combobox", { name: "输入 strict" })).toBeFocused();
	await expect(panel.getByRole("combobox", { name: "输入 strict" })).toHaveValue("");

	// 枚举：选引用；无效的引用照常在字段下警告。
	await panel.getByRole("button", { name: "在 level 中插入引用" }).click();
	await list.getByRole("option", { name: /nodes\.probe\.outputs\.status/ }).click();
	await expect(chip("level")).toHaveText("${{ nodes.probe.outputs.status }}");

	// JSON：同一个编辑器内核，多行、等宽；字符串值里可以内嵌引用并高亮。
	const options = panel.getByRole("combobox", { name: "输入 options" });
	await expect(options.locator(".cm-line")).toHaveText(["{", '"retries": 2', "}"]);
	await expect(options).toHaveCSS("font-family", /JetBrains Mono/);
	await options.fill('{"date": "');
	await options.blur();
	await expect(panel.getByText("不是合法的 JSON")).toBeVisible();
	await panel.getByRole("button", { name: "在 options 中插入引用" }).click();
	await list.getByRole("option", { name: /params\.n/ }).click();
	await page.keyboard.type('"}');
	await expect(options).toHaveText('{"date": "${{ params.n }}"}');
	await expect(options.locator("[data-reference]")).toHaveText(["${{ params.n }}"]);
	await expect(panel.getByText("不是合法的 JSON")).toHaveCount(0);

	// JSON 字段整个文本恰好是一个引用：就是整值引用，显示为引用标签。
	const payload = panel.getByRole("combobox", { name: "输入 payload" });
	await payload.click();
	await panel.getByRole("button", { name: "在 payload 中插入引用" }).click();
	await page.keyboard.press("Enter");
	await expect(chip("payload")).toHaveText("${{ params.n }}");
	await expect(panel.getByRole("button", { name: "移除 payload 的引用" })).toBeFocused();
	// 撤销回到类型控件，重做又是引用标签。
	await dock(page).getByRole("button", { name: "撤销" }).click();
	await expect(chip("payload")).toHaveCount(0);
	await expect(payload).toBeVisible();
	await dock(page).getByRole("button", { name: "重做" }).click();
	await expect(chip("payload")).toHaveText("${{ params.n }}");

	await page.keyboard.press("Control+s");
	await expect(page.getByText("已保存为版本 2")).toBeVisible();
	// 保存的格式不变：整值引用是字符串 `${{ … }}`，常量保持原类型。
	expect(
		(await headOf(controlPlane, id)).document.nodes.find((n) => n.id === "typed")?.inputs,
	).toEqual({
		count: "${{ params.n }}",
		ratio: 0.5,
		level: "${{ nodes.probe.outputs.status }}",
		options: { date: "${{ params.n }}" },
		payload: "${{ params.n }}",
	});
});

/**
 * 「插入引用」的补全：entry → dispatch（异步任务）→ typed。typed.count 是非字符串参数（整数），
 * 旁边有「插入引用」按钮；前序节点里 name 最长的真实输出路径是 nodes.dispatch.outputs.chain_instance_id。
 */
const pickerDocument = {
	default_agent: "agent-linux",
	nodes: [
		{
			id: "entry",
			kind: "entry",
			position: { x: 0, y: 0 },
			params: [{ name: "biz_date", type: "string", required: true }],
		},
		{
			id: "dispatch",
			kind: "async",
			position: { x: 300, y: 0 },
			params: { date: "${{ params.biz_date }}" },
		},
		{
			id: "typed",
			kind: "package",
			package: "demo-checks",
			node: "typed",
			position: { x: 600, y: 0 },
			inputs: { count: 1 },
		},
	],
	edges: [
		{ from: "entry", to: "dispatch", kind: "chain" },
		{ from: "dispatch", to: "typed", kind: "chain" },
	],
	packages: { "demo-checks": "1.2.0" },
};

test("检查器：「插入引用」的补全和输入框里的是同一套位置与宽度，最长的引用路径完整显示，不把检查器撑出横向滚动；面板最窄与宽都验", async ({
	page,
	controlPlane,
}) => {
	await publishPackage(controlPlane, { nodes: typedNodes });
	const id = await createScenario(controlPlane, "插入引用", pickerDocument);
	await openEditor(page, id, "typed");

	const openAt = async (width: number) => {
		await page.evaluate((w) => localStorage.setItem("sfly.panel.width", String(w)), width);
		await page.reload();
		await expect(nodeCard(page, "typed")).toBeVisible();
		await nodeCard(page, "typed").click();
		await inspector(page).getByRole("button", { name: "在 count 中插入引用" }).click();
		await expect(inspector(page).getByRole("listbox", { name: "可引用的值" })).toBeVisible();
	};

	for (const { label, width } of [
		{ label: "最窄面板 372", width: 372 },
		{ label: "宽面板 640", width: 640 },
	]) {
		await openAt(width);
		expectPopupFits(label, await popupMetrics(page, '[aria-label="输入 count"]'));
	}
});
