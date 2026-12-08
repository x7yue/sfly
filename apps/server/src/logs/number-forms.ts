// 数字被节点（Python）和 Agent（serde_json）写出来的写法：secret 值按这些写法也要认得出来。

const jsonText = (value: unknown): string => JSON.stringify(value) ?? String(value);

/** 64 位整数的范围：Agent 的 serde_json 把控制面写出的整数文本落在这个范围里的当整数，超出的当浮点。 */
const I64_MIN = -(2n ** 63n);
const U64_MAX = 2n ** 64n - 1n;

/** Python `repr(float)` 的写法（`json.dumps` 写浮点用它）：十进制小数点在第 `point` 位数字之后，`point` 不大于 -4 或大于 16 时用科学计数法。 */
function pythonFloat(n: number): string {
	const sign = n < 0 ? "-" : "";
	// toExponential() 不给位数时是能还原这个数的最短的位数，和 Python repr 的位数一样，只是写法不同。
	const [mantissa = "", exponentText = "0"] = Math.abs(n).toExponential().split("e");
	const digits = mantissa.replace(".", "");
	const exponent = Number(exponentText);
	const point = exponent + 1;
	if (point <= -4 || point > 16) {
		const head = digits.length === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
		const abs = Math.abs(exponent);
		return `${sign}${head}e${exponent < 0 ? "-" : "+"}${abs < 10 ? `0${abs}` : abs}`;
	}
	if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
	if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}.0`;
	return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/**
 * 一个数字被节点（Python）打印出来的写法（`json.dumps`、`repr`、`print`）。控制面写给 Agent 的是 JS 的 `JSON.stringify`，
 * Agent 的 serde_json 解析再写成 task.json，Python 的 SDK 用 `json.loads` 读进来，所以：
 * 控制面写出的整数文本落在 64 位整数范围里的，是整数，Python 打印的和控制面写的一样；超出范围的（小于 1e21 时控制面写成
 * 一长串数字）serde_json 按浮点解析，Python 写成科学计数法（`9.876543210987654e+19`）；带小数的，Python 用 `repr(float)`，
 * 绝对值在 1e-9 到 1e-4 之间时和 JS 不同（`0.00001` 写成 `1e-05`）。三端的用例表是 `testdata/number-form-cases.json`。
 */
export function pythonNumber(n: number): string {
	const text = jsonText(n);
	if (!Number.isFinite(n)) return text;
	if (/^-?\d+$/.test(text)) {
		const whole = BigInt(text);
		if (whole >= I64_MIN && whole <= U64_MAX) return text;
	}
	return pythonFloat(n);
}

/**
 * Agent（`serde_json`）把一个数字写进 task.json 的写法：节点读 `SFLY_TASK` 指向的文件再原样打印它的文本时，看到的是这种写法。
 * Agent 把控制面写的数字文本解析成 `serde_json::Value` 再写出：
 * 64 位整数范围里的整数是整数，写法和控制面一样；超出范围的按浮点解析，写法和 Python 一样（{@link pythonNumber}）；
 * 带小数的，serde 的科学计数法**不补零**，只在绝对值小于 1e-5 时才用（和 JS 一样 1e-7 写成 `1e-7`，但 JS 到 1e-7 才换科学计数法）：
 * 绝对值在 [1e-6, 1e-5) 的数，控制面写 `0.000001`，serde 写 `1e-6`（Python 写 `1e-06`），是第三种写法；其余和控制面一样。
 *
 * **这条规则绑在 serde_json 的版本上**（用例表 `testdata/number-form-cases.json` 的 `serde` 列是真实 serde_json 的输出）：
 * serde_json 升级后写法变了，Agent 一端的断言（`agent/tests/number_forms.rs`）先红，红了就要改这里并更新表里的 `serde` 列。
 */
export function serdeNumber(n: number): string {
	const text = jsonText(n);
	if (!Number.isFinite(n)) return text;
	if (/^-?\d+$/.test(text)) {
		const whole = BigInt(text);
		if (whole >= I64_MIN && whole <= U64_MAX) return text;
		return pythonNumber(n);
	}
	const abs = Math.abs(n);
	if (abs >= 1e-6 && abs < 1e-5) return n.toExponential();
	return text;
}
