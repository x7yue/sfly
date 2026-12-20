const SCALE = new Set(['28/34','24/32','20/28','16/24','14/22','13/18','12/16','13/21']);
const out = {};
for (const p of figma.root.children) {
  if (p.type !== 'PAGE') continue;
  for (const root of p.children) {
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (n.children) for (const c of n.children) stack.push(c);
      if (n.type !== 'TEXT') continue;
      let lh = '?'; try { lh = n.lineHeight.unit === 'PIXELS' ? Math.round(n.lineHeight.value) : n.lineHeight.unit; } catch (e) {}
      const k = n.fontSize + '/' + lh;
      if (SCALE.has(k)) continue;
      (out[k] = out[k] || []).push(n.id + ' | ' + root.name.slice(0, 22) + ' | ' + n.name.slice(0, 26) + ' | ' + (n.characters || '').replace(/\s+/g, ' ').slice(0, 44));
    }
  }
}
for (const k of Object.keys(out)) out[k] = { count: out[k].length, samples: out[k].slice(0, 14), ids: out[k].map(s => s.split(' | ')[0]) };
return out;
