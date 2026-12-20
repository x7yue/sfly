const {load,build,subtree}=require('/tmp/m4/lib.cjs');
const fs=require('fs');
const T={refine:load("tree-refine.json"),core:load("tree-core.json"),pages:load("tree-pages.json")};
const screens=load("screens.json");
const out={};
function screenNodes(label){
  // returns list of {key, nodes(all in screen subtree), rootOffset}
  if(label==='refine'){
    return ["25:2","26:2"].map(r=>({key:"refine:"+r, nodes:build(T.refine[r].items)}));
  }
  const res=[];
  for(const [k,v] of Object.entries(screens)){
    if(!k.startsWith(label+":")) continue;
    if(!/ · screen$/.test(v.name)) continue;
    const items=T[label][v.root].items;
    const all=build(items);
    const sn=all.find(n=>n.name===v.name && n.w===1440);
    
    res.push({key:k+" ("+v.name+")", nodes:subtree(sn)});
  }
  return res;
}
for(const label of ['refine','core','pages']){
  out[label]={};
  for(const {key,nodes} of screenNodes(label)){
    const sb=nodes.find(n=>/^sidebar/.test(n.name));
    const tb=nodes.find(n=>/^topbar/.test(n.name));
    const texts=n=>subtree(n).filter(x=>x.type==='TEXT').sort((a,b)=>a.y-b.y||a.x-b.x).map(x=>({id:x.id,name:x.name,text:x.text,x:x.x,y:x.y,w:x.w,h:x.h}));
    const navs=nodes.filter(n=>/^nav\//.test(n.name)).map(n=>({name:n.name.slice(4),text:subtree(n).filter(x=>x.type==='TEXT').map(x=>x.text).join(''),active:(()=>{ // active if descendant rect bound to selection? unknown; use name suffix
      return null;})()}));
    out[label][key]={sidebar: sb?{x:sb.x,y:sb.y,w:sb.w,h:sb.h,name:sb.name}:null, topbar: tb?{x:tb.x,y:tb.y,w:tb.w,h:tb.h,name:tb.name}:null, navNames: navs.map(n=>n.name), sidebarTexts: sb?texts(sb):[], topbarTexts: tb?texts(tb):[], topLevel: nodes.filter(n=>!n.parent).map(n=>n.name.slice(0,40)+" @"+n.x+","+n.y+" "+n.w+"x"+n.h)};
  }
}
fs.writeFileSync('/tmp/m4/shell.json', JSON.stringify(out,null,1));
for(const label of ['refine','core','pages']) for(const [k,v] of Object.entries(out[label])) console.log(label,k,'| sb',v.sidebar?`${v.sidebar.x},${v.sidebar.y} ${v.sidebar.w}x${v.sidebar.h}`:'NONE','| tb',v.topbar?`${v.topbar.x},${v.topbar.y} ${v.topbar.w}x${v.topbar.h}`:'NONE','| nav',v.navNames.join('>'), '| sbTexts', v.sidebarTexts.filter(t=>t.name==='nav-label'||t.name==='side-label').map(t=>t.text).join(','));
