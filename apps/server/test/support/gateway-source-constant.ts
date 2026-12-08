import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./agent-binary.js";

const gatewaySource = readFileSync(
	join(repoRoot, "apps", "server", "src", "gateway", "agent-gateway.ts"),
	"utf8",
);

export function gatewayConstant(name: string): number {
	const match = new RegExp(`^(?:export )?const ${name}(?:: number)? = ([^;]+);`, "m").exec(
		gatewaySource,
	);
	if (match === null) throw new Error(`constant not found: ${name}`);
	const expression = (match[1] as string).trim();
	if (!/^[\d_ *]+$/.test(expression)) throw new Error(`unsupported constant: ${name}`);
	return Function(`"use strict"; return (${expression.replaceAll("_", "")});`)() as number;
}
