import express from 'express';
import helmet from 'helmet';
import {rateLimit,ipKeyGenerator} from 'express-rate-limit';
import {WebSocketServer,WebSocket} from 'ws';
import {createServer} from 'node:http';
import {randomBytes,randomUUID} from 'node:crypto';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Proxmox,PortalError,requestContext} from './proxmox.mjs';
import {Store,verifyPassword} from './store.mjs';

function keycloakLogoutUrl(authorizationUrl,portalOrigin) {
  const clientId=authorizationUrl.searchParams.get('client_id');
  const authPath='/protocol/openid-connect/auth';
  const pathname=authorizationUrl.pathname.replace(/\/$/,'');
  if (!clientId || !pathname.endsWith(authPath)) return undefined;
  const logout=new URL(authorizationUrl.origin);
  logout.pathname=pathname.slice(0,-'auth'.length)+'logout';
  logout.searchParams.set('client_id',clientId);
  logout.searchParams.set('post_logout_redirect_uri',new URL('/',portalOrigin).href);
  return logout.href;
}

export function createPortal(config, {proxmox,store}={}) {
  const ssoCallbackPath='/api/sso/callback';
  const ssoOrigin=config.oidcRealm && URL.parse(config.origin ?? '');
  if (config.oidcRealm && (!ssoOrigin || !['http:','https:'].includes(ssoOrigin.protocol) || ssoOrigin.origin!==config.origin)) {
    throw new Error('Set PUBLIC_ORIGIN to the portal origin without a trailing slash to enable SSO.');
  }
  const ssoRedirectUrl=ssoOrigin && new URL(ssoCallbackPath,ssoOrigin).href;
  const logoutClientId=ssoOrigin && config.keycloakLogoutClientId?.trim();
  const debug=config.logLevel==='debug';
  const log=(event,detail,important=false)=>{
    if (debug || important) console.info(`[portal] ${event} ${JSON.stringify(detail)}`);
  };
  proxmox ||= new Proxmox({url:config.proxmoxUrl,caFile:config.caFile,debug});
  store ||= new Store(config.database,config.secret);
  const app=express(),server=createServer(app),wss=new WebSocketServer({noServer:true,maxPayload:16*1024*1024,perMessageDeflate:false});
  const feeds=new Map(),consoles=new Map(),pending=new Map();
  const cookieName='lockdown_session';
  const ssoCookie='lockdown_sso';
  const ssoCookieOptions={httpOnly:true,secure:!!config.secure,sameSite:'lax',path:ssoCallbackPath};
  const ssoMaxAge=10*60*1000;
  app.disable('x-powered-by');
  if(config.trustProxy) app.set('trust proxy',config.trustProxy);
  app.use(helmet({contentSecurityPolicy:{directives:{defaultSrc:["'self'"],scriptSrc:["'self'"],styleSrc:["'self'","'unsafe-inline'"],fontSrc:["'self'"],imgSrc:["'self'",'data:'],connectSrc:["'self'"],frameAncestors:["'none'"],upgradeInsecureRequests:config.secure?[]:null}},crossOriginEmbedderPolicy:false}));
  app.use(express.json({limit:'8kb'}));
  const readCookie=(req,name)=>(req.headers.cookie||'').split(';').map(c=>c.trim()).find(c=>c.startsWith(name+'='))?.slice(name.length+1);
  const readToken=req=>readCookie(req,cookieName);
  function sessionForToken(token) {
    const session=store.getSession(token);
    if (session?.role==='team') {
      // Earlier Keycloak sessions can also be identified by their stored logout URL.
      const verifiedSso=session.authMethod==='oidc' || typeof session.logoutUrl==='string';
      if (!verifiedSso || !config.oidcRealm || !session.username.endsWith('@'+config.oidcRealm)) return null;
    }
    return session;
  }
  const getSession=req=>sessionForToken(readToken(req));
  function auth(req,res,next) {req.session=getSession(req);if(!req.session)return res.status(401).json({error:'Your session has ended. Please sign in again.'});next();}
  function admin(req,res,next) {if(req.session.role!=='admin')return res.status(403).json({error:'Organizer access required.'});next();}
  function team(req,res,next) {if(req.session.role!=='team')return res.status(403).json({error:'Sign in with a team account to use virtual machines.'});next();}
  function active(req,res,next) {
    const competition=store.state();
    if (!competition.running) return res.status(423).json({error:'The competition is locked. Wait for an organizer to start it.',competition});
    req.competition=competition;
    next();
  }
  function ensureActive() {if(!store.state().running)throw new PortalError('The competition is locked.',423);}
  function csrf(req,res,next) {
    const origin=config.origin || `${req.protocol}://${req.get('host')}`;
    if(req.get('origin')!==origin || req.get('X-Portal-Request')!=='1')return res.status(403).json({error:'Invalid request origin.'});
    next();
  }
  app.use('/api',(req,res,next)=>{
    const requestId=randomUUID(), started=performance.now();
    res.set({'Cache-Control':'no-store','X-Request-Id':requestId});
    const report=event=>{
      const elapsedMs=Math.round(performance.now()-started);
      log(event,{
        requestId,method:req.method,route:req.route?.path ?? '(unmatched)',
        status:res.statusCode,elapsedMs
      },res.statusCode>=500 || (event==='http.finish' && elapsedMs>=1000));
    };
    res.once('finish',()=>report('http.finish'));
    res.once('close',()=>{if(!res.writableFinished && req.route?.path!=='/api/events')report('http.aborted');});
    requestContext.run(requestId,next);
  });
  app.use('/api',(req,res,next)=>['POST','PUT','PATCH','DELETE'].includes(req.method)?csrf(req,res,next):next());
  const loginLimiter=rateLimit({windowMs:15*60*1000,limit:15,skip:req=>req.body?.admin!==true,keyGenerator:req=>`${ipKeyGenerator(req.ip)}:${String(req.body?.username||'').slice(0,128).toLowerCase()}`,standardHeaders:'draft-8',legacyHeaders:false,message:{error:'Too many sign-in attempts. Please try again in 15 minutes.'}});
  const operationLimiter=rateLimit({windowMs:60*1000,limit:40,standardHeaders:'draft-8',legacyHeaders:false,message:{error:'Too many requests. Wait a moment and try again.'}});
  const publicSession=s=>({username:s.username,team:s.team,role:s.role,expires:s.expires});
  const setCookie=(res,token)=>res.cookie(cookieName,token,{httpOnly:true,secure:!!config.secure,sameSite:'strict',maxAge:90*60*1000,path:'/'});
  function signIn(req,res,payload) {
    const prior=readToken(req);
    if (prior) { disconnect(prior); store.removeSession(prior); }
    const token=store.createSession(payload);
    setCookie(res,token);
    store.audit(payload.username,'Signed in',payload.role);
    return store.getSession(token);
  }
  app.get('/api/config',(req,res)=>res.json({demo:false,name:config.name||'Lockdown',tagOrder:config.tagOrder||[],sso:!!config.oidcRealm}));
  app.post('/api/login',loginLimiter,async(req,res)=>{
    if (req.body?.admin!==true) throw new PortalError('Team sign-in requires Keycloak.',403);
    const {username,password}=req.body;
    if(typeof username!=='string'||typeof password!=='string'||username.length>128||password.length>1024||!username||!password)throw new PortalError('Enter your username and password.');
    if (username!==config.adminUsername || !verifyPassword(password,config.adminHash)) throw new PortalError('Invalid organizer credentials.',401);
    const payload={role:'admin',username,team:'Competition control'};
    res.json({user:publicSession(signIn(req,res,payload)),competition:store.state()});
  });
  if (ssoRedirectUrl) {
    const ssoLimiter=rateLimit({windowMs:60*1000,limit:120,standardHeaders:'draft-8',legacyHeaders:false,message:{error:'Too many SSO requests. Try again in a minute.'}});
    app.post('/api/sso/start',ssoLimiter,async(req,res)=>{
      const url=await proxmox.openIdAuthUrl(config.oidcRealm,ssoRedirectUrl);
      const state=url.searchParams.get('state');
      if (!state || state.length>1024) throw new PortalError('Proxmox returned an invalid SSO authorization URL.',502);
      // Proxmox returns a ticket on login. Keep the provider logout target
      // with the browser's authenticated sign-in state until the callback.
      const logoutUrl=keycloakLogoutUrl(url,ssoOrigin);
      res.cookie(ssoCookie,store.encrypt({state,logoutUrl,expires:Date.now()+ssoMaxAge}),{...ssoCookieOptions,maxAge:ssoMaxAge});
      res.json({url:url.href});
    });
    app.get(ssoCallbackPath,async(req,res)=>{
      const {state,code,error}=req.query;
      let sso;
      try { sso=store.decrypt(readCookie(req,ssoCookie)); } catch {}
      if (!sso || typeof state!=='string' || !state || state!==sso.state || sso.expires<=Date.now()) {
        return res.redirect(303,'/?sso=expired');
      }
      res.clearCookie(ssoCookie,ssoCookieOptions);
      if (error || typeof code!=='string' || !code || code.length>4096) return res.redirect(303,'/?sso=failed');
      try {
        const session=await proxmox.openIdLogin(state,code,ssoRedirectUrl);
        if (!session.username.endsWith('@'+config.oidcRealm)) {
          throw new PortalError('Unexpected Proxmox SSO realm.',403);
        }
        const teamName=config.teamNames?.[session.username]||session.username.split('@')[0];
        signIn(req,res,{...session,role:'team',authMethod:'oidc',team:teamName,logoutUrl:sso.logoutUrl});
        return res.redirect(303,'/');
      } catch (error) {
        log('sso.callback-failed',{requestId:requestContext.getStore(),status:error.status || 500},true);
        return res.redirect(303,'/?sso=failed');
      }
    });
  }
  function disconnect(token) {
    for(const [ws,v] of consoles)if(v.token===token){ws.close(1008,'Session ended');v.upstream.close();consoles.delete(ws);}
    for(const [res,v] of feeds)if(v.token===token){res.end();feeds.delete(res);}
    for(const [key,v] of pending)if(v.token===token)pending.delete(key);
  }
  app.post('/api/logout',auth,(req,res)=>{
    const token=readToken(req);
    disconnect(token);
    store.removeSession(token);
    res.clearCookie(cookieName,{path:'/',secure:!!config.secure,sameSite:'strict',httpOnly:true});
    let logoutUrl=req.session.logoutUrl;
    if (logoutUrl && logoutClientId) {
      // Apply this site's logout settings to sessions from earlier deployments too.
      const target=new URL(logoutUrl);
      target.searchParams.set('client_id',logoutClientId);
      target.searchParams.set('post_logout_redirect_uri',new URL('/',ssoOrigin).href);
      logoutUrl=target.href;
    }
    res.json({ok:true,logoutUrl});
  });
  app.get('/api/me',auth,(req,res)=>res.json({user:publicSession(req.session),competition:store.state()}));
  app.get('/api/events',auth,(req,res)=>{
    const requestId=requestContext.getStore(), started=performance.now(), state=store.state();
    res.set({'Content-Type':'text/event-stream','Connection':'keep-alive','X-Accel-Buffering':'no'});res.flushHeaders();
    res.write(`data: ${JSON.stringify(state)}\n\n`);
    feeds.set(res,{token:readToken(req)});
    log('events.open',{requestId,revision:state.revision,feeds:feeds.size});
    res.once('close',()=>{
      feeds.delete(res);
      log('events.close',{requestId,feeds:feeds.size,elapsedMs:Math.round(performance.now()-started)});
    });
  });
  function broadcast() {for(const [res] of feeds)res.write(`data: ${JSON.stringify(store.state())}\n\n`);}
  app.post('/api/admin/competition',auth,admin,(req,res)=>{
    if(typeof req.body.running!=='boolean')throw new PortalError('Specify whether the competition should be running.');
    const state=store.setState(req.body.running,req.session.username);
    log('competition.changed',{requestId:requestContext.getStore(),running:state.running,revision:state.revision},true);
    if(!state.running){for(const [ws,v]of consoles){ws.close(1008,'Competition stopped');v.upstream.close();}consoles.clear();pending.clear();}
    broadcast();res.json(state);
  });
  app.post('/api/admin/grouping',auth,admin,(req,res)=>{
    const {folderGroupBy}=req.body || {};
    if (!['tags','pools'].includes(folderGroupBy)) throw new PortalError('Choose tags or pools for VM folders.');
    const state=store.setFolderGroupBy(folderGroupBy,req.session.username);
    log('folders.changed',{requestId:requestContext.getStore(),folderGroupBy,folderRevision:state.folderRevision},true);
    broadcast();res.json(state);
  });
  app.get('/api/admin/overview',auth,admin,(req,res)=>res.json({competition:store.state(),sessions:store.teamCount(),consoles:consoles.size,audit:store.auditLog()}));
  app.get('/api/vms',auth,team,active,async(req,res)=>{
    const vms=await proxmox.list(req.session);
    if (res.destroyed) return;
    const competition=store.state();
    if (!competition.running || competition.revision!==req.competition.revision) {
      return res.status(423).json({error:'The competition state changed. Refreshing VM access.',competition});
    }
    log('inventory.delivered',{requestId:requestContext.getStore(),count:vms.length,revision:competition.revision});
    res.json(vms);
  });
  app.post('/api/vms/:node/:id/:action',operationLimiter,auth,team,active,async(req,res)=>{
    const {node,id,action}=req.params;
    if(!/^\d+$/.test(id)||!['start','stop','reset'].includes(action))throw new PortalError('Unsupported VM action.');
    const vm=await proxmox.find(req.session,id,node,'VM.PowerMgmt');ensureActive();
    const task=await proxmox.action(req.session,vm,action);store.audit(req.session.username,`VM ${action}`,`${vm.name} (${id})`);
    res.json({task,node});
  });
  app.get('/api/tasks/:node/:upid',auth,team,active,async(req,res)=>{
    // Proxmox itself restricts task visibility to the ticket's permissions.
    res.json(await proxmox.task(req.session,req.params.node,req.params.upid));
  });
  app.post('/api/console/:node/:id',operationLimiter,auth,team,active,async(req,res)=>{
    const vm=await proxmox.find(req.session,req.params.id,req.params.node,'VM.Console');
    if(vm.status!=='running')throw new PortalError('Start this VM before opening its console.');
    ensureActive();const connection=await proxmox.console(req.session,vm);ensureActive();
    const token=randomBytes(32).toString('base64url');pending.set(token,{...connection,token:readToken(req),expires:Date.now()+20000,revision:store.state().revision});
    store.audit(req.session.username,'Console opened',`${vm.name} (${vm.id})`);
    res.json({socket:`/api/console/socket?token=${token}`,password:connection.password});
  });
  server.on('upgrade',(req,socket,head)=>{
    const connectionId=randomUUID(), started=performance.now();
    const deny=reason=>{
      log('console.rejected',{connectionId,reason,elapsedMs:Math.round(performance.now()-started)});
      if(socket.writable) socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
    };
    const origin=config.origin||`${config.secure?'https':'http'}://${req.headers.host}`;
    const url=new URL(req.url,'http://localhost');const ticket=url.searchParams.get('token');const entry=pending.get(ticket);
    pending.delete(ticket);
    const token=readToken(req),session=getSession(req),state=store.state();
    if(url.pathname!=='/api/console/socket'||req.headers.origin!==origin)return deny('route-or-origin');
    if(!entry||entry.expires<Date.now()||entry.token!==token||session?.role!=='team')return deny('ticket-or-session');
    if(!state.running||state.revision!==entry.revision)return deny('competition');
    const upstream=entry.connect();let upgraded=false;
    upstream.once('error',error=>{
      log('console.upstream-error',{connectionId,code:error.code ?? 'UPSTREAM_ERROR',upgraded},true);
      if(!upgraded)deny('upstream');
    });
    socket.once('close',()=>{if(!upgraded)upstream.close();});
    upstream.once('open',()=>{
      if(!socket.writable||!sessionForToken(token)||!store.state().running||store.state().revision!==entry.revision){upstream.close();return deny('expired-during-connect');}
      wss.handleUpgrade(req,socket,head,ws=>{
        upgraded=true;consoles.set(ws,{token,upstream,revision:entry.revision});
        log('console.open',{connectionId,elapsedMs:Math.round(performance.now()-started)});
        ws.on('message',(data,isBinary)=>{if(upstream.readyState===WebSocket.OPEN)upstream.send(data,{binary:isBinary});});
        upstream.on('message',(data,isBinary)=>{if(ws.readyState===WebSocket.OPEN)ws.send(data,{binary:isBinary});});
        const close=()=>{
          if(consoles.delete(ws)) log('console.close',{connectionId,elapsedMs:Math.round(performance.now()-started)});
          ws.close();upstream.close();
        };
        ws.on('close',close);ws.on('error',close);upstream.on('close',close);upstream.on('error',close);
      });
    });
  });
  const timer=setInterval(()=>{
    const state=store.state();
    for(const [res,v]of feeds){if(!sessionForToken(v.token)){res.write('event: expired\ndata: {}\n\n');res.end();feeds.delete(res);}else res.write(`data: ${JSON.stringify(state)}\n\n`);}
    for(const [ws,v]of consoles)if(!state.running||state.revision!==v.revision||!sessionForToken(v.token)){ws.close(1008,'Access ended');v.upstream.close();consoles.delete(ws);}
    for(const [key,v]of pending)if(v.expires<Date.now())pending.delete(key);
  },1000);timer.unref();
  app.use('/api',(req,res)=>res.status(404).json({error:'Endpoint not found.'}));
  app.use(express.static(resolve('dist'),{index:'index.html',setHeaders:res=>res.set('Cache-Control','no-cache')}));
  app.use((err,req,res,next)=>{if(res.headersSent)return next(err);res.status(err.status||500).json({error:err.status?err.message:'An unexpected server error occurred.'});});
  let healthTimer, loopDelay;
  if (debug) {
    loopDelay=monitorEventLoopDelay({resolution:20});
    loopDelay.enable();
    healthTimer=setInterval(()=>{
      log('runtime.health',{
        rssMiB:Math.round(process.memoryUsage().rss/1048576),
        eventLoopP95Ms:Math.round(loopDelay.percentile(95)/1e6),
        eventLoopMaxMs:Math.round(loopDelay.max/1e6),
        feeds:feeds.size,consoles:consoles.size,pendingConsoles:pending.size
      });
      loopDelay.reset();
    },30000).unref();
  }
  return {app,server,store,close:()=>{clearInterval(timer);clearInterval(healthTimer);loopDelay?.disable();for(const [res]of feeds)res.end();for(const [ws,v]of consoles){ws.terminate();v.upstream.terminate();}wss.close();server.close();}};
}
if(resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if(!process.env.PROXMOX_URL||!process.env.ADMIN_PASSWORD_HASH||!process.env.SESSION_SECRET)throw new Error('Configure PROXMOX_URL, ADMIN_PASSWORD_HASH, and SESSION_SECRET in .env first. See README.md.');
  const portal=createPortal({proxmoxUrl:process.env.PROXMOX_URL,caFile:process.env.PROXMOX_CA_FILE,secret:process.env.SESSION_SECRET,database:process.env.DATABASE_PATH||'data/lockdown.sqlite',name:process.env.COMPETITION_NAME||'Lockdown',oidcRealm:process.env.PROXMOX_OIDC_REALM?.trim(),keycloakLogoutClientId:process.env.KEYCLOAK_LOGOUT_CLIENT_ID,tagOrder:(process.env.FOLDER_TAG_ORDER||'').split(',').map(t=>t.trim()).filter(Boolean),teamNames:JSON.parse(process.env.TEAM_NAMES_JSON||'{}'),adminUsername:process.env.ADMIN_USERNAME||'organizer',adminHash:process.env.ADMIN_PASSWORD_HASH,secure:process.env.COOKIE_SECURE!=='false',origin:process.env.PUBLIC_ORIGIN,trustProxy:Number(process.env.TRUST_PROXY_HOPS||0),logLevel:process.env.LOG_LEVEL});
  portal.server.listen(Number(process.env.PORT||3000),process.env.HOST||'0.0.0.0',()=>console.log('Lockdown portal listening.'));
}
