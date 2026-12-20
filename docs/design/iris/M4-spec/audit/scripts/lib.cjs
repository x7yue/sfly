const fs = require('fs');
function load(f) { return JSON.parse(fs.readFileSync('/tmp/m4/' + f, 'utf8')); }
function build(items) {
  const nodes = items.map(r => ({ id: r[0], name: r[1] || '', type: r[2], x: r[3], y: r[4], w: r[5], h: r[6], text: r[7], depth: r[8], parentId: r[9], children: [], parent: null }));
  const byId = new Map(nodes.map(n => [n.id, n]));
  for (const n of nodes) { const p = byId.get(n.parentId); n.parent = p || null; if (p) p.children.push(n); }
  return nodes;
}
function subtree(n, out = []) { out.push(n); for (const c of n.children) subtree(c, out); return out; }
module.exports = { load, build, subtree };
