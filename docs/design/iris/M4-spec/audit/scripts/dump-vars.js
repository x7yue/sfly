const colls = await figma.variables.getLocalVariableCollectionsAsync();
const vars = await figma.variables.getLocalVariablesAsync();
const out = { collections: [], vars: [] };
for (const c of colls) out.collections.push({ id: c.id, name: c.name, modes: c.modes.map(m => ({ modeId: m.modeId, name: m.name })), defaultModeId: c.defaultModeId, variableIds: c.variableIds.length });
for (const v of vars) out.vars.push({ id: v.id, name: v.name, type: v.resolvedType, coll: v.variableCollectionId, scopes: v.scopes, desc: v.description || '', valuesByMode: v.valuesByMode });
return out;
