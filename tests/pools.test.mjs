import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {buildTree,buildPoolTree} from '../src/model.js';
import {Proxmox} from '../server/proxmox.mjs';
import {Store} from '../server/store.mjs';
import {createPortal} from '../server/index.mjs';

test('pool grouping ignores tags and treats full pool names as flat siblings',()=>{
  const vms=[
    {id:101,name:'web',pool:'Team 2/services',tags:['Production','Linux']},
    {id:102,name:'database',pool:'Team 2',tags:['Different','Hierarchy']},
    {id:103,name:'proxy',pool:'Team 2/services',tags:['Other']}
  ];
  const tree=buildPoolTree(vms);
  assert.deepEqual([...tree.children.keys()],['Team 2','Team 2/services']);
  assert.deepEqual(tree.children.get('Team 2/services').vms.map(v=>v.id),[103,101]);
  for(const child of tree.children.values())assert.equal(child.children.size,0);
  assert.equal(tree.vms.length,0);
});

test('pools and VM names sort naturally, duplicates use ID, source inventory is unchanged',()=>{
  const vms=[
    {id:20,name:'web-10',pool:'Team 10'},
    {id:12,name:'web-2',pool:'Team 2'},
    {id:10,name:'web-2',pool:'Team 2'},
    {id:11,name:'web-10',pool:'Team 2'}
  ];
  const before=structuredClone(vms),tree=buildPoolTree(vms);
  assert.deepEqual([...tree.children.keys()],['Team 2','Team 10']);
  assert.deepEqual(tree.children.get('Team 2').vms.map(v=>v.id),[10,12,11]);
  assert.deepEqual(vms,before);
  assert.deepEqual(buildPoolTree([...vms].reverse()),tree);
});

test('VMs without a pool stay visible at the root, including older cached records',()=>{
  const vms=[{id:10,name:'vm-10',pool:null},{id:2,name:'vm-2'},{id:1,name:'vm-1',pool:''},{id:3,name:'vm-3',pool:'  '}];
  const tree=buildPoolTree(vms);
  assert.deepEqual(tree.vms.map(v=>v.id),[1,2,3,10]);
  assert.equal(tree.children.size,0);
  assert.equal(buildPoolTree([]).children.size,0);
});

test('tag mode retains its configured hierarchy independent of the pool',()=>{
  const vm={id:101,name:'web',pool:'Unrelated',tags:['Linux','Production']};
  const tree=buildTree([vm],['Production','Linux']);
  assert.deepEqual([...tree.children.keys()],['Production']);
  assert.deepEqual(tree.children.get('Production').children.get('Linux').vms,[vm]);
});

test('Proxmox passes pool membership through the existing session-scoped inventory request',async()=>{
  const proxmox=new Proxmox({url:'https://pve.example.org:8006'}),session={ticket:'test-ticket'};
  let calls=0;
  proxmox.request=async(path,options)=>{
    calls++;assert.equal(path,'cluster/resources?type=vm');assert.equal(options.session,session);
    return [{type:'qemu',vmid:101,node:'pve',name:'web',pool:'Team 1',tags:'Linux;Production'},
      {type:'qemu',vmid:102,node:'pve'}, {type:'qemu',vmid:103,node:'pve',template:1}, {type:'lxc',vmid:104,node:'pve'}];
  };
  try {
    const list=await proxmox.list(session);
    assert.equal(calls,1);assert.deepEqual(list.map(v=>[v.id,v.pool]),[[101,'Team 1'],[102,null]]);
    assert.deepEqual(list[0].tags,['Linux','Production']);
  }finally{proxmox.agent.destroy();}
});

