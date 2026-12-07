import https from 'node:https';
import fs from 'node:fs';
import {AsyncLocalStorage} from 'node:async_hooks';
import WebSocket from 'ws';

export const requestContext = new AsyncLocalStorage();

export class PortalError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export class Proxmox {
  constructor({url, caFile, timeout = 15000, connectTimeout = 5000, debug = false}) {
    this.base = new URL(url);
    if (this.base.protocol !== 'https:' || this.base.username || this.base.password || this.base.search || this.base.hash) throw new Error('PROXMOX_URL must be an HTTPS origin without credentials.');
    this.base.pathname = '/api2/json/';
    this.tls = caFile ? {ca:fs.readFileSync(caFile)} : {};
    this.agent = new https.Agent({...this.tls, keepAlive:true});
    this.timeout = timeout;
    this.connectTimeout = connectTimeout;
    this.debug = debug;
  }
  async request(path, {session, method = 'GET', data} = {}) {
    const body = data ? new URLSearchParams(data).toString() : null;
    const headers = {Accept:'application/json'};
    if (session?.ticket) headers.Cookie = `PVEAuthCookie=${encodeURIComponent(session.ticket)}`;
    if (session?.csrf && method !== 'GET') headers.CSRFPreventionToken = session.csrf;
    if (body) { headers['Content-Type']='application/x-www-form-urlencoded'; headers['Content-Length']=Buffer.byteLength(body); }
    const url = new URL(path, this.base);
    const route = url.pathname.replace(/(\/tasks\/)[^/]+/,'$1:id');
    const requestId = requestContext.getStore() ?? '-';
    const isSso = path === 'access/openid/auth-url' || path === 'access/openid/login';
    const send = retry => new Promise((resolve,reject) => {
      const started = performance.now();
      let phase = 'tcp', failed = false, connectTimer;
      let tcpMs = '-', tlsMs = '-', headersMs = '-';
      const elapsed = () => Math.round(performance.now() - started);
      const log = (code, suffix = '', warning = true) => {
        const message = `[proxmox] ${method} ${url.host}${route} request=${requestId} phase=${phase} elapsed=${elapsed()}ms tcpMs=${tcpMs} tlsMs=${tlsMs} headersMs=${headersMs} reused=${!!req.reusedSocket} ${code}${suffix}`;
        if (warning) console.warn(message);
        else console.info(message);
      };
      const fail = error => {
        if (failed) return;
        failed = true;
        clearTimeout(connectTimer);
        const transient = error.code === 'ETIMEDOUT' || error.code === 'ECONNRESET';
        // A failed TCP connection cannot have sent an SSO request to Proxmox.
        const beforeSend = phase === 'tcp' && (method === 'GET' || isSso) && transient;
        const staleReadSocket = phase === 'response' && method === 'GET' &&
          req.reusedSocket && error.code === 'ECONNRESET';
        if (retry && (beforeSend || staleReadSocket)) {
          log(error.code, ' (retrying once)');
          resolve(send(false));
          return;
        }
        log(error.code ?? 'UPSTREAM_ERROR');
        reject(new PortalError('Cannot reach Proxmox. Check the server URL, trusted CA, and network.',502));
      };
      const req = https.request(url, {method, headers, agent:this.agent}, res => {
        clearTimeout(connectTimer);
        phase = 'body';
        headersMs = elapsed();
        let raw = '';
        res.on('error', fail);
        res.on('data', c => {
          raw += c;
          if (raw.length > 8e6) req.destroy(Object.assign(new Error('Response too large'), {code:'RESPONSE_TOO_LARGE'}));
        });
        res.on('end', () => {
          if (res.statusCode >= 400) {
            if (res.statusCode === 429 || res.statusCode >= 500) log('HTTP_'+res.statusCode);
            return reject(new PortalError(res.statusCode === 401 ? 'Proxmox session expired. Please sign in again.' : res.statusCode === 403 ? 'Your Proxmox account does not have permission for this operation.' : 'Proxmox could not complete this request. Check the VM and try again.', res.statusCode === 401 || res.statusCode === 403 ? res.statusCode : 502));
          }
          try {
            const {data} = JSON.parse(raw);
            if (this.debug || elapsed()>=1000) log('HTTP_'+res.statusCode, '', false);
            resolve(data);
          }
          catch {
            log('INVALID_JSON');
            reject(new PortalError('Invalid response from Proxmox.',502));
          }
        });
      });
      connectTimer = setTimeout(() => req.destroy(Object.assign(new Error('Proxmox connection timed out'), {code:'ETIMEDOUT'})),this.connectTimeout);
      req.once('socket', socket => {
        const connected = () => {
          phase = 'response';
          clearTimeout(connectTimer);
        };
        if (req.reusedSocket) connected();
        else {
          socket.once('connect', () => { phase = 'tls'; tcpMs = elapsed(); });
          socket.once('secureConnect', () => { tlsMs = elapsed(); connected(); });
        }
      });
      req.setTimeout(this.timeout, () => req.destroy(Object.assign(new Error('Proxmox request timed out'), {code:'ETIMEDOUT'})));
      req.on('error', fail);
      if(body) req.write(body);
      req.end();
    });
    return send(true);
  }
  async openIdAuthUrl(realm, redirectUrl) {
    const result = await this.request('access/openid/auth-url', {
      method:'POST', data:{realm,'redirect-url':redirectUrl}
    });
    const url = typeof result === 'string' ? URL.parse(result) : null;
    if (!url || url.protocol !== 'https:' || url.username || url.password) {
      throw new PortalError('Proxmox returned an invalid SSO authorization URL.',502);
    }
    return url;
  }
  async openIdLogin(state, code, redirectUrl) {
    const result = await this.request('access/openid/login', {
      method:'POST', data:{state,code,'redirect-url':redirectUrl}
    });
    if (typeof result?.ticket !== 'string' || !result.ticket || !result.CSRFPreventionToken ||
        typeof result.username !== 'string' || !result.username || result.NeedTFA ||
        result.ticket.startsWith('PVE:!tfa!')) {
      throw new PortalError('Proxmox did not issue a usable SSO session.',401);
    }
    return {ticket:result.ticket,csrf:result.CSRFPreventionToken,username:result.username};
  }
  async list(session) {
    const list = await this.request('cluster/resources?type=vm',{session});
    if (!Array.isArray(list)) {
      console.warn(`[proxmox] inventory request=${requestContext.getStore() ?? '-'} INVALID_LIST`);
      throw new PortalError('Proxmox returned an invalid machine list.',502);
    }
    const machines = list.filter(v=>v.type==='qemu' && !v.template).map(v=>({id:v.vmid,node:v.node,name:v.name || `VM ${v.vmid}`,status:v.status==='running'?'running':'stopped',tags:(v.tags||'').split(';').filter(Boolean),pool:typeof v.pool==='string' && v.pool.trim() ? v.pool : null,cpu:v.cpu||0,cpus:v.maxcpu||1,memory:v.mem||0,maxMemory:v.maxmem||0,disk:v.maxdisk||0,uptime:v.uptime||0,type:'qemu'}));
    if (this.debug) console.info(`[proxmox] inventory request=${requestContext.getStore() ?? '-'} returned=${list.length} qemu=${machines.length}`);
    return machines;
  }
  async assertPermission(session, id, permission) {
    const p = await this.request(`access/permissions?path=${encodeURIComponent(`/vms/${id}`)}`,{session});
    // Values describe propagation, not whether a privilege is granted:
    // 0 is a grant at this path; 1 is a grant propagated to descendants.
    if (!Object.hasOwn(p?.[`/vms/${id}`] || {}, permission)) throw new PortalError('Your Proxmox account does not have permission for this operation.',403);
  }
  async find(session, id, node, permission) {
    const list = await this.list(session);
    const vm = list.find(v=>String(v.id)===String(id) && v.node===node);
    if(!vm) throw new PortalError('Virtual machine not found.',404);
    await this.assertPermission(session,id,permission);
    return vm;
  }
  async action(session, vm, action) {
    if(!['start','stop','reset'].includes(action)) throw new PortalError('Unsupported VM action.');
    return this.request(`nodes/${encodeURIComponent(vm.node)}/qemu/${vm.id}/status/${action}`,{session,method:'POST'});
  }
  async task(session,node,upid) {
    return this.request(`nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`,{session});
  }
  async console(session,vm) {
    const vnc = await this.request(`nodes/${encodeURIComponent(vm.node)}/qemu/${vm.id}/vncproxy`,{session,method:'POST',data:{websocket:'1'}});
    const target = new URL(`nodes/${encodeURIComponent(vm.node)}/qemu/${vm.id}/vncwebsocket`,this.base);
    target.protocol='wss:'; target.search = new URLSearchParams({port:vnc.port,vncticket:vnc.ticket}).toString();
    return {password:vnc.ticket,connect:()=>new WebSocket(target,{...this.tls,headers:{Cookie:`PVEAuthCookie=${encodeURIComponent(session.ticket)}`},handshakeTimeout:15000,perMessageDeflate:false,maxPayload:16*1024*1024})};
  }
}
