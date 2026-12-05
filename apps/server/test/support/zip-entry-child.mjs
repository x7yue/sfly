import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [, , archivePath, name, maxBytes] = process.argv;
const { readZipEntry } = await import(
	pathToFileURL(new URL("../../src/packages/zip-entry.ts", import.meta.url).pathname).href
);
const archive = new Uint8Array(readFileSync(archivePath));
let outcome;
try {
	const entry = readZipEntry(archive, name, Number(maxBytes));
	outcome = entry === undefined ? "missing" : `read:${entry.length}`;
} catch (error) {
	outcome = `rejected:${error?.kind ?? error?.name}`;
}
process.stdout.write(JSON.stringify({ outcome, maxRssKb: process.resourceUsage().maxRSS }));
