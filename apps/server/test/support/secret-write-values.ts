// 场景版本里 secret 参数的默认值（`scenario-secret-defaults.test.ts`）里「节点把 secret 值写成各种写法」用的参数、值和不能出现的写法。
import { PIN, SECRET, SECRET_JSON } from "./secret-default-refs.js";
import { BEYOND_I64 } from "./secret-forms.js";

/**
 * 「节点把 secret 值写成各种写法」的测试用的：四种 secret 参数（字符串、数字、对象——有短叶子、布尔叶子、嵌套、非 ASCII，
 * 多行的字符串）。叶子的挑选：不会碰巧出现在时间戳、ID、固定文案里。
 */
export const WRITE_PARAMS = [
	{ name: "token", type: "string", secret: true },
	{ name: "pin", type: "number", secret: true },
	{ name: "opts", type: "json", secret: true },
	{ name: "numbers", type: "json", secret: true },
	{ name: "tiny", type: "json", secret: true },
	{ name: "pem", type: "string", secret: true },
];
export const WRITE_VALUES = {
	token: SECRET,
	pin: PIN,
	opts: {
		env: "test-env-leaf",
		user: SECRET_JSON,
		port: 8260413,
		region: "a",
		tls: true,
		zhShort: "好",
		nested: { list: ["test-leaf-deep", "x"], zh: "口令一二三" },
	},
	// 节点（Python）打印数字的写法和控制面写的不一样的两类：小数（0.00001 打印成 1e-05）和超出 64 位的整数。
	numbers: { rateLeaf: 0.00001, idLeaf: BEYOND_I64, tag: "12" },
	// 区间 [1e-6, 1e-5) 的小数：控制面写 0.000001，Python 写 1e-06，Agent 写进 task.json 的是 1e-6
	tiny: { rate: 0.000001, pin: "12", region: "a" },
	pem: "-----BEGIN TEST KEY-----\ntest-pem-line-one\n-----END TEST KEY-----",
};
/** 任何出口的文本里都不能出现的：字符串和数字叶子，PEM 的每一行，非 ASCII 叶子的 `\uXXXX` 写法，整段打印时的短叶子。 */
export const WRITE_LEAKS = [
	SECRET,
	String(PIN),
	SECRET_JSON,
	"test-env-leaf",
	"8260413",
	"test-leaf-deep",
	"口令一二三",
	"\\u53e3\\u4ee4\\u4e00\\u4e8c\\u4e09",
	"BEGIN TEST KEY",
	"test-pem-line-one",
	"END TEST KEY",
	// 整个对象被原样打印时盖在整段里的短叶子：整段没盖住的话，这几处键值对会原样留在输出里（紧凑写法、json.dumps 默认写法、
	// ensure_ascii 的写法）。
	'"region": "a"',
	'"region":"a"',
	'"tls": true',
	'"tls":true',
	'"zhShort": "好"',
	'"zhShort":"好"',
	'"zhShort": "\\u597d"',
	// 数字的两种写法（控制面写的和节点打印的），以及整段里的数字叶子和短叶子 "12"
	"1e-05",
	"9.876543210987654e+19",
	"98765432109876540000",
	'"rateLeaf": 1e-05',
	'"idLeaf": 9.876543210987654e+19',
	'"tag": "12"',
	// 节点原样打印 task.json 里的文本（serde 的写法：同一个对象里小数在 serde 里的写法和控制面相同，整数是科学计数法）
	'"idLeaf":9.876543210987654e+19',
	'"rateLeaf":0.00001',
	'"tag":"12"',
	'"rate":1e-6',
];
