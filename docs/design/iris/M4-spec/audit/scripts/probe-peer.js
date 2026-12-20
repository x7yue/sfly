const out = {};
const get = async (id) => await figma.getNodeByIdAsync(id);
for (const sid of ['3:1647','7:485','7:889','7:1297']) {
  const s = await get(sid); const r = [];
  const st = [s];
  while (st.length) { const n = st.pop(); if (n.children) for (const c of n.children) st.push(c);
    if (n.type === 'TEXT' && /scene-name|run-id|run-duration/.test(n.name)) {
      let fn = ''; try { fn = JSON.stringify(n.fontName); } catch(e) {}
      r.push([n.id, n.name, (n.characters||'').slice(0,12), n.fontSize, n.lineHeight && n.lineHeight.value, fn]);
    } }
  out[sid] = r;
}
const k = {};
for (const id of ['4:398','4:496','4:500','4:504','14:640','14:643','14:646','7:443']) {
  const n = await get(id); if (!n) { k[id] = null; continue; }
  k[id] = { w: Math.round(n.width), h: Math.round(n.height), r: n.cornerRadius,
    fill: (n.fills||[]).map(f => f.boundVariables && f.boundVariables.color ? f.boundVariables.color.id : (f.type + (f.color ? ':' + [f.color.r,f.color.g,f.color.b,f.color.a].map(x=>Math.round(x*100)/100).join(',') : ''))),
    stroke: (n.strokes||[]).map(f => f.boundVariables && f.boundVariables.color ? f.boundVariables.color.id : (f.type + (f.color ? ':' + [f.color.r,f.color.g,f.color.b,f.color.a].map(x=>Math.round(x*100)/100).join(',') : ''))),
    sw: n.strokeWeight };
}
out.kbd = k;
const spec = await get('14:2');
const kids = spec.children.map(c => [c.id, c.name.slice(0,40), Math.round(c.y), Math.round(c.height)]).filter(x => x[2] >= 4700 && x[2] <= 7100);
out.specKids = kids;
const n49 = await get('14:49'); out.n49 = n49 ? [n49.name, (n49.characters||'').slice(0,60)] : null;
return out;