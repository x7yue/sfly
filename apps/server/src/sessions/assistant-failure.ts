import type {
	AssistantErrorCode,
	AssistantHealth,
	ReadinessProblem,
	SessionErrorCode,
	SessionEventBody,
} from "@sfly/schema";
import { AssistantError, AssistantUnreachableError } from "./assistant-client.js";

interface Failure {
	status: 409 | 503;
	code: SessionErrorCode;
	message: string;
	/** `turn_end` 的结局：模型不可用，或者别的失败。 */
	outcome: "model_unavailable" | "failed";
}

/**
 * `prompt` 没有得到 202 时，这一轮有没有可能已经在助手服务那边开始（协议：503 在登记之前判断，是确定没开始；助手服务明确拒绝的
 * 409、4xx 也是）：别的 5xx、超时、连接在发出请求之后断了是结果未知；**只有请求一个字节都没发出去**（连接没建起来：被拒绝、
 * 域名解析不了、没有路由、建立连接就超时）才是一定没有开始，认不出的错也算未知（白名单，
 * {@link AssistantUnreachableError.outcomeUnknown}、`outcomeUnknown()`）。
 */
export function promptMayHaveStarted(error: unknown): boolean {
	if (error instanceof AssistantError) return error.status >= 500 && error.status !== 503;
	if (error instanceof AssistantUnreachableError) return error.outcomeUnknown;
	// 别的错（请求体序列化不了、环境变量生成出错……）发生在请求发出之前，这一轮一定没有开始。
	return false;
}

/**
 * 这一轮没有开始，原因是助手服务此刻起不了新的一轮：连不上（请求一个字节都没发出去），或者助手服务回 503（含 `process_limit`）。
 * 别的明确的拒绝（409、4xx）是这一个会话的事，不算；结果未知的也不算（{@link promptMayHaveStarted}）。
 */
export function assistantCannotStart(error: unknown): boolean {
	if (error instanceof AssistantError) return error.status === 503;
	if (error instanceof AssistantUnreachableError) return !error.outcomeUnknown;
	return false;
}

/** 助手服务给的原因进就绪状态和错误说明之前截到这么长（它是助手服务自己写的一句话：文件路径、变量名、主机和端口）。 */
const MODEL_REASON_MAX_CHARS = 300;

/**
 * 助手服务的 `/health` 里模型的状态 → 就绪状态里的一项问题（#548）：没有配置写「没有配置模型：<缺什么>」（原因是助手服务写的，
 * 只有变量名和文件路径，没有值），连不上写「<原因>（上次检查：N 分钟前）」；没问题（含还没检查过、不知道端点）时没有。
 */
export function modelProblem(
	model: AssistantHealth["model"],
	now: number,
): ReadinessProblem | undefined {
	const reason = (model.reason ?? "").slice(0, MODEL_REASON_MAX_CHARS);
	if (!model.configured) {
		return {
			kind: "model_not_configured",
			message: `没有配置模型：${reason === "" ? "原因不明" : reason}`,
		};
	}
	if (model.reachable !== false) return undefined;
	const what = reason === "" ? "连不上模型端点" : reason;
	const ago =
		model.checked_at === null ? "" : `（上次检查：${agoText(now - Date.parse(model.checked_at))}）`;
	return { kind: "model_unreachable", message: `${what}${ago}` };
}

/** 「N 分钟前」：不到 1 分钟写「刚才」，不到 1 小时按分钟，再久按小时。 */
function agoText(elapsedMs: number): string {
	const minutes = Math.floor(Math.max(0, elapsedMs) / 60_000);
	if (minutes < 1) return "刚才";
	if (minutes < 60) return `${minutes} 分钟前`;
	return `${Math.floor(minutes / 60)} 小时前`;
}

/** 助手服务没接住这一轮：翻译成接口的错误码和这一轮的结局。 */
export function describeFailure(error: unknown): Failure {
	if (error instanceof AssistantError) {
		// 说明是按错误码给的固定的一句（`AssistantError.message`），助手服务自己写的那句话只进日志。
		const code: AssistantErrorCode | undefined = error.code;
		if (code === "turn_running") {
			return { status: 409, code: "turn_running", message: error.message, outcome: "failed" };
		}
		if (code === "model_not_configured" || code === "model_unreachable") {
			return {
				status: 503,
				code: "model_unavailable",
				message: error.message,
				outcome: "model_unavailable",
			};
		}
		return {
			status: 503,
			code: "assistant_unavailable",
			message: error.message,
			outcome: "failed",
		};
	}
	return {
		status: 503,
		code: "assistant_unavailable",
		message: publicMessage(error),
		outcome: "failed",
	};
}

/**
 * 回给请求的人、写进就绪状态和 `turn_end` 的说明：连不上的一句（只有原因的种类，见 {@link AssistantUnreachableError}），
 * 别的意外错误只说「助手服务出错」，原文只进日志。
 */
export function publicMessage(error: unknown): string {
	if (error instanceof AssistantUnreachableError || error instanceof AssistantError) {
		return error.message;
	}
	return "助手服务出错";
}

/** 控制面补的 `turn_end`：这一轮没有交到助手服务手上，没有工具调用和模型调用。 */
export function failureEnd(turn: number, failure: Failure): SessionEventBody {
	return {
		type: "turn_end",
		turn,
		outcome: failure.outcome,
		reason: failure.message,
		steps: 0,
		model_calls: 0,
		duration_ms: 0,
		...(failure.outcome === "model_unavailable" && { error_class: "other" as const }),
	};
}
