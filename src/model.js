export function orderedTags(tags, order = []) {
  return [...new Set(tags)].sort((a,b)=>{
    const ai=order.indexOf(a),bi=order.indexOf(b);
    return (ai<0?Infinity:ai)-(bi<0?Infinity:bi) || a.localeCompare(b);
  });
}
export function buildTree(vms, order=[]) {
  const root={name:'',children:new Map(),vms:[]};
  for(const vm of vms){let branch=root;for(const tag of orderedTags(vm.tags,order)) {if(!branch.children.has(tag))branch.children.set(tag,{name:tag,children:new Map(),vms:[]});branch=branch.children.get(tag);}branch.vms.push(vm);}
  return root;
}

const names = new Intl.Collator('en', {numeric:true,sensitivity:'base'});
const compareNames = (a,b) => names.compare(a,b) || a.localeCompare(b,'en');
export function buildPoolTree(vms) {
  const root={name:'',children:new Map(),vms:[]};
  const sorted=[...vms].sort((a,b)=>compareNames(a.name || '',b.name || '') || Number(a.id)-Number(b.id));
  for (const vm of sorted) {
    const pool=typeof vm.pool==='string' && vm.pool.trim() ? vm.pool : null;
    if (!pool) { root.vms.push(vm); continue; }
    if (!root.children.has(pool)) root.children.set(pool,{name:pool,children:new Map(),vms:[]});
    root.children.get(pool).vms.push(vm);
  }
  root.children=new Map([...root.children].sort(([a],[b])=>compareNames(a,b)));
  return root;
}
