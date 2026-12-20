const out = [];
for (const sid of ['25:2','26:2']) {
  const s = await figma.getNodeByIdAsync(sid); const st = [s];
  while (st.length) { const n = st.pop(); if (n.children) for (const c of n.children) st.push(c);
    if (n.type === 'TEXT' && /scene-name|proj-name/.test(n.name)) {
      let fn = ''; try { fn = n.fontName.family + ' ' + n.fontName.style; } catch(e) {}
      out.push([sid, n.id, n.name, n.characters.slice(0,8), n.fontSize, n.lineHeight.value, fn]);
    } }
}
return out;