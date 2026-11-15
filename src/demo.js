const GiB=1024**3;
const initial=[
  {id:101,name:'web-server-01',tags:['Production','Linux'],os:'Ubuntu 24.04',status:'running',cpu:.12,cpus:4,memory:2.1*GiB,maxMemory:4*GiB,disk:40*GiB,uptime:8314},
  {id:102,name:'database-01',tags:['Production','Linux'],os:'Debian 12',status:'running',cpu:.28,cpus:4,memory:4.6*GiB,maxMemory:8*GiB,disk:80*GiB,uptime:8290},
  {id:103,name:'domain-controller',tags:['Production','Windows'],os:'Windows Server 2022',status:'running',cpu:.08,cpus:4,memory:3.4*GiB,maxMemory:8*GiB,disk:64*GiB,uptime:8160},
  {id:104,name:'workstation-01',tags:['Production','Windows'],os:'Windows 11',status:'stopped',cpu:0,cpus:2,memory:0,maxMemory:4*GiB,disk:64*GiB,uptime:0},
  {id:105,name:'firewall',tags:['Infrastructure'],os:'OPNsense',status:'running',cpu:.04,cpus:2,memory:.8*GiB,maxMemory:2*GiB,disk:20*GiB,uptime:8460},
  {id:106,name:'dns-server',tags:['Infrastructure'],os:'Ubuntu 24.04',status:'running',cpu:.02,cpus:2,memory:.5*GiB,maxMemory:2*GiB,disk:20*GiB,uptime:8400},
  {id:107,name:'sandbox-01',tags:['Practice','Linux'],os:'Ubuntu 24.04',status:'running',cpu:.03,cpus:2,memory:1.2*GiB,maxMemory:4*GiB,disk:32*GiB,uptime:720},
  {id:108,name:'sandbox-02',tags:['Practice','Linux'],os:'Debian 12',status:'stopped',cpu:0,cpus:2,memory:0,maxMemory:2*GiB,disk:32*GiB,uptime:0}
].map(v=>({...v,node:'pve-01',type:'qemu'}));
export class Demo {
  constructor() {this.vms=structuredClone(initial);this.user=null;this.running=true;this.changed=Date.now()-8400000;this.events=[{time:Date.now()-65000,actor:'blue01@demo',event:'Console opened',detail:'web-server-01 (101)'},{time:Date.now()-8400000,actor:'organizer',event:'Competition started',detail:'All team workspaces'}];
    try {const v=JSON.parse(localStorage.getItem('lockdown-demo-state'));if(v){this.running=!!v.running;this.changed=v.changed;}}catch{}
  }
  state(){return {running:this.running,changed:this.changed,revision:0};}
  setState(running){this.running=running;this.changed=Date.now();try{localStorage.setItem('lockdown-demo-state',JSON.stringify(this.state()));}catch{}this.log(running?'Competition started':'Competition stopped','All team workspaces');return this.state();}
  log(event,detail){this.events.unshift({time:Date.now(),actor:this.user?.username||'organizer',event,detail});}
  async request(path,body) {
    await new Promise(r=>setTimeout(r,160));
    if(path==='/config')return {demo:true,name:'Lockdown',tagOrder:['Production','Infrastructure','Practice','Linux','Windows']};
    if(path==='/login') {if(body.admin){if(body.username!=='organizer'||body.password!=='lockdown-demo')throw new Error('Use organizer / lockdown-demo for the organizer preview.');this.user={username:'organizer',team:'Competition control',role:'admin'};}else{this.user={username:'blue01@demo',team:'Blue Team 01',role:'team'};}this.log('Signed in',this.user.role);return {user:this.user,competition:this.state()};}
    if(path==='/logout'){this.user=null;return {ok:true};}
    if(!this.user)throw Object.assign(new Error('Please sign in.'),{status:401});
    if(path==='/me')return {user:this.user,competition:this.state()};
    if(path==='/admin/overview'){if(this.user.role!=='admin')throw new Error('Organizer access required.');return {competition:this.state(),sessions:1,consoles:0,audit:this.events};}
    if(path==='/admin/competition'){if(this.user.role!=='admin')throw new Error('Organizer access required.');return this.setState(body.running);}
    if(!this.running)throw Object.assign(new Error('The competition is locked.'),{status:423});
    if(path==='/vms')return structuredClone(this.vms);
    if(path.startsWith('/vms/')) {const [, ,node,id,action]=path.split('/');const vm=this.vms.find(v=>String(v.id)===id);if(!vm)throw new Error('VM not found.');vm.status=action==='start'?'starting':action==='stop'?'stopping':'restarting';this.log(`VM ${action}`,`${vm.name} (${vm.id})`);setTimeout(()=>{vm.status=action==='stop'?'stopped':'running';vm.uptime=0;vm.memory=action==='stop'?0:vm.maxMemory*.26;vm.cpu=action==='stop'?0:.03;},2300);return {task:`demo-${Date.now()}`,node};}
    if(path.startsWith('/tasks/'))return {status:'stopped',exitstatus:'OK'};
    throw new Error('Unavailable in demo mode.');
  }
}
