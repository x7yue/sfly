import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [, , archivePath, name, maxBytes] = process.argv;
const { readZipEntry } = await import(
	pathToFileURL(new URL("../../src/packages/zip-entry.ts", import.meta.url).pathname).href
);
const archive = readFileSync(archivePath);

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

resetPeak();
const rssBeforeKb = Math.round(process.memoryUsage().rss / 1024);
let outcome;
try {
	const entry = readZipEntry(archive, name, Number(maxBytes));
	outcome = entry === undefined ? "missing" : `read:${entry.length}`;
} catch (error) {
	outcome = `rejected:${error?.kind ?? error?.name}`;
}
process.stdout.write(JSON.stringify({ outcome, growthKb: Math.max(0, peakKb() - rssBeforeKb) }));
