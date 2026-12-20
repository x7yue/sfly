const vars = await figma.variables.getLocalVariablesAsync();
const vn = new Map(vars.map(v => [v.id, v.name]));
const out = [];
const stack = []; for (const p of figma.root.children) for (const k of p.children) stack.push(k);
while (stack.length) {
  const n = stack.pop();
  if (n.children) for (const c of n.children) stack.push(c);
  if (/modal/i.test(n.name || '') && n.type === 'FRAME') {
    const b = n.boundVariables && n.boundVariables.topLeftRadius;
    out.push({ id: n.id, name: n.name.slice(0, 40), w: Math.round(n.width), h: Math.round(n.height), r: n.cornerRadius, rb: b ? vn.get(b.id) || b.id : null, effects: (n.effects || []).map(e => e.type + (e.radius ? ' r=' + e.radius : '')) });
  }
}
return out;
