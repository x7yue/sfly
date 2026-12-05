import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [, , archivePath, name, maxBytes] = process.argv;
const { readZipEntry } = await import(
	pathToFileURL(new URL("../../src/packages/zip-entry.ts", import.meta.url).pathname).href
);
const archive = readFileSync(archivePath);
const rssBeforeKb = Math.round(process.memoryUsage().rss / 1024);
let outcome;
try {
	const entry = readZipEntry(archive, name, Number(maxBytes));
	outcome = entry === undefined ? "missing" : `read:${entry.length}`;
} catch (error) {
	outcome = `rejected:${error?.kind ?? error?.name}`;
}
process.stdout.write(
	JSON.stringify({ outcome, rssBeforeKb, maxRssKb: process.resourceUsage().maxRSS }),
);
