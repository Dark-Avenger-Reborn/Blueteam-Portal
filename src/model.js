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
