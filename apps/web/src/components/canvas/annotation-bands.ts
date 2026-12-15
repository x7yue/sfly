import { ANNOTATION_NOTE, ANNOTATION_PADDING } from "@sfly/orchestration";

/**
 * 注释框的标题带摆在哪里（#337）。
 *
 * 标题带写在框外左上方、贴着框顶。语义缩放让字号在屏幕上不小于 14px（zoom-text 的 `ZOOM_TEXT_BAND`），
 * 缩小视图时字在世界坐标里反而变大，框与框之间的距离却按缩放变小：顶边相近、左右又挨着的两个框，标题带
 * 就落在同一行上叠在一起；后画的框还会把自己的标题压在别的框的备注卡片上（最左边是备注图标）。
 *
 * 叠不叠取决于两个框离多近、标题写多长，不是一个固定的缩放比例——同一个缩放下有的框叠、有的是好的。
 * 所以这里不按缩放比例退让，而是按几何算：每个标题带从贴着框顶的位置开始，水平方向够得着谁就抬到谁上面，
 * 抬到不挡为止。不管缩放到多少，只要抬得动，标题带之间就不会叠，也不会压住别的框的备注图标。
 * 抬不动（很多框叠在一处、超过上限）时停在最高那一行挤着，不藏起来：标题带是选中注释框的手柄。
 *
 * 挡路的：
 * - 已经摆好的、别的框的标题带：按画的顺序先来先放，后来的让路。后画的框本来就画在上层，让开之后两个都看得见。
 * - 别的框的备注卡片：卡片最左边是备注图标，标题压上去就是 #337 里「图标被另一个框盖住」的样子。
 * - 往上抬的时候还要躲开节点卡片：注释框画在节点下面（z 序见 AnnotationBoxes），抬进卡片底下就既看不见也点不到；
 *   贴着框顶那一格不算，标题带本来就在那儿，最多压着上一行卡片的底边一点（和没有这个规则之前一样）。
 * 自己的东西不算：自己的备注在自己框里、在自己标题带下面，自己的框在标题带下面。
 *
 * 所有量都是画布坐标（世界像素）：屏幕上是均匀缩放加平移，世界坐标里不相交的，屏幕上也不会相交。
 */

/** 标题带按底边贴在框上方多高：缩小视图时字变大、往上长，留出空地不压住框线。 */
export const TITLE_GAP = 6;

/** 上下两个标题带之间、标题带和备注卡片之间，至少留的空隙（世界像素）。 */
export const TITLE_CLEARANCE = 4;

/** 抬高的行距（世界像素）：按标题带自己的高度算，算上限用。 */
export const TITLE_LANE_GAP = 4;

/** 最多往上抬几行那么高：再高就离自己的框太远，认不出是谁的标题了。再挤就停在这一行上（不藏起来）。 */
export const MAX_TITLE_LANES = 3;

/** 画布坐标里的矩形。 */
export interface BandRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

/** 标题带的尺寸（世界像素），量出来才知道——字号随缩放变，宽度跟着变。 */
export interface BandSize {
	width: number;
	height: number;
}

/** 摆标题带时要知道的一个注释框。 */
export interface BandSubject {
	/** 注释框 ID。 */
	id: string;
	/** 框身。 */
	frame: BandRect;
	/** 标题带量到的尺寸；还没量到时为 null。 */
	size: BandSize | null;
	/** 框里的备注卡片；没有备注时为 null。 */
	note: BandRect | null;
}

/** 标题带按 CSS `bottom` 放时离框底的距离：贴着框顶是框高加空地，往上抬多少再加多少。 */
export function titleBandOffset(frameHeight: number, lift: number): number {
	return frameHeight + TITLE_GAP + lift;
}

/** 标题带在画布坐标里的矩形：左边和框对齐、底边贴着框顶往上抬 `lift`。 */
export function titleBandRect(frame: BandRect, size: BandSize, lift: number): BandRect {
	const bottom = frame.top - TITLE_GAP - lift;
	return { left: frame.left, top: bottom - size.height, width: size.width, height: size.height };
}

/** 框里备注卡片的矩形：和 AnnotationBoxes 里备注卡片的定位一致（左右内边距之间，贴着框顶，高度固定）。 */
export function noteCardRect(frame: BandRect): BandRect {
	return {
		left: frame.left + ANNOTATION_PADDING.left,
		top: frame.top + ANNOTATION_PADDING.top,
		width: frame.width - ANNOTATION_PADDING.left - ANNOTATION_PADDING.right,
		height: ANNOTATION_NOTE.height,
	};
}

