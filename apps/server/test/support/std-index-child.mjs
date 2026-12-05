import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [, , archivePath] = process.argv;
const { createStdIndex } = await import(
	pathToFileURL(new URL("../../src/packages/std-index.ts", import.meta.url).pathname).href
);

function resetPeak() {
	try {
		writeFileSync("/proc/self/clear_refs", "5");
	} catch {}
}

function peakKb() {
	try {
		const match = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"));
		if (match) return Number(match[1]);
	} catch {}
	return process.resourceUsage().maxRSS;
}

const skipped = [];
const index = createStdIndex({
	packages: {
		archivesIn: async () => [
			{ version: "0.1.0", path: archivePath, sha256: "child", size: 0, requiresPython: ">=3.10" },
		],
	},
	onSkipped: (_version, reason) => skipped.push(reason),
});

resetPeak();
const rssBeforeKb = Math.round(process.memoryUsage().rss / 1024);
const wheels = await index.wheels();
const first = wheels[0];
const bytes = first === undefined ? undefined : await index.read(first.filename);
process.stdout.write(
	JSON.stringify({
		listed: wheels.map((wheel) => wheel.filename),
		readBytes: bytes?.length,
		skipped,
		growthKb: Math.max(0, peakKb() - rssBeforeKb),
	}),
);
