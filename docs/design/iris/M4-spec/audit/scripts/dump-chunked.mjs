// usage: node dump-chunked.mjs <label> <fileKey> <sessionId> <rootsJson> <outJson>
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const [,, label, FILE, session, rootsJson, outFile] = process.argv;
const roots = JSON.parse(fs.readFileSync(rootsJson, 'utf8'));
const BRIDGE = '/Users/x7yue/Projects/figma-mcp-bridge/figma-mcp.mjs';
const SLICE = 350;
const out = {};
function runCode(code) {
  const tmp = `/tmp/m4/.args-${label}.json`;
  fs.writeFileSync(tmp, JSON.stringify({ fileKey: FILE, sessionId: session, code, description: 'M4 read-only tree dump', skillNames: ['resource:figma-use'] }));
  const raw = execFileSync('node', [BRIDGE, '--timeout-ms', '300000', 'call', 'use_figma', '@' + tmp], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  let d = JSON.parse(raw);
  if (d && d.error) throw new Error(JSON.stringify(d).slice(0, 500));
  if (Array.isArray(d)) d = d[0];
  return d;
}
for (const id of roots) {
  const all = [];
  for (let start = 0; ; start += SLICE) {
    const code = `
const ROOT = ${JSON.stringify(id)};
const START = ${start}, END = ${start + SLICE};
const r = await figma.getNodeByIdAsync(ROOT);
if (!r) return { total: 0, items: [], notFound: true };
const arr = [];
function walk(n, ox, oy, depth, parentId) {
  const x = ox + (n.x || 0), y = oy + (n.y || 0);
  let rec = [n.id, n.name, n.type, Math.round(x), Math.round(y), Math.round(n.width || 0), Math.round(n.height || 0)];
  if (n.type === 'TEXT') { let t = n.characters || ''; if (t.length > 160) t = t.slice(0, 160) + '…'; rec.push(t); }
  else rec.push(null);
  rec.push(depth, parentId);
  arr.push(rec);
  if (n.children) for (const c of n.children) walk(c, x, y, depth + 1, n.id);
}
if (r.type === 'PAGE') { for (const c of r.children) walk(c, 0, 0, 1, r.id); }
else walk(r, -r.x, -r.y, 0, null);
return { total: arr.length, items: arr.slice(START, END) };`;
    const res = runCode(code);
    all.push(...res.items);
    if (res.total <= start + SLICE) { out[id] = { total: res.total, items: all }; break; }
  }
  console.error(label, id, 'nodes', out[id].total);
}
fs.writeFileSync(outFile, JSON.stringify(out));
console.error('written', outFile, fs.statSync(outFile).size);
