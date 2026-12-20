import fs from 'node:fs';
const THEMES = "/Users/x7yue/Library/Application Support/Cindy/owners/fb7870d9494f6e90ee2d/bots/bot_1797305383369_etrhbp/workspace/design/sfly-redesign/M3-palettes/themes";
const tj = JSON.parse(fs.readFileSync(THEMES + "/iris-themes.json", "utf8"));
const MODE2PAL = { "极简白 · 默认": "zinc", "鸢尾紫": "iris", "极光青": "aurora", "余烬琥珀": "ember", "石墨青柠": "lime" };
const hex2rgb = h => { h = h.replace('#',''); return [0,2,4].map(i => parseInt(h.slice(i,i+2),16)/255); };
const hex = v => '#' + [v.r, v.g, v.b].map(c => Math.round(Math.min(1,Math.max(0,c))*255).toString(16).padStart(2,'0')).join('').toUpperCase();
const files = { refine: "/tmp/m4/vars-refine.raw.json", core: "/tmp/m4/vars-core.raw.json", pages: "/tmp/m4/vars-pages.raw.json" };
const report = { files: {}, summary: {} };
let tot = { color: 0, colorBad: 0, floatCmp: 0, floatBad: 0, effCmp: 0, effBad: 0, maxErr: 0 };
for (const [label, path] of Object.entries(files)) {
  let raw = fs.readFileSync(path, 'utf8');
  let d; try { d = JSON.parse(raw); } catch (e) { console.error(label, 'raw not JSON', raw.slice(0,200)); process.exit(1); }
  if (Array.isArray(d)) d = d[0]?.result ?? d[0] ?? d;
  // bridge returns {result: ...} maybe; find object with vars
  if (!d.vars) { const s = raw.indexOf('{"collections"'); if (s >= 0) d = JSON.parse(raw.slice(s)); }
  const c = d.collections[0];
  const r = { collection: c.name, id: c.id, defaultModeId: c.defaultModeId, modes: c.modes.map(m => m.modeId + '=' + m.name), varCount: d.vars.length, collections: d.collections.length, types: {}, names: [], effectScopes: {}, perMode: {}, perPalette: {} };
  for (const v of d.vars) r.types[v.type] = (r.types[v.type] || 0) + 1;
  r.names = d.vars.map(v => v.name);
  const modeIdToPal = {};
  for (const m of c.modes) { const p = MODE2PAL[m.name]; if (!p) { r.badMode = m.name; } else modeIdToPal[m.modeId] = p; }
  r.defaultIsZinc = c.modes.find(m => m.modeId === c.defaultModeId)?.name === '极简白 · 默认';
  const byName = new Map(d.vars.map(v => [v.name, v]));
  // name/order check
  const expectedColor = Object.keys(tj.palettes.zinc.tokens.color);
  const expectedFloat = Object.keys(tj.palettes.zinc.tokens.float);
  const expectedEff = Object.keys(tj.palettes.zinc.effect);
  r.colorNames44 = expectedColor.every(n => byName.has(n)); r.floatNames = expectedFloat.every(n => byName.has(n)); r.effNames = expectedEff.every(n => byName.has(n));
  r.effectNames = d.vars.slice(61).map(v => v.name);
  r.scopesDiffer = [];
  for (const v of d.vars) if (v.scopes.join(',') !== (tj.palettes.zinc.tokens.color[v.name]?.scopes || tj.palettes.zinc.tokens.float[v.name]?.scopes || (v.name.match(/glow|danger-glow/)? ['EFFECT_COLOR'] : ['?'])).join(',')) r.scopesDiffer.push(v.name + ':' + v.scopes.join('|'));
  for (const [modeId, pal] of Object.entries(modeIdToPal)) {
    const P = tj.palettes[pal];
    const pm = { color: 0, colorBad: [], float: 0, floatBad: [], eff: 0, effBad: [], maxErr: 0 };
    for (const n of expectedColor) {
      const e = P.tokens.color[n]; const v = byName.get(n); if (!v) { pm.colorBad.push(n + ' missing'); continue; }
      const val = v.valuesByMode[modeId]; const exp = hex2rgb(e.hex); if (!val || typeof val.r !== 'number') { pm.colorBad.push(n + ' alias?'); continue; }
      const err = Math.max(Math.abs(val.r - exp[0]), Math.abs(val.g - exp[1]), Math.abs(val.b - exp[2]), Math.abs((val.a ?? 1) - e.alpha));
      pm.maxErr = Math.max(pm.maxErr, err); pm.color++;
      if (err > 1e-4) pm.colorBad.push(`${n} got ${hex(val)}@${val.a} exp ${e.hex}@${e.alpha}`);
    }
    for (const n of expectedFloat) {
      const e = P.tokens.float[n]; const v = byName.get(n); const val = v?.valuesByMode[modeId];
      pm.float++; if (typeof val !== 'number' || Math.abs(val - e.value) > 1e-6) pm.floatBad.push(`${n} got ${val} exp ${e.value}`);
    }
    for (const n of expectedEff) {
      const e = P.effect[n]; const v = byName.get(n); const val = v?.valuesByMode[modeId]; const exp = hex2rgb(e.hex);
      if (!val || typeof val.r !== 'number') { pm.effBad.push(n + ' missing'); continue; }
      const err = Math.max(Math.abs(val.r - exp[0]), Math.abs(val.g - exp[1]), Math.abs(val.b - exp[2]), Math.abs((val.a ?? 1) - e.alpha));
      pm.eff++; if (err > 1e-4) pm.effBad.push(`${n} got ${hex(val)}@${val.a} exp ${e.hex}@${e.alpha}`); if (err > pm.maxErr) pm.maxErr = err;
    }
    r.perMode[modeId] = { pal, color: pm.color, colorBad: pm.colorBad.length, float: pm.float, floatBad: pm.floatBad.length, eff: pm.eff, effBad: pm.effBad.length, maxErr: pm.maxErr, bad: [...pm.colorBad, ...pm.floatBad, ...pm.effBad].slice(0, 10) };
    tot.color += pm.color; tot.colorBad += pm.colorBad.length; tot.floatCmp += pm.float; tot.floatBad += pm.floatBad.length; tot.effCmp += pm.eff; tot.effBad += pm.effBad.length; tot.maxErr = Math.max(tot.maxErr, pm.maxErr);
  }
  for (const v of d.vars) if (v.name.match(/glow/) && v.scopes) r.effectScopes[v.name] = v.scopes.join('|');
  report.files[label] = r;
}
report.summary = tot;
fs.writeFileSync('/tmp/m4/compare-vars.json', JSON.stringify(report, null, 1));
for (const [k, r] of Object.entries(report.files)) {
  console.log(`== ${k}: coll=${r.collection} id=${r.id} vars=${r.varCount} types=${JSON.stringify(r.types)} modes=${r.modes.join(' , ')}`);
  console.log('   defaultIsZinc', r.defaultIsZinc, 'namesOK', r.colorNames44, r.floatNames, r.effNames, 'effects', r.effectNames.join(','));
  console.log('   scopesDiffer', JSON.stringify(r.scopesDiffer), 'effectScopes', JSON.stringify(r.effectScopes));
  for (const [mid, pm] of Object.entries(r.perMode)) console.log(`   ${mid} ${pm.pal}: color ${pm.color - pm.colorBad}/${pm.color} float ${pm.float - pm.floatBad}/${pm.float} eff ${pm.eff - pm.effBad}/${pm.eff} maxErr ${pm.maxErr.toExponential(2)} bad ${JSON.stringify(pm.bad)}`);
}
console.log('TOTAL', JSON.stringify(tot));
