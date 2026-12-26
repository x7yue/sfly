import { strToU8, zipSync } from "fflate";

/** 一份合法的节点包元信息（sfly-package.json），可以覆盖任意字段。 */
export function packageMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		name: "demo-checks",
		version: "1.2.0",
		requires_python: ">=3.10",
		nodes: [
			{
				name: "http_check",
				title: "HTTP 检查",
				entry: "demo_checks.http:http_check",
				inputs: {
					type: "object",
					properties: {
						url: { type: "string" },
						expect: { type: "integer", default: 200 },
					},
					required: ["url"],
				},
				outputs: { type: "object", properties: { status: { type: "integer" } } },
			},
			{
				name: "ping",
				title: "ping",
				entry: "demo_checks.http:ping_host",
				inputs: { type: "object", properties: { host: { type: "string" } }, required: ["host"] },
				outputs: { type: "object", properties: { alive: {} } },
			},
		],
		...overrides,
	};
}

/**
 * 按 `sfly build` 的格式打包：zip 内含 sfly-package.json 和一个 wheel。
 * 文件时间固定，同样的内容总是得到同样的字节（sha256 稳定，前端视觉回归与 e2e 短码断言依赖这一点）。
 * fflate 写 ZIP 头的 DOS 时间用的是本地时间分量（getFullYear/getMonth/…），所以 mtime 按本地时间分量构造：
 * 任一运行时区下都是 2026-01-01 00:00:00，字节不随 TZ 变化（用 UTC 字符串构造会在非 UTC 时区偏移成另一个时间）。
 */
export function packageArchive(
	metadata: unknown = packageMetadata(),
	files: Record<string, Uint8Array> = {
		"demo_checks-1.2.0-py3-none-any.whl": strToU8("fake wheel"),
	},
): Uint8Array {
	return zipSync(
		{ "sfly-package.json": strToU8(JSON.stringify(metadata)), ...files },
		{ mtime: new Date(2026, 0, 1, 0, 0, 0) },
	);
}

export function publishInit(archive: Uint8Array): RequestInit {
	return {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		// zipSync 返回的 Uint8Array 总是基于 ArrayBuffer；DOM 的 BodyInit 类型要求写明。
		body: archive as Uint8Array<ArrayBuffer>,
	};
}

/** 节点类型的输入 schema（JSON Schema，type=object）。 */
export type InputsSchema = {
	properties: Record<string, Record<string, unknown>>;
	required?: string[];
	/** 函数参数顺序（`sfly build` 生成）；数据库里的 JSONB 会打乱 `properties` 的键顺序。 */
	order?: string[];
	/** 接收没有声明的输入（JSON Schema 的写法）；`sfly build` 不生成它，测试里用来表示「输入不限」。 */
	additionalProperties?: boolean;
};

/** 节点类型声明的指标（#27）。 */
type MetricSpec = {
	name: string;
	unit: string;
	kind: "gauge" | "counter";
	labels?: string[];
};
/** 节点类型声明的图表（#27）。 */
type ChartSpec = {
	title: string;
	type: "line" | "area" | "bar" | "stat";
	metrics: string[];
};

/** {@link publishPackage} 发布的那个归档（节点的写法同它）：要绕开 HTTP 直接写库的测试用。 */
export function nodePackageArchive(name: string, version: string, nodes: NodeSpecs): Uint8Array {
	return packageArchive(
		packageMetadata({
			name,
			version,
			nodes: Object.entries(nodes).map(([node, spec]) => {
				const outputs = "outputs" in spec ? spec.outputs : spec;
				// 没写 inputs：输入不限（输入名的静态检查不拦），不是「不接收任何输入」。
				const inputs = ("inputs" in spec ? spec.inputs : undefined) ?? {
					properties: {},
					additionalProperties: true,
				};
				const declared = "outputs" in spec ? spec : undefined;
				return {
					name: node,
					title: node,
					entry: `${name.replace(/-/g, "_")}.nodes:${node}`,
					inputs: { type: "object", ...inputs },
					outputs: { type: "object", properties: Object.fromEntries(outputs.map((k) => [k, {}])) },
					...(declared?.metrics && { metrics: declared.metrics }),
					...(declared?.charts && { charts: declared.charts }),
					...(declared?.primary_metric && { primary_metric: declared.primary_metric }),
					...(declared?.timeout !== undefined && { timeout: declared.timeout }),
				};
			}),
		}),
		{ [`${name.replace(/-/g, "_")}-${version}-py3-none-any.whl`]: strToU8("wheel") },
	);
}

type NodeSpecs = Record<
	string,
	| readonly string[]
	| {
			outputs: readonly string[];
			inputs?: InputsSchema;
			metrics?: MetricSpec[];
			charts?: ChartSpec[];
			primary_metric?: string;
			timeout?: number;
	  }
>;

/**
 * 发布一个只有元信息的节点包：nodes 是节点类型名 → 声明的输出键（输入不限），
 * 或 `{ outputs, inputs, metrics, charts, primary_metric, timeout }`（inputs 是输入 schema，派发前按它校验已解析的输入；
 * timeout 是节点类型声明的默认超时，秒）。
 * 触发运行前的预检要求编排锁定的包版本已经发布、引用的输出键已经声明。
 */
export async function publishPackage(
	cp: { fetch(path: string, init?: RequestInit): Promise<Response> },
	name: string,
	version: string,
	nodes: NodeSpecs,
	options: { project?: string; headers?: Record<string, string> } = {},
): Promise<void> {
	const archive = nodePackageArchive(name, version, nodes);
	const init = publishInit(archive);
	const res = await cp.fetch(`/projects/${options.project ?? "default"}/packages`, {
		...init,
		headers: { ...(init.headers as Record<string, string>), ...options.headers },
	});
	if (res.status !== 201) throw new Error(`publish ${name}@${version}: ${await res.text()}`);
}
