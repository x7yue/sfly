import { describe, expect, it } from "vitest";
import {
	type BandRect,
	type BandSubject,
	MAX_TITLE_LANES,
	noteCardRect,
	placeTitleBands,
	TITLE_CLEARANCE,
	TITLE_GAP,
	TITLE_LANE_GAP,
	titleBandOffset,
	titleBandRect,
} from "./annotation-bands";

/** 量到的标题带尺寸，所有用例都一样：80×20。 */
const band = { width: 80, height: 20 };
/** 抬一行（一个带高加行距）。 */
const lane = band.height + TITLE_LANE_GAP;
const frame = (left: number, top: number, width = 200, height = 120): BandRect => ({
	left,
	top,
	width,
	height,
});

const subject = (
	id: string,
	box: BandRect,
	rest: { size?: BandSubject["size"]; note?: BandRect | null } = {},
): BandSubject => ({ id, frame: box, size: rest.size ?? band, note: rest.note ?? null });

/** 两个矩形压在一起（不留空隙）。 */
const crossing = (a: BandRect, b: BandRect) =>
	a.left < b.left + b.width &&
	b.left < a.left + a.width &&
	a.top < b.top + b.height &&
	b.top < a.top + a.height;

/** 两个矩形上下至少隔了 `gap`（水平方向挨着时才谈得上）。 */
const apart = (a: BandRect, b: BandRect, gap = TITLE_CLEARANCE) =>
	a.top + a.height + gap <= b.top || b.top + b.height + gap <= a.top;

describe("titleBandOffset", () => {
	it("贴着框顶是框高加空地，往上抬多少再加多少", () => {
		expect(titleBandOffset(120, 0)).toBe(120 + TITLE_GAP);
		expect(titleBandOffset(120, lane)).toBe(120 + TITLE_GAP + lane);
	});
});

describe("titleBandRect", () => {
	it("左边和框对齐，底边贴着框顶往上抬", () => {
		const box = frame(40, 300);
		expect(titleBandRect(box, band, 0)).toEqual({
			left: 40,
			top: 300 - TITLE_GAP - 20,
			width: 80,
			height: 20,
		});
		// 抬一行：整个带往上挪一行，高度不变。
		expect(titleBandRect(box, band, lane).top).toBe(300 - TITLE_GAP - lane - 20);
	});
});

describe("noteCardRect", () => {
	it("备注卡片在框里顶部、左右留内边距", () => {
		const box = frame(40, 300);
		const note = noteCardRect(box);
		expect(note.left).toBeGreaterThan(box.left);
		expect(note.top).toBeGreaterThan(box.top);
		expect(note.left + note.width).toBeLessThan(box.left + box.width);
		expect(note.width).toBeGreaterThan(0);
	});
});

