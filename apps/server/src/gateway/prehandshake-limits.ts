/**
 * 同一个来源地址上同时还没完成握手的连接数上限（#724）：一个来源不能用没握手的连接把名额占满，让别的 Agent 连不上。握手的时限一到这些
 * 连接就释放。网关前面有反向代理、或很多 Agent 在同一个出口后面时，它们共用一个来源的名额：机群大时用
 * SFLY_AGENT_MAX_PREHANDSHAKE_PER_SOURCE 调大（同时调大总上限）。
 */
export const AGENT_MAX_PREHANDSHAKE_PER_SOURCE = 128;

/**
 * 所有来源合计同时还没完成握手的连接数上限：超过的新连接被拒绝，已经在握手的不受影响。它不能比每个来源的上限小太多（启动时检查），
 * 免得一个来源独自把名额占满。
 */
export const AGENT_MAX_PREHANDSHAKE = 1024;

/** 总上限至少是每来源上限的几倍（启动时检查；写进启动报错和部署文档）。 */
const PREHANDSHAKE_TOTAL_FACTOR = 8;

/** 这两个上限能设的最大值（环境变量检查用）。 */
export const MAX_PREHANDSHAKE_SETTING = 4096;

/**
 * 两个上限不合理时的说明；合理时是 undefined。`names` 是它们的来源（环境变量名或选项名），`total`、`perSource` 是最终生效的值
 * （配的，没配就是默认的）。说明里带两个当前值，不带别的。
 */
export function prehandshakeLimitProblem(
	total: number,
	perSource: number,
	names: { total: string; perSource: string },
): string | undefined {
	if (total >= PREHANDSHAKE_TOTAL_FACTOR * perSource) return undefined;
	return `${names.total} 必须不小于 ${names.perSource} 的 ${PREHANDSHAKE_TOTAL_FACTOR} 倍（现在是 ${total} 和 ${perSource}）`;
}
