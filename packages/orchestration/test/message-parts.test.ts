import type { StoredOrchestrationDocument } from "@sfly/schema";
import { describe, expect, it } from "vitest";
import {
	annotationWarnings,
	checkConnection,
	checkConnectionParts,
	documentWarnings,
	feishuBotParts,
	insertAfter,
	type MessagePart,
	messagePartsOf,
	messageText,
	outgoingProblemParts,
	removeNodes,
} from "../src/index.js";

// 拒绝原因、警告的各段（#714）：成员写的值单独一段，拼起来和原来的句子一字不差；控制台按段显示，名字在自己的边界上处理。

const ZWJ = "‍";
const DISPLAY = `${ZWJ}取数\t甲`;
const ID = `${ZWJ}fetch`;

const names = (parts: readonly MessagePart[]) =>
	parts.flatMap((p) => (typeof p === "string" ? [] : [`${p.field}=${p.text}`]));

const doc = {
	default_agent: "linux",
	packages: { std: "1.0.0" },
	nodes: [
		{ id: "entry", kind: "entry", params: [] },
		{ id: ID, kind: "package", package: "std", node: "shell", display_name: DISPLAY, inputs: {} },
		{ id: "check", kind: "package", package: "std", node: "shell", inputs: {} },
		{ id: "late", kind: "package", package: "std", node: "shell", inputs: {} },
	],
	edges: [
		{ from: "entry", to: ID, kind: "chain" },
		{ from: ID, to: "check", kind: "chain" },
	],
	annotations: [{ id: "box", title: `${ZWJ}框\t题`, nodes: ["ghost"], subflows: [] }],
} as unknown as StoredOrchestrationDocument;

describe("拒绝原因和警告的各段", () => {
	it("连线被拒绝（已有出线）：「显示名称（节点 ID）」的两个名字各自一段，拼起来就是原来的句子", () => {
		const edge = { from: ID, to: "late", kind: "chain" as const };
		const parts = checkConnectionParts(doc, edge) ?? [];
		expect(messageText(parts)).toBe(checkConnection(doc, edge));
		expect(messageText(parts)).toBe(`节点 ${DISPLAY}（${ID}） 已有出线，链不能分叉`);
		expect(names(parts)).toEqual([`node.display_name=${DISPLAY}`, `node.id=${ID}`]);
		expect(names(outgoingProblemParts(doc, ID, "chain") ?? [])).toEqual([`node.id=${ID}`]);
	});

	it("文档操作被拒绝：`reason` 照旧，各段按对象登记（`messagePartsOf`），字段不变", () => {
		const edit = insertAfter(doc, `${ZWJ}ghost`, { id: "new", kind: "package" } as never);
		expect(edit.ok).toBe(false);
		if (edit.ok) return;
		expect(Object.keys(edit)).toEqual(["ok", "reason"]);
		expect(messageText(messagePartsOf(edit))).toBe(edit.reason);
		expect(names(messagePartsOf(edit))).toEqual([`node.id=${ZWJ}ghost`]);
		const removed = removeNodes(doc, ["entry"]);
		expect(removed.ok).toBe(false);
		if (removed.ok) return;
		expect(messageText(messagePartsOf(removed))).toBe(removed.reason);
	});

	it("注释框的警告：标题和 ID、提到的节点各自一段", () => {
		const [warning] = annotationWarnings(doc);
		expect(warning).toBeDefined();
		if (!warning) return;
		const parts = messagePartsOf(warning);
		expect(messageText(parts)).toBe(warning.message);
		expect(names(parts)).toEqual([
			`annotation.title=${ZWJ}框\t题`,
			"annotation.id=box",
			"node.id=ghost",
		]);
	});

	it("全部警告：每一条的各段拼起来都是它的 message；接口返回的（复制出来的）对象取不到各段，整句是一段", () => {
		const warnings = documentWarnings(doc, new Map(), { agents: new Set(), feishuBots: new Set() });
		expect(warnings.length).toBeGreaterThan(0);
		for (const warning of warnings) {
			expect(messageText(messagePartsOf(warning))).toBe(warning.message);
		}
		const copied = { ...warnings[0] } as { message: string };
		expect(messagePartsOf(copied)).toEqual([copied.message]);
	});
});

describe("警告对象的字段", () => {
	it("字段和顺序不变：code、message、其余（接口返回的 JSON 一字不差）", () => {
		const [warning] = annotationWarnings(doc);
		expect(Object.keys(warning ?? {})).toEqual(["code", "message", "annotation_id", "target"]);
	});
});

describe("控制面写好的句子里的飞书机器人名称（feishuBotParts）", () => {
	const BOT = `${ZWJ}旧群`;

	it("第一个「飞书机器人「」后面紧跟着这个机器人的名字和「」」：拆成三段，拼起来就是原句", () => {
		const text = `飞书机器人「${BOT}」投递失败：关键词不匹配`;
		const parts = feishuBotParts(text, BOT);
		expect(parts).toEqual([
			"飞书机器人「",
			{ field: "feishu_bot.name", text: BOT },
			"」投递失败：关键词不匹配",
		]);
		expect(messageText(parts)).toBe(text);
	});

	it("名字里带「」」「飞书机器人「」也只按已知的名字定位", () => {
		const bot = "甲」飞书机器人「乙";
		const text = `已丢弃：机器人已删除。飞书机器人「${bot}」已被删除`;
		expect(feishuBotParts(text, bot)).toEqual([
			"已丢弃：机器人已删除。飞书机器人「",
			{ field: "feishu_bot.name", text: bot },
			"」已被删除",
		]);
	});

	it("对不上时整句是一段：名字不同、只是前缀、没有「飞书机器人「」、名字为空", () => {
		const text = `飞书机器人「${BOT}」投递失败：网络错误`;
		expect(feishuBotParts(text, "别的群")).toEqual([text]);
		expect(feishuBotParts(text, ZWJ)).toEqual([text]);
		expect(feishuBotParts("投递失败：网络错误", BOT)).toEqual(["投递失败：网络错误"]);
		expect(feishuBotParts("飞书机器人「」投递失败", "")).toEqual(["飞书机器人「」投递失败"]);
	});
});
