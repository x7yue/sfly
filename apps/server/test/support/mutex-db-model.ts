// 关键处理里数据库操作的检查（mutex-db-calls.test.ts）用到的类型、常量和登记表的形状。
import type ts from "typescript";

/** 登记表：键 → 理由。 */
type Registry = Readonly<Record<string, string>>;

export interface Registries {
	/** `文件:函数` → 理由：走到这里不再往下，起点在它里面的也不查。 */
	functions: Registry;
	/**
	 * 解析不到实现的调用：`文件:类型.成员`、`文件:函数(参数)` → 理由；`文件:类型.*` 匹配这个类型的每个成员。
	 * 登记了就不再往下走（找得到实现的也不走）。
	 */
	members: Registry;
}

/** 理由以它开头的登记行：只能在提交之后另起；在关键处理里被 await 就报红。 */
export const LATER = "提交之后另起";

export interface Finding {
	/** `mutex`：关键处理里绕开统一入口的数据库操作；`transaction`：事务的回调里够得着 Mutex.run，或判不出来。 */
	check: "mutex" | "transaction";
	at: string;
	why: string;
	/** 从起点到这里经过的函数。 */
	path: string[];
}

export interface Scan {
	reds: Finding[];
	/** Mutex.run 的起点：`文件:行 函数`，登记过不查的也在里面。 */
	roots: string[];
	/** 事务回调的起点：`文件:行 函数`。 */
	transactionRoots: string[];
	/** 用到的登记行：`functions:键`、`members:键`。 */
	used: Set<string>;
	/** 反向那一遍用到的成员登记行（判不出来、靠理由放行的）。 */
	undecided: Set<string>;
	/** 生产代码里引用这个函数的地方所在的函数（不含声明、导入导出）。 */
	referencedIn(file: string, name: string): string[];
}

/** Db 上直接向数据库要连接的成员。 */
export const DB_MEMBERS = new Set([
	"select",
	"selectDistinct",
	"selectDistinctOn",
	"insert",
	"update",
	"delete",
	"execute",
	"transaction",
	"with",
	"$with",
	"query",
	"$count",
	"refreshMaterializedView",
	"batch",
]);
/** pg.Pool 上直接要连接的成员。 */
export const POOL_MEMBERS = new Set(["query", "connect"]);
/** 收下函数、之后才调用（不等它）的全局函数。 */
export const TIMERS = new Set(["setTimeout", "setInterval", "setImmediate", "queueMicrotask"]);
/** 把函数当数据存起来的集合方法。 */
export const STORES = new Set(["push", "unshift", "add", "set"]);

export const MUTEX_FILE = "src/util/mutex.ts";
export const DB_FILE = "src/db/database.ts";
export const WAITS_FILE = "src/db/engine-waits.ts";
export const ENGINE_TRANSACTION = `${WAITS_FILE}:engineTransaction`;

export type FnNode = ts.SignatureDeclaration & { body?: ts.Node };
export type Handle = "db" | "pool" | "other";
/** 一个形参在这条调用路径上收到的值：是哪种数据库句柄，以及传进来的表达式（形参被当函数调用时用）。 */
export interface Binding {
	handle: Handle;
	/** 没有值：调用方没传、也没有默认值。 */
	value?: { expr: ts.Expression; env: Env };
}
export type Env = ReadonlyMap<ts.ParameterDeclaration, Binding>;
export const EMPTY: Env = new Map();
export type Target =
	| { kind: "fn"; node: FnNode; env: Env }
	| { kind: "class"; node: ts.ClassLikeDeclaration }
	| { kind: "lib" }
	| { kind: "member"; key: string; decl?: ts.Node; param?: ts.ParameterDeclaration };

export interface Walk {
	check: Finding["check"];
	visited: Map<ts.Node, Set<string>>;
	/** 已经按调用方展开过的形参。 */
	wrapped: Set<string>;
}
