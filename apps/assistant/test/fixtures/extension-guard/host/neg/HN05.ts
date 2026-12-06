import { readFile as read } from "node:fs";
import * as path from "node:path";
import os from "node:os";
import type * as agent from "@earendil-works/pi-coding-agent";
export { read as load };
export * from "./HN05.lib.js";
export type Register = agent.ExtensionAPI["registerTool"];
export const where = path.join(os.tmpdir(), "x");