/**
 * 每个注释框的标题带往上抬多高（世界像素），每个都有值、不藏起来：标题带是选中注释框的手柄，藏起来就没法选中了。
 * 按画的顺序摆：数组里靠前的先挑，靠后的让路。还没量到尺寸的框先贴着框画，也不占位。
 * `cards` 是画布上的节点卡片：抬起来以后标题带不能落到它们底下（注释框画在节点下面），贴框顶那一格不受限。
 */
export function placeTitleBands(
	subjects: readonly BandSubject[],
	cards: readonly BandRect[] = [],
): Map<string, number> {
	const notes = subjects.flatMap((subject) =>
		subject.note ? [{ id: subject.id, rect: subject.note }] : [],
	);
	const bands: BandRect[] = [];
	const lifts = new Map<string, number>();
	for (const subject of subjects) {
		if (!subject.size) {
			lifts.set(subject.id, 0);
			continue;
		}
		const obstacles = [
			...bands,
			...notes.filter((note) => note.id !== subject.id).map((note) => note.rect),
		];
		const lift = liftTitleBand(subject.frame, subject.size, obstacles, cards);
		lifts.set(subject.id, lift);
		bands.push(titleBandRect(subject.frame, subject.size, lift));
	}
	return lifts;
}

/** 给一个标题带找位置：底边从贴着框顶开始，谁在它下面、水平又够得着，就退到谁上面，直到谁都碰不着。 */
function liftTitleBand(
	frame: BandRect,
	size: BandSize,
	obstacles: readonly BandRect[],
	cards: readonly BandRect[],
): number {
	const gap = TITLE_CLEARANCE;
	// 贴着框顶时标题带的底边。
	const resting = frame.top - TITLE_GAP;
	// 水平方向够得着（含空隙）的才挡路。
	const reachable = (other: BandRect) =>
		frame.left < other.left + other.width + gap && other.left < frame.left + size.width + gap;
	const near = obstacles.filter(reachable);
	const nearCards = cards.filter(reachable);
	// 底边落在这个区间里会和对方贴上或压上：退到它上方（底边 ≤ 它的顶边减空隙），或者落在它下方（底边 ≥ 它的
	// 底边加空隙再加自己的高度）。只往上退，所以「上方」是唯一的方向。
	const blocked = (bottom: number, other: BandRect) =>
		bottom > other.top - gap && bottom < other.top + other.height + gap + size.height;
	const maxLift = MAX_TITLE_LANES * (size.height + TITLE_LANE_GAP);
	// 抬起来以后落到节点卡片底下就看不见、点不到了；贴着框顶那一格不算，标题带本来就在那儿。
	const underCard = (lift: number) =>
		lift > 0 && nearCards.some((card) => blocked(resting - lift, card));
	let bottom = resting;
	// 每轮至少退到某个挡路者的上方，底边严格变小，最多退 obstacles 加卡片的次数就收敛（写死上限，不靠猜）。
	for (let round = 0; round <= near.length + nearCards.length; round++) {
		const blockers = near.filter((other) => blocked(bottom, other));
		// 节点卡片只在抬起来以后才躲：贴着框顶那一格是标题带自己的位置。
		const cardBlockers = bottom < resting ? nearCards.filter((card) => blocked(bottom, card)) : [];
		const all = [...blockers, ...cardBlockers];
		if (!all.length) break;
		bottom = Math.min(...all.map((other) => other.top - gap));
	}
	const ideal = resting - bottom;
	// 抬到上限还躲不开（很多框叠在一处）：停在最高那一行，宁可和别的标题带挤一挤——后画的上层，还看得见、点得到。
	if (ideal <= maxLift && !underCard(ideal)) return ideal;
	// 上限以内从高往低找第一个不落到卡片底下的位置：上限本身，或者某张挡路的卡片正下方。
	const candidates = [
		maxLift,
		...nearCards.map((card) => resting - (card.top + card.height + gap + size.height)),
	].filter((lift) => lift > 0 && lift <= maxLift);
	const free = candidates.sort((a, b) => b - a).find((lift) => !underCard(lift));
	// 哪儿都在卡片底下就贴着框顶：那一格本来就不躲卡片。
	return free ?? 0;
}
