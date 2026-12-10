// 入站和出站消息的解析/编码观察器：记录库和我们自己的代码实际交给解析器的字节长度，按调用来源分桶。
// 观察点是 protobuf 读写器本身（每次解析恰好新建一个读取器、每次编码恰好收尾一次），不是连接库的选项读取。
import { BinaryReader, BinaryWriter } from "@bufbuild/protobuf/wire";

/** test：测试代码自己（例如测试里的客户端）解析或编码的。 */
type ParseBucket = "library" | "inline" | "outbound" | "test" | "other";

interface ParseRecord {
	bucket: ParseBucket;
	/** 解析时是交给解析器的字节数；编码时是编码结果的字节数。 */
	byteLength: number;
}

export interface ParseObserver {
	readonly records: ParseRecord[];
	lengths(bucket: ParseBucket): number[];
	count(bucket: ParseBucket): number;
	/** 清空已有记录。 */
	reset(): void;
	stop(): void;
}

function stackOf(): string {
	const limit = Error.stackTraceLimit;
	Error.stackTraceLimit = 40;
	const stack = new Error().stack ?? "";
	Error.stackTraceLimit = limit;
	return stack;
}

const fromTest = (stack: string) => /\.test\.[cm]?[jt]s:/.test(stack);
/** 连接库在收发消息的管线里调用（管线的生成器是匿名函数，按所在文件认）。 */
const fromLibraryPipeline = (stack: string) =>
	/@connectrpc[/+]connect.*\/protocol\/async-iterable\.js:/.test(stack);

function readBucket(stack: string): ParseBucket {
	if (stack.includes("decodeFrame")) return "inline";
	if (fromLibraryPipeline(stack)) return "library";
	return fromTest(stack) ? "test" : "other";
}

/** 开始观察；用完必须 `stop()`（同一个进程里只能有一个观察器在装着）。 */
export function startParseObserver(): ParseObserver {
	const records: ParseRecord[] = [];
	const proto = BinaryReader.prototype as unknown as { len?: number };
	if (Object.getOwnPropertyDescriptor(proto, "len") !== undefined) {
		throw new Error("解析观察器已经装上");
	}
	Object.defineProperty(proto, "len", {
		configurable: true,
		set(this: object, value: number) {
			// 在实例上落成普通属性，之后的读写不再经过这里。
			Object.defineProperty(this, "len", {
				value,
				writable: true,
				configurable: true,
				enumerable: true,
			});
			records.push({ bucket: readBucket(stackOf()), byteLength: value });
		},
	});
	const writer = BinaryWriter.prototype;
	const finish = writer.finish;
	writer.finish = function observed(this: BinaryWriter) {
		const bytes = finish.call(this);
		const stack = stackOf();
		records.push({
			// 编码都算出站（连接库管线里的，和我们自己为发送、量大小做的编码）。
			bucket: fromTest(stack) ? "test" : "outbound",
			byteLength: bytes.length,
		});
		return bytes;
	};
	return {
		records,
		lengths: (bucket) => records.filter((r) => r.bucket === bucket).map((r) => r.byteLength),
		count: (bucket) => records.filter((r) => r.bucket === bucket).length,
		reset: () => {
			records.length = 0;
		},
		stop: () => {
			Reflect.deleteProperty(proto, "len");
			writer.finish = finish;
		},
	};
}
