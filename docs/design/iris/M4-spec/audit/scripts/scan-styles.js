const vars = await figma.variables.getLocalVariablesAsync();
const vn = new Map(vars.map(v => [v.id, v.name]));
const inc = (o, k) => { o[k] = (o[k] || 0) + 1; };
const out = { pages: [], texts: { sizeLh: {}, families: {}, weights: {} }, radius: {}, strokeW: {}, fills: {}, strokes: {}, effects: {}, fontByStyle: {} };
for (const p of figma.root.children) {
  if (p.type !== 'PAGE') continue;
  out.pages.push(p.name);
  const stack = [...p.children];
  while (stack.length) {
    const n = stack.pop();
    if (n.children) for (const c of n.children) stack.push(c);
    if (n.type === 'TEXT') {
      const lh = n.lineHeight && n.lineHeight.unit === 'PIXELS' ? Math.round(n.lineHeight.value) : (n.lineHeight ? n.lineHeight.unit : '?');
      inc(out.texts.sizeLh, n.fontSize + '/' + lh);
      for (let i = 0; i < (n.characters || '').length; i++) { try { inc(out.texts.families, n.getRangeFontName(i, i + 1).family + ' ' + n.getRangeFontName(i, i + 1).style); } catch (e) { inc(out.texts.families, 'ERR'); } }
    }
    if (typeof n.cornerRadius === 'number' && n.cornerRadius > 0) {
      const b = (n.boundVariables && (n.boundVariables.topLeftRadius || n.boundVariables.cornerRadius));
      inc(out.radius, (b && b.id ? vn.get(b.id) || b.id : (n.cornerRadius === n.width/2 || n.cornerRadius >= 999 ? 'pill(999)' : 'literal:' + n.cornerRadius)));
    }
    if (typeof n.strokeWeight === 'number' && n.strokeWeight > 0 && n.strokes && n.strokes.length) {
      const bv = n.boundVariables || {};
      const b = bv.strokeWeight || bv.strokeTopWeight;
      inc(out.strokeW, (b && b.id ? vn.get(b.id) || b.id : 'literal:' + n.strokeWeight));
    }
    if (n.fills && Array.isArray(n.fills)) for (const f of n.fills) {
      if (f.type === 'SOLID') { const id = f.boundVariables && f.boundVariables.color && f.boundVariables.color.id; inc(out.fills, id ? vn.get(id) || id : 'UNBOUND'); }
      else inc(out.fills, 'nonSolid:' + f.type);
    }
    if (n.strokes && Array.isArray(n.strokes)) for (const f of n.strokes) {
      if (f.type === 'SOLID') { const id = f.boundVariables && f.boundVariables.color && f.boundVariables.color.id; inc(out.strokes, id ? vn.get(id) || id : 'UNBOUND'); }
      else inc(out.strokes, 'nonSolid:' + f.type);
    }
    if (n.effects && Array.isArray(n.effects)) for (const e of n.effects) {
      const id = e.boundVariables && e.boundVariables.color && e.boundVariables.color.id;
      inc(out.effects, e.type + (e.type === 'BACKGROUND_BLUR' ? ' r=' + e.radius : '') + (id ? ' -> ' + (vn.get(id) || id) : (e.color ? ' color=' + Math.round(e.color.a * 100) / 100 : '')));
    }
  }
}
return out;
