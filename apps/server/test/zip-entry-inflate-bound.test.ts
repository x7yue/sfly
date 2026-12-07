import { zipSync } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readZipEntry } from "../src/packages/zip-entry.js";

const calls = vi.hoisted(() => [] as Array<number | undefined>);

vi.mock("node:zlib", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:zlib")>();
	return {
		...actual,
		inflateRawSync: (data: Parameters<typeof actual.inflateRawSync>[0], options?: object) => {
			calls.push((options as { maxOutputLength?: number } | undefined)?.maxOutputLength);
			return actual.inflateRawSync(data, options);
		},
	};
});

const NAME = "entry.json";

const archiveOf = (bytes: number): Uint8Array =>
	zipSync(
		{ [NAME]: new Uint8Array(bytes).fill(0x20) },
		{ mtime: new Date("2026-01-01T00:00:00Z") },
	);

describe("读取节点包条目时的限制", () => {
	beforeEach(() => {
		calls.length = 0;
	});

	it.each([
		{ label: "较小的条目", size: 1024, maxBytes: 8 * 1024 * 1024, bound: 1025 },
		{ label: "接近限制的条目", size: 4095, maxBytes: 4096, bound: 4096 },
		{ label: "等于限制的条目", size: 4096, maxBytes: 4096, bound: 4096 },
	])("$label", ({ size, maxBytes, bound }) => {
		expect(bound).toBe(Math.min(maxBytes, size + 1));
		const read = readZipEntry(archiveOf(size), NAME, maxBytes);
		expect(read?.length).toBe(size);
		expect(calls).toEqual([bound]);
	});
});
