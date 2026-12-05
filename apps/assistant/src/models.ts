import { existsSync, readFileSync } from "node:fs";

/**
 * 模型文件（pi 的 `models.json`）里引用的环境变量。pi 解析 `apiKey`、`headers` 的值时照它自己的模板规则
 * （`resolve-config-value`）：`$NAME`、`${NAME}` 换成环境变量的值，可以夹在别的文字里（`"Bearer $KEY"`）；`$$`、`$!`
 * 是字面的 `$`、`!`。助手服务只把这些引用到的变量交给 pi（别的环境都不给），所以照同一条规则找出来。
 *
 * 认不出、不支持的写法在启动时报出来，不等到一轮失败：
 * - 以 `!` 开头的值是 pi 要执行的命令：命令在 pi 的环境里跑，而这个环境只有上面那几项，助手服务不支持；
 * - `${...}` 里不是合法的变量名：pi 会把它当成字面的文字，多半是写错了。
 */
export interface ModelEnvRefs {
	/** 引用到的变量名，排好序。 */
	names: string[];
	/** 每一处引用：变量名和它在文件里的位置（JSON 路径，如 `.providers.p.apiKey`）。 */
	located: Array<{ name: string; where: string }>;
	/** 认不出、不支持的写法（每条一句话）。 */
	problems: string[];
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;
/**
 * 说明里可以写出来的变量名：常见的环境变量写法（大写字母、数字、下划线）。名字不像这样的不写（见 {@link checkModels}）：
 * 密钥误写在 `$` 后面时（`${sk9abc}`、`k3y$secretXYZ`）它会被当成变量名，写出来就是把密钥写进了说明。
 */
const SHOWABLE_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

/** 模板里的一段：字面的文字，或者一处环境变量引用。 */
export type ConfigPart = { literal: string } | { env: string };

/** 解析一个值（不看以 `!` 开头的命令）：各段，和 `${...}` 里不是合法变量名的个数。照 pi 的 `parseConfigValueTemplate` 逐行写。 */
function scanTemplate(value: string): { parts: ConfigPart[]; invalidRefs: number } {
	const parts: ConfigPart[] = [];
	let invalidRefs = 0;
	const literal = (text: string) => {
		if (!text) return;
		const last = parts[parts.length - 1];
		if (last && "literal" in last) last.literal += text;
		else parts.push({ literal: text });
	};
	let index = 0;
	while (index < value.length) {
		const dollar = value.indexOf("$", index);
		if (dollar < 0) {
			literal(value.slice(index));
			break;
		}
		literal(value.slice(index, dollar));
		const next = value[dollar + 1];
		if (next === "$" || next === "!") {
			literal(next);
			index = dollar + 2;
			continue;
		}
		if (next === "{") {
			const end = value.indexOf("}", dollar + 2);
			if (end < 0) {
				literal("$");
				index = dollar + 1;
				continue;
			}
			const name = value.slice(dollar + 2, end);
			if (NAME.test(name)) parts.push({ env: name });
			else {
				invalidRefs += 1;
				literal(value.slice(dollar, end + 1));
			}
			index = end + 1;
			continue;
		}
		const match = NAME_PREFIX.exec(value.slice(dollar + 1));
		if (match) {
			parts.push({ env: match[0] });
			index = dollar + 1 + match[0].length;
			continue;
		}
		literal("$");
		index = dollar + 1;
	}
	return { parts, invalidRefs };
}

/** 一个值（`apiKey`、header 的值）按 pi 的模板规则分成的各段。 */
export function parseConfigTemplate(value: string): ConfigPart[] {
	return scanTemplate(value).parts;
}

/**
 * 各段拼出的完整值。只认 `env` 里自有的键（#917），变量没有值（没设或空串）时整个值解析不出来，返回 undefined
 * （和 pi 一致：`env?.[name] || process.env[name]`；pi 进程的环境里只有交给它的那些变量）。
 */
export function resolveConfigTemplate(
	parts: readonly ConfigPart[],
	env: NodeJS.ProcessEnv,
): string | undefined {
	let out = "";
	for (const part of parts) {
		if ("literal" in part) {
			out += part.literal;
			continue;
		}
		const value = Object.hasOwn(env, part.env) ? env[part.env] : undefined;
		if (!value) return undefined;
		out += value;
	}
	return out;
}

/** 一个值里引用的变量（照 pi 的模板规则）；认不出的写法记进 `problems`。 */
function templateRefs(value: string, where: string, refs: ModelEnvRefs): void {
	if (value.startsWith("!")) {
		refs.problems.push(
			`${where} 是要执行的命令（以 ! 开头），助手服务不支持：改成 "$变量名" 引用环境变量`,
		);
		return;
	}
	const { parts, invalidRefs } = scanTemplate(value);
	for (const part of parts) {
		if ("env" in part) {
			refs.names.push(part.env);
			refs.located.push({ name: part.env, where });
		}
	}
	// 不回显 `${}` 里的内容：写错的地方可能放着密钥本身。
	for (let i = 0; i < invalidRefs; i++)
		refs.problems.push(
			`${where} 里有写成 \${...} 但不是合法变量名的引用（变量名只能有字母、数字、下划线；pi 会把它当成字面的文字）`,
		);
}

/** 模型文件里 `apiKey`、`headers` 的值引用的环境变量（提供方和模型两层都看）。 */
export function modelEnvRefs(modelsJson: string): ModelEnvRefs {
	const refs: ModelEnvRefs = { names: [], located: [], problems: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(modelsJson);
	} catch {
		// 不带解析器的报错：它会引用文件里的一段（可能是密钥）。
		refs.problems.push("不是合法的 JSON");
		return refs;
	}
	const walk = (value: unknown, path: string) => {
		if (Array.isArray(value)) {
			for (const [i, item] of value.entries()) walk(item, `${path}[${i}]`);
			return;
		}
		if (!value || typeof value !== "object") return;
		for (const [key, item] of Object.entries(value)) {
			const where = `${path}.${key}`;
			if (key === "apiKey" && typeof item === "string") templateRefs(item, where, refs);
			else if (key === "headers" && item && typeof item === "object" && !Array.isArray(item)) {
				for (const [header, v] of Object.entries(item)) {
					if (typeof v === "string") templateRefs(v, `${where}.${header}`, refs);
				}
			} else walk(item, where);
		}
	};
	walk(parsed, "");
	refs.names = [...new Set(refs.names)].sort();
	return refs;
}

/** 要按值打码的模型密钥：写日志的表用 `log`，会话（事件、`events.jsonl`、`pi-stderr.log`、对话记录）的表用 `session`。 */
export interface ModelSecretValues {
	log: string[];
	session: string[];
}

/** 会话的表里，普通 header 引用的值至少这么多个字符（`Array.from` 的长度）才收。 */
const SESSION_MIN_PLAIN_CHARS = 8;
/** 名字像凭据的 header：值按凭据处理。 */
const CREDENTIAL_HEADER = /auth|key|token|secret|passw|credential|cookie|signature/i;
/** 助手服务自己的配置：不交给 pi，pi 的环境里没有。 */
const HOST_ONLY_PREFIX = "SFLY_ASSISTANT_";

/**
 * 模型文件里 `apiKey`、`headers` 位置要按值打码的值（提供方和模型两层都看）。`hostEnv` 是助手服务的环境（只认自有的键）。
 * 以 `!` 开头的值（命令）不看。认不出的 JSON 返回空。
 */
export function modelSecretValues(
	modelsJson: string,
	hostEnv: NodeJS.ProcessEnv,
): ModelSecretValues {
	const log = new Set<string>();
	const session = new Set<string>();
	let parsed: unknown;
	try {
		parsed = JSON.parse(modelsJson);
	} catch {
		return { log: [], session: [] };
	}
	// pi 的环境里只有交给它的变量：拼出来的完整值按它的环境算。
	const piEnv: NodeJS.ProcessEnv = Object.fromEntries(
		Object.entries(hostEnv).filter(([name]) => !name.startsWith(HOST_ONLY_PREFIX)),
	);
	const take = (value: string, credential: boolean) => {
		if (value.startsWith("!")) return;
		const parts = parseConfigTemplate(value);
		for (const part of parts) {
			if (!("env" in part)) continue;
			const ref = Object.hasOwn(hostEnv, part.env) ? (hostEnv[part.env] ?? "") : "";
			if (ref === "") continue;
			log.add(ref);
			if (part.env.startsWith(HOST_ONLY_PREFIX)) continue;
			if (credential || Array.from(ref).length >= SESSION_MIN_PLAIN_CHARS) session.add(ref);
		}
		if (!credential) return;
		const full = resolveConfigTemplate(parts, piEnv);
		if (full === undefined || full === "") return;
		log.add(full);
		session.add(full);
		const scheme = /\s+/.exec(full);
		if (scheme) {
			const rest = full.slice(scheme.index + scheme[0].length);
			if (rest !== "") {
				log.add(rest);
				session.add(rest);
			}
		}
	};
	const walk = (value: unknown) => {
		if (Array.isArray(value)) {
			for (const item of value) walk(item);
			return;
		}
		if (!isRecord(value)) return;
		for (const [key, item] of Object.entries(value)) {
			if (key === "apiKey" && typeof item === "string") take(item, true);
			else if (key === "headers" && isRecord(item)) {
				for (const [header, v] of Object.entries(item)) {
					if (typeof v === "string") take(v, CREDENTIAL_HEADER.test(header));
				}
			} else walk(item);
		}
	};
	walk(parsed);
	return { log: [...log], session: [...session] };
}

/** 模型端点：主机和端口（不带用户名密码、路径、参数），`tls` 是要不要握手（https）。 */
export interface ModelEndpoint {
	host: string;
	port: number;
	tls: boolean;
}

/**
 * 模型配得好不好（#548）：好了给出端点（提供方没有写 `baseUrl` 时是 null：用 pi 内置提供方的地址，助手服务不知道，也就不试连），
 * 不好时 `reason` 写明缺的是哪一项。**`reason` 里只有变量名和文件路径，没有任何值**：它会出现在 `/health`、就绪状态和页面上。
 */
export type ModelCheck =
	| { configured: true; endpoint: ModelEndpoint | null }
	| { configured: false; reason: string };

/** `SFLY_ASSISTANT_MODEL` 末尾可以带的思考强度（pi 的 `--model` 写法）。 */
const THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/** 一个 `baseUrl` 的主机和端口；不是 http(s) 地址时是 undefined。 */
function endpointOf(baseUrl: string): ModelEndpoint | undefined {
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		return undefined;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
	const tls = url.protocol === "https:";
	// `hostname` 里的 IPv6 地址带方括号：连接用的是不带括号的写法。
	const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
	if (host === "") return undefined;
	return { host, port: url.port === "" ? (tls ? 443 : 80) : Number(url.port), tls };
}

interface SelectedModel {
	providerId: string;
	provider: Record<string, unknown>;
	model: Record<string, unknown>;
}

/** 用文件里的哪个模型：`<提供方>/<模型>`（可以带思考强度），也认文件里唯一的、没有重名的模型 id。 */
function selectModel(
	providers: Record<string, unknown>,
	selection: string,
): SelectedModel | undefined {
	const wanted = selection.replace(THINKING_SUFFIX, "");
	const bare: SelectedModel[] = [];
	for (const [providerId, provider] of Object.entries(providers)) {
		if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
		for (const model of provider.models) {
			if (!isRecord(model) || typeof model.id !== "string") continue;
			if (`${providerId}/${model.id}` === wanted) return { providerId, provider, model };
			if (model.id === wanted) bare.push({ providerId, provider, model });
		}
	}
	return bare.length === 1 ? bare[0] : undefined;
}

/**
 * 选中的提供方（和模型）引用的环境变量里用不了的：助手服务的环境里没有值，或者是助手服务自己的配置（`SFLY_ASSISTANT_` 开头：
 * 启动 pi 时不交给它，见 launch.ts，用了也读不到）。**变量名只在像常见的环境变量名时才写进说明**：名字不像的（含小写字母、太长）
 * 多半是把密钥本身写在了 `$` 后面（`${sk9abc}`、`k3y$secretXYZ`），这时说明只写在文件里的位置，不写名字。
 * 像变量名的大写串没法分辨是不是密钥（`$SECRETKEY9`），文档里写明密钥放进环境变量、文件里只写变量名。
 */
function unusableEnvRefs(selected: SelectedModel, env: NodeJS.ProcessEnv): string[] {
	const refs = modelEnvRefs(
		JSON.stringify({ ...selected.provider, models: [selected.model] }),
	).located;
	const found = new Set<string>();
	const problems: string[] = [];
	for (const { name, where } of refs) {
		const reserved = name.startsWith("SFLY_ASSISTANT_");
		// 只认环境里自有的键（#917）：没设的 `toString`、`constructor`、`__proto__` 会读到原型上的东西，当成有值。
		if (!reserved && Object.hasOwn(env, name) && env[name]) continue;
		const place = `模型文件里 providers.${selected.providerId}${where}`;
		const key = `${name}@${where}`;
		if (found.has(key)) continue;
		found.add(key);
		const showable = SHOWABLE_NAME.test(name);
		if (reserved && showable) {
			problems.push(
				`${place} 引用了环境变量 ${name}：SFLY_ASSISTANT_ 开头的是助手服务自己的配置，不会交给 pi，换个名字`,
			);
		} else if (showable) {
			problems.push(`${place} 引用了环境变量 ${name}，助手服务的环境里没有值`);
		} else {
			problems.push(
				`${place} 引用了一个名字不像环境变量的变量，用不了（助手服务的环境里没有值）：是不是把密钥本身写进了 $ 后面？密钥要放进环境变量，文件里只写变量名`,
			);
		}
	}
	return problems;
}

/**
 * 检查模型配置（#548）：模型文件在、能解析、写法认得出；`SFLY_ASSISTANT_MODEL` 选的模型在文件里；选中的提供方（和模型）
 * 引用的环境变量都有值。**不满足时不拒绝启动**：照常起，`/health` 报「模型没有配置」并写明缺什么，新的一轮在开始之前被 503 拒绝。
 * 每次调用都重新读文件（文件很小）：部署者修好了文件，不用重启助手服务（环境变量要重启才变）。
 *
 * 只看选中的提供方引用的变量：文件里别的提供方没有用到，它们的变量没有值不影响这个部署。
 */
export function checkModels(options: {
	modelsFile: string;
	model: string | undefined;
	env: NodeJS.ProcessEnv;
}): ModelCheck {
	const { modelsFile: path, model: selection, env } = options;
	if (!existsSync(path)) {
		return {
			configured: false,
			reason: `没有模型文件 ${path}（SFLY_ASSISTANT_MODELS）：挂上 pi 格式的 models.json`,
		};
	}
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return { configured: false, reason: `读不了模型文件 ${path}（SFLY_ASSISTANT_MODELS）` };
	}
	const refs = modelEnvRefs(text);
	if (refs.problems.length > 0) {
		return {
			configured: false,
			reason: `模型文件 ${path} 有认不出的写法：${refs.problems.join("；")}`,
		};
	}
	const parsed: unknown = JSON.parse(text);
	const providers = isRecord(parsed) && isRecord(parsed.providers) ? parsed.providers : undefined;
	if (providers === undefined) {
		return { configured: false, reason: `模型文件 ${path} 里没有 providers` };
	}
	if (selection === undefined) {
		return {
			configured: false,
			reason: "SFLY_ASSISTANT_MODEL 没有设置：写成 <提供方>/<模型>，和模型文件里的对上",
		};
	}
	const selected = selectModel(providers, selection);
	if (selected === undefined) {
		return {
			configured: false,
			reason: `SFLY_ASSISTANT_MODEL 选的模型不在模型文件 ${path} 里：要和文件里 providers 下的提供方、models 里的 id 对上`,
		};
	}
	const problems = unusableEnvRefs(selected, env);
	if (problems.length > 0) {
		return { configured: false, reason: problems.join("；") };
	}
	const baseUrl = selected.model.baseUrl ?? selected.provider.baseUrl;
	if (baseUrl === undefined) return { configured: true, endpoint: null };
	const endpoint = typeof baseUrl === "string" ? endpointOf(baseUrl) : undefined;
	if (endpoint === undefined) {
		return {
			configured: false,
			reason: `模型文件 ${path} 里选中的模型的 baseUrl 不是 http 或 https 地址`,
		};
	}
	return { configured: true, endpoint };
}
