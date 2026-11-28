import {
	OUTPUT_PATH,
	PARAM_PATH,
	REFERENCE,
	RUN_STATE_FIELD_HINT,
	RUN_STATE_FIELD_PATH,
	RUN_STATE_PATH,
	WHOLE_REFERENCE,
} from "./reference-syntax.js";

/**
 * 引用解析（docs/SEMANTICS.md §2）：派发前把节点输入里的 `${{ ... }}` 替换成实际值（控制面引擎调用）。
 *
 * - `${{ params.<name> }}`：本链的入口参数；
 * - `${{ nodes.<id>.outputs.<key> }}`：本链上排在前面的节点的输出；
 * - `${{ run.state }}`：这次运行此刻的状态（ADR 0031），只在包节点的输入里有；
 * - 整值引用（输入值恰好是一个引用）保持原类型；
 * - 内嵌引用只允许标量（字符串、数字、布尔、null），按字符串拼接；
 * - 对象和数组里的字符串同样解析。
 */

export interface ResolveScope {
	/** 本链的入口参数（已填充默认值）。 */
	params: Record<string, unknown>;
	/** 本链上当前节点之前的节点 ID → 输出；只能引用这里面的节点。 */
	earlierOutputs: ReadonlyMap<string, Record<string, unknown>>;
	/**
	 * always 节点（docs/SEMANTICS.md §2.4）：前面的节点可能失败或被跳过，缺失的输出解析为 null 而不是报错。
	 * 前面的节点都要放进 earlierOutputs（没有输出的放空对象）。
	 */
	missingAsNull?: boolean;
	/**
	 * 这次运行此刻的状态（`RunState`，包节点的输入引用 `run.state` 时由引擎在派发的事务里读出）。
	 * 没有时（异步任务节点的参数映射、等待节点，或节点的输入里没有 run.state）引用它是错误。
	 */
	runState?: unknown;
}

export class InvalidReferenceError extends Error {}

function lookup(path: string, scope: ResolveScope): unknown {
	const param = PARAM_PATH.exec(path);
	if (param) {
		const name = param[1] as string;
		if (!Object.hasOwn(scope.params, name)) {
			throw new InvalidReferenceError(
				`\${{ ${path} }}: params.${name} is not declared by the chain entry`,
			);
		}
		return scope.params[name];
	}
	if (RUN_STATE_PATH.test(path)) {
		if (scope.runState === undefined) {
			throw new InvalidReferenceError(
				`\${{ ${path} }}: run.state can only be used in the inputs of a package node`,
			);
		}
		return scope.runState;
	}
	const output = OUTPUT_PATH.exec(path);
	if (output) {
		const [, nodeId, key] = output as unknown as [string, string, string];
		const outputs = scope.earlierOutputs.get(nodeId);
		if (!outputs) {
			throw new InvalidReferenceError(
				`\${{ ${path} }}: nodes.${nodeId} is not an earlier node on this chain`,
			);
		}
		if (!Object.hasOwn(outputs, key)) {
			if (scope.missingAsNull) return null;
			throw new InvalidReferenceError(
				`\${{ ${path} }}: output '${key}' of nodes.${nodeId} is missing`,
			);
		}
		return outputs[key];
	}
	throw new InvalidReferenceError(
		`\${{ ${path} }}: invalid reference, expected params.<name>, nodes.<id>.outputs.<key> or run.state${
			RUN_STATE_FIELD_PATH.test(path) ? `；${RUN_STATE_FIELD_HINT}` : ""
		}`,
	);
}

/**
 * 整值引用：值恰好是一个引用（`${{ a }}`，解析后保持原类型）时返回引用的路径，否则 undefined。两段引用夹着文字
 * （`${{ a }}-${{ b }}`）不是整值引用，按字符串拼接。解析和其他要分辨整值引用的地方都用它，不各自配正则。
 */
export function wholeReference(value: string): string | undefined {
	const path = WHOLE_REFERENCE.exec(value)?.[1];
	return path === undefined || path.includes("}}") ? undefined : path;
}

function resolveString(value: string, scope: ResolveScope): unknown {
	const whole = wholeReference(value);
	if (whole !== undefined) return lookup(whole, scope);
	return value.replace(REFERENCE, (_match, path: string) => {
		const resolved = lookup(path, scope);
		if (resolved !== null && typeof resolved === "object") {
			throw new InvalidReferenceError(
				`\${{ ${path} }}: embedded references must resolve to a scalar, got ${Array.isArray(resolved) ? "array" : "object"}`,
			);
		}
		return String(resolved);
	});
}

function resolveValue(value: unknown, scope: ResolveScope): unknown {
	if (typeof value === "string") return resolveString(value, scope);
	if (Array.isArray(value)) return value.map((item) => resolveValue(item, scope));
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveValue(v, scope)]));
	}
	return value;
}

/** 解析一个节点的全部输入；引用无效时抛出 InvalidReferenceError（任务以 config_error 失败）。 */
export function resolveInputs(
	inputs: Record<string, unknown>,
	scope: ResolveScope,
): Record<string, unknown> {
	return resolveValue(inputs, scope) as Record<string, unknown>;
}