test('organizer grouping persists across restarts without revoking competition access',()=>{
  const dir=mkdtempSync(join(tmpdir(),'lockdown-pools-')),file=join(dir,'state.sqlite');
  let store;
  try{
    store=new Store(file,'x'.repeat(32));assert.equal(store.state().folderGroupBy,'tags');
    const before=store.setState(true,'organizer');
    const token=store.createSession({role:'team',username:'blue@keycloak',authMethod:'oidc'});
    const after=store.setFolderGroupBy('pools','organizer');
    assert.equal(after.running,true);assert.equal(after.revision,before.revision);assert.equal(after.changed,before.changed);
    assert.equal(after.folderRevision,1);assert.ok(store.getSession(token));
    assert.equal(store.setFolderGroupBy('pools','organizer').folderRevision,1);
    assert.throws(()=>store.setFolderGroupBy('invalid','organizer'));
    store.db.close();store=new Store(file,'x'.repeat(32));
    assert.equal(store.state().folderGroupBy,'pools');assert.equal(store.state().folderRevision,1);
    assert.equal(store.auditLog().filter(e=>e.event==='VM folder grouping changed').length,1);
  }finally{store?.db.close();rmSync(dir,{recursive:true,force:true});}
});

test('existing competition database migrates while preserving state',()=>{
  const dir=mkdtempSync(join(tmpdir(),'lockdown-migrate-')),file=join(dir,'state.sqlite');let store;
  try{
    const db=new DatabaseSync(file);
    db.exec('CREATE TABLE competition (id INTEGER PRIMARY KEY,running INTEGER NOT NULL,changed INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0); INSERT INTO competition VALUES (1,1,1234,7);');db.close();
    store=new Store(file,'x'.repeat(32));
    assert.deepEqual(store.state(),{running:true,changed:1234,revision:7,folderGroupBy:'tags',folderRevision:0});
  }finally{store?.db.close();rmSync(dir,{recursive:true,force:true});}
});

test('only organizers can change grouping; teams receive the shared setting through events',async()=>{
  const store=new Store(':memory:','x'.repeat(32));
  const organizer=store.createSession({role:'admin',username:'organizer'});
  const team=store.createSession({role:'team',username:'blue@keycloak',authMethod:'oidc'});
  store.setState(true,'organizer');
  const portal=createPortal({oidcRealm:'keycloak',origin:'http://portal.example.org'}, {store,proxmox:{list:async()=>[]}});
  await new Promise(resolve=>portal.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${portal.server.address().port}`;
  const post=(token,body)=>fetch(base+'/api/admin/grouping',{method:'POST',headers:{'Content-Type':'application/json',Origin:'http://portal.example.org','X-Portal-Request':'1',Cookie:`lockdown_session=${token}`},body:JSON.stringify(body)});
  let reader;
  try{
    assert.equal((await post('',{folderGroupBy:'pools'})).status,401);
    assert.equal((await post(team,{folderGroupBy:'pools'})).status,403);
    assert.equal((await post(organizer,{folderGroupBy:'invalid'})).status,400);
    assert.equal(store.state().folderGroupBy,'tags');
    const events=await fetch(base+'/api/events',{headers:{Cookie:`lockdown_session=${team}`}});
    reader=events.body.getReader();await reader.read();
    const revision=store.state().revision;
    const response=await post(organizer,{folderGroupBy:'pools'});
    assert.equal(response.status,200);assert.equal((await response.json()).folderGroupBy,'pools');
    assert.equal(store.state().revision,revision);
    let text='';const timeout=AbortSignal.timeout(3000);
    while(!text.includes('"folderGroupBy":"pools"')){
      const chunk=await reader.read();assert.ok(!timeout.aborted,'Grouping event did not arrive');
      if(chunk.done)break;text+=new TextDecoder().decode(chunk.value);
    }
    assert.match(text,/"folderGroupBy":"pools"/);
    const me=await fetch(base+'/api/me',{headers:{Cookie:`lockdown_session=${team}`}});
    assert.equal(me.status,200);assert.equal((await me.json()).competition.folderGroupBy,'pools');
  }finally{await reader?.cancel();portal.close();portal.server.closeAllConnections();store.db.close();}
});