describe("placeTitleBands", () => {
	it("离得远的框都贴着框顶", () => {
		const lifts = placeTitleBands([subject("a", frame(0, 0)), subject("b", frame(1000, 0))]);
		expect([...lifts]).toEqual([
			["a", 0],
			["b", 0],
		]);
	});

	it("顶边一样、左右挨着的框，后挑的抬到前一个带的上方", () => {
		// 第一个框的带占 0..80，第二个框从 40 起：同一行上会压住 40..80。抬一个带高加空隙就分开了。
		const lifts = placeTitleBands([subject("a", frame(0, 0)), subject("b", frame(40, 0))]);
		expect(lifts.get("a")).toBe(0);
		expect(lifts.get("b")).toBe(lane);
	});

	it("抬上去的带不再和别人的带相交，也留够了空隙", () => {
		const a = subject("a", frame(0, 0));
		const b = subject("b", frame(40, 0));
		const lifts = placeTitleBands([a, b]);
		const first = titleBandRect(a.frame, band, lifts.get("a") ?? 0);
		const second = titleBandRect(b.frame, band, lifts.get("b") ?? 0);
		expect(crossing(first, second)).toBe(false);
		expect(apart(first, second)).toBe(true);
		expect(second.top).toBeLessThan(first.top);
	});

	it("水平方向拉开到不用让路就不抬；差一点就要抬", () => {
		// 带占 0..80，空隙 4：下一个框从 84 起正好不用让，从 83 起要让。
		expect(placeTitleBands([subject("a", frame(0, 0)), subject("b", frame(84, 0))]).get("b")).toBe(
			0,
		);
		expect(placeTitleBands([subject("a", frame(0, 0)), subject("b", frame(83, 0))]).get("b")).toBe(
			lane,
		);
	});

	it("顶边差一点、抬半行又落进上面那个带的空隙时，接着往上抬", () => {
		// 第一个框的带在 -26..-6。第二个框顶边 10：贴着它自己的框顶（4..24）会压住第一个带，
		// 抬到第一个带上方（底边 -30）才不压，所以抬 34，比一整行（24）多、比两行（48）少。
		const lifts = placeTitleBands([subject("a", frame(0, 0)), subject("b", frame(0, 10))]);
		expect(lifts.get("b")).toBe(34);
		const first = titleBandRect(frame(0, 0), band, 0);
		const second = titleBandRect(frame(0, 10), band, 34);
		expect(apart(first, second)).toBe(true);
	});

	it("顶边落在别人框里时，带抬到那个框的上面：既不压备注，也不压它的标题", () => {
		// 前一个框（备注卡片 20..40）的带在 -26..-6；后一个框顶边 40，它的带贴着框顶是 14..34，
		// 先压备注（要退到 16 以上），退上去又压前一个框的带（要退到 -30），所以一直退到 -30，抬 64。
		const owner = subject("owner", frame(0, 0));
		const ownerNote: BandRect = { left: 10, top: 20, width: 100, height: 20 };
		const onTop = subject("onTop", frame(0, 40));
		expect(crossing(titleBandRect(onTop.frame, band, 0), ownerNote)).toBe(true);
		const lifts = placeTitleBands([{ ...owner, note: ownerNote }, onTop]);
		expect(lifts.get("onTop")).toBe(64);
		const placed = titleBandRect(onTop.frame, band, 64);
		expect(crossing(placed, ownerNote)).toBe(false);
		expect(apart(placed, ownerNote)).toBe(true);
		expect(apart(placed, titleBandRect(owner.frame, band, 0))).toBe(true);
	});

	it("自己的备注不影响自己的标题带", () => {
		const box = frame(0, 0);
		expect(placeTitleBands([subject("a", box, { note: noteCardRect(box) })]).get("a")).toBe(0);
	});

	it(`叠在同一处最多往上抬 ${MAX_TITLE_LANES} 行，再挤就停在最高那行上，不藏起来`, () => {
		const subjects = Array.from({ length: 5 }, (_, i) => subject(`a${i}`, frame(0, 0)));
		const lifts = placeTitleBands(subjects);
		expect(subjects.map((s) => lifts.get(s.id))).toEqual([
			0,
			lane,
			2 * lane,
			MAX_TITLE_LANES * lane,
			MAX_TITLE_LANES * lane,
		]);
	});

	it("再挤也不藏起来：每个标题带都有位置，而且都不超过上限", () => {
		const subjects = Array.from({ length: 8 }, (_, i) => subject(`a${i}`, frame(0, 0)));
		const lifts = placeTitleBands(subjects);
		for (const s of subjects) {
			const lift = lifts.get(s.id);
			expect(lift, s.id).toBeTypeOf("number");
			expect(lift ?? 0).toBeGreaterThanOrEqual(0);
			expect(lift ?? 0).toBeLessThanOrEqual(MAX_TITLE_LANES * lane);
		}
	});

	it("挤到上限以后，别处的框照样贴着框顶", () => {
		const subjects = Array.from({ length: 4 }, (_, i) => subject(`a${i}`, frame(0, 0)));
		subjects.push(subject("far", frame(1000, 0)));
		expect(placeTitleBands(subjects).get("far")).toBe(0);
	});

	it("还没量到尺寸的框先贴着框顶，不占位", () => {
		const lifts = placeTitleBands([
			{ id: "a", frame: frame(0, 0), size: null, note: null },
			subject("b", frame(0, 0)),
		]);
		expect(lifts.get("a")).toBe(0);
		expect(lifts.get("b")).toBe(0);
	});

	it("坐标负数的框也一样算", () => {
		const lifts = placeTitleBands([
			subject("a", frame(-500, -300)),
			subject("b", frame(-460, -300)),
		]);
		expect(lifts.get("b")).toBe(lane);
	});

	it("行距不小于空隙：相邻两行永远放得下", () => {
		const a = titleBandRect(frame(0, 0), band, 0);
		const b = titleBandRect(frame(0, 0), band, lane);
		expect(TITLE_LANE_GAP).toBeGreaterThanOrEqual(TITLE_CLEARANCE);
		expect(crossing(a, b)).toBe(false);
		expect(apart(a, b)).toBe(true);
	});

	it("抬起来正好落到节点卡片底下时，接着抬到卡片上方", () => {
		// 卡片在 -60..-20：后一个框抬一行是 -50..-30，整条在卡片底下（注释框画在节点下面，看不见也点不到）。
		const a = subject("a", frame(0, 0));
		const b = subject("b", frame(40, 0));
		const card: BandRect = { left: 0, top: -60, width: 400, height: 40 };
		const lifts = placeTitleBands([a, b], [card]);
		// 贴着框顶（-26..-6）也压着卡片的底边（-26..-20），但那一格是标题自己的位置，不算。
		expect(lifts.get("a")).toBe(0);
		// 退到卡片的顶边再留空隙：底边 -64，抬 58（两行 48 多、三行 72 少）。
		expect(lifts.get("b")).toBe(58);
		const placed = titleBandRect(b.frame, band, 58);
		expect(apart(placed, card)).toBe(true);
		expect(apart(placed, titleBandRect(a.frame, band, 0))).toBe(true);
	});

	it("水平方向够不着的节点卡片不挡路", () => {
		const a = subject("a", frame(0, 0));
		const b = subject("b", frame(40, 0));
		const card: BandRect = { left: 1000, top: -60, width: 200, height: 40 };
		expect(placeTitleBands([a, b], [card]).get("b")).toBe(lane);
	});

	it("不用抬的框不受贴着框顶的卡片影响", () => {
		const card: BandRect = { left: 0, top: -60, width: 400, height: 40 };
		expect(placeTitleBands([subject("a", frame(0, 0))], [card]).get("a")).toBe(0);
	});

	it("卡片太高、抬到它上方超过上限时，退到卡片正下方，不藏起来", () => {
		const a = subject("a", frame(0, 0));
		const b = subject("b", frame(40, 0));
		// 卡片 -120..-40：后一个框抬一行（-50..-30）压着卡片底边，退到卡片上方要抬 118，超过三行。
		// 往上抬不成就停在卡片正下方（底边 -16，比贴框顶高 10），标题还看得见、点得到。
		const card: BandRect = { left: 0, top: -120, width: 400, height: 80 };
		const lifts = placeTitleBands([a, b], [card]);
		expect(lifts.get("b")).toBe(10);
		const placed = titleBandRect(b.frame, band, 10);
		expect(crossing(placed, card)).toBe(false);
		expect(apart(placed, card)).toBe(true);
	});
});
