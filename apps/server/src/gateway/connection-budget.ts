// 握手之前的连接内存记账。
export const CONNECTION_DECODE_FACTOR = 48;
export const CONNECTION_SMALL_MESSAGE_BYTES = 64 * 1024;

const CONNECTION_SHARED_BYTES = 400 * 1024 * 1024;
const CONNECTION_FLOOR_BYTES = 128 * 1024 * 1024;
const CONNECTION_PER_SOURCE_BYTES = 32 * 1024 * 1024;

export const GATEWAY_BINARY_OPTIONS = { readUnknownFields: false } as const;

export interface ConnectionBudgetOptions {
	sharedBytes: number;
	floorBytes: number;
	smallMessageBytes: number;
	perSourceBytes: number;
}

export const DEFAULT_CONNECTION_BUDGET: ConnectionBudgetOptions = {
	sharedBytes: CONNECTION_SHARED_BYTES,
	floorBytes: CONNECTION_FLOOR_BYTES,
	smallMessageBytes: CONNECTION_SMALL_MESSAGE_BYTES,
	perSourceBytes: CONNECTION_PER_SOURCE_BYTES,
};

export const connectionCost = (declared: number): number => declared * CONNECTION_DECODE_FACTOR;

export interface ConnectionClaim {
	begin(declared: number): boolean;
	read(bytes: number): boolean;
	reserveDecode(size: number): boolean;
	release(): void;
	readonly held: number;
}

const assertCount = (value: number): void => {
	if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("invalid byte count");
};

export class ConnectionBudget {
	readonly #options: ConnectionBudgetOptions;
	readonly #bySource = new Map<string, number>();
	#floorUsed = 0;
	#sharedUsed = 0;

	constructor(options: ConnectionBudgetOptions = DEFAULT_CONNECTION_BUDGET) {
		this.#options = { ...options };
	}

	get limit(): number {
		return this.#options.floorBytes + this.#options.sharedBytes;
	}

	get floorLimit(): number {
		return this.#options.floorBytes;
	}

	get sharedLimit(): number {
		return this.#options.sharedBytes;
	}

	get perSourceLimit(): number {
		return this.#options.perSourceBytes;
	}

	get smallMessageBytes(): number {
		return this.#options.smallMessageBytes;
	}

	get helloMaxBytes(): number {
		return Math.floor(this.#options.perSourceBytes / CONNECTION_DECODE_FACTOR);
	}

	get used(): number {
		return this.#floorUsed + this.#sharedUsed;
	}

	get floorUsed(): number {
		return this.#floorUsed;
	}

	get sharedUsed(): number {
		return this.#sharedUsed;
	}

	get sourceCount(): number {
		return this.#bySource.size;
	}

	usedBy(source: string): number {
		return this.#bySource.get(source) ?? 0;
	}

	stream(source: string): ConnectionClaim {
		const options = this.#options;
		let small = false;
		let floor = 0;
		let shared = 0;
		let released = false;
		let decoded = false;

		const book = (bytes: number, floorAllowed: boolean): boolean => {
			if (bytes === 0) return true;
			if ((this.#bySource.get(source) ?? 0) + bytes > options.perSourceBytes) return false;
			if (floorAllowed && this.#floorUsed + bytes <= options.floorBytes) {
				this.#floorUsed += bytes;
				floor += bytes;
			} else if (this.#sharedUsed + bytes <= options.sharedBytes) {
				this.#sharedUsed += bytes;
				shared += bytes;
			} else {
				return false;
			}
			this.#bySource.set(source, (this.#bySource.get(source) ?? 0) + bytes);
			return true;
		};

		return {
			begin: (declared) => {
				assertCount(declared);
				if (released) return false;
				small = declared <= options.smallMessageBytes;
				return connectionCost(declared) <= options.perSourceBytes;
			},
			read: (bytes) => {
				assertCount(bytes);
				if (released) return false;
				return book(bytes, small);
			},
			reserveDecode: (size) => {
				assertCount(size);
				if (released) return false;
				if (decoded) return true;
				const extra = size * (CONNECTION_DECODE_FACTOR - 1);
				if (!book(extra, size <= options.smallMessageBytes)) return false;
				decoded = true;
				return true;
			},
			release: () => {
				if (released) return;
				released = true;
				this.#floorUsed -= floor;
				this.#sharedUsed -= shared;
				const rest = (this.#bySource.get(source) ?? 0) - floor - shared;
				if (rest > 0) this.#bySource.set(source, rest);
				else this.#bySource.delete(source);
				floor = 0;
				shared = 0;
			},
			get held() {
				return floor + shared;
			},
		};
	}
}
