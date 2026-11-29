// 场景版本里 secret 参数默认值引用项目密钥（#503）的测试共用的常量：值都是明显的假值。
import type { OrchestrationDocument } from "@sfly/schema";

export const MASK = "******";
export const SECRET = "test-secret-value";
export const SECRET_JSON = "test-secret-json";
export const PIN = 7345921;

/** 默认值引用的项目密钥：名字和值（`start` 里先设好）。 */
export const DEFAULT_SECRETS: Record<string, unknown> = {
	"token-default": SECRET,
	"pin-default": PIN,
	"opts-default": { key: SECRET_JSON },
};

/** 入口参数：字符串、数字、json 三种 secret 参数的默认值都引用项目密钥，另有一个带默认值的普通参数。 */
export const PARAMS = () => [
	{ name: "token", type: "string", secret: true, secret_ref: "token-default" },
	{ name: "region", type: "string", default: "cn-east" },
	{ name: "pin", type: "number", secret: true, secret_ref: "pin-default" },
	{ name: "opts", type: "json", secret: true, secret_ref: "opts-default" },
];

/** 读出来应该是这样：版本里 secret 参数只有密钥名，没有 default（补上了 schema 的默认值），读取不打码。 */
export const REFS = [
	{ name: "token", type: "string", required: false, secret: true, secret_ref: "token-default" },
	{ name: "region", type: "string", required: false, secret: false, default: "cn-east" },
	{ name: "pin", type: "number", required: false, secret: true, secret_ref: "pin-default" },
	{ name: "opts", type: "json", required: false, secret: true, secret_ref: "opts-default" },
];

export interface VersionBody {
	number: number;
	document: OrchestrationDocument;
}
export interface ErrorBody {
	error: { code: string; message: string; details?: unknown };
}
