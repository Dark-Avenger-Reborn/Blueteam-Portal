import RFBModule from '@novnc/novnc/lib/rfb.js';
import {icon} from './icons.js';
import {Demo} from './demo.js';
import {buildTree,buildPoolTree} from './model.js';

// noVNC 1.6.0 is published as Babel-transpiled CommonJS. Depending on the
// bundler's CJS interop mode, its class is either the import itself or nested
// under an additional `default` property.
const RFB = RFBModule.default ?? RFBModule;
const CLIPBOARD_WORD_LIMIT = 100;
const LOCAL_CURSOR_KEY = 'lockdown:local-cursor';
let showLocalCursor = true;
try { showLocalCursor = localStorage.getItem(LOCAL_CURSOR_KEY) !== 'off'; } catch {}
const INVENTORY_CACHE_KEY = 'lockdown:vm-list';
const INVENTORY_CACHE_AGE = 60_000;
const INVENTORY_CACHE_VERSION = 2;
const debug = (() => {
  const setting = new URLSearchParams(location.search).get('debug');
  try {
    if (setting === '1' || setting === '0') sessionStorage.setItem('lockdown:debug', setting);
    return sessionStorage.getItem('lockdown:debug') === '1';
  } catch { return setting === '1'; }
})();
function diagnostic(event, details = {}) {
  if (debug) console.debug('[lockdown]', event, details);
}

const $ = (selector, root = document) => root.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const app = $('#app');
let demo = null, config = {}, user = null, competition = {running:false};
let vms = [], selected = null, organizerLogin = false;
let rfb = null, generation = 0, eventFeed = null, refreshTimer = null, healthTimer = null;
let feedConnected = false, lastFeed = 0, consolePending = false, lastGuestClipboard = '';
let inventoryRequest = null, inventoryState = 'loading', inventoryRetryAt = 0, inventoryFailures = 0;
const expandedFolders = new Set(), taskStates = new Map(), busy = new Set();

async function portalFetch(path, options) {
  const route = path.startsWith('/tasks/') ? '/tasks/:node/:id' : path;
  const method = options?.method || 'GET', started = performance.now();
  try {
    const response = await fetch(`/api${path}`, {cache:'no-store',...options});
    diagnostic('http.response', {
      method, route, status:response.status, elapsedMs:Math.round(performance.now() - started),
      requestId:response.headers.get('x-request-id')
    });
    return response;
  } catch (error) {
    if (error.name === 'AbortError') {
      diagnostic('http.cancelled', {method,route,elapsedMs:Math.round(performance.now() - started)});
      throw error;
    }
    diagnostic('http.network-error', {method, route, elapsedMs:Math.round(performance.now() - started)});
    throw Object.assign(new Error('The connection to the portal was interrupted.'), {status:0});
  }
}

async function api(path, body, signal) {
  if (demo) return demo.request(path, body);
  const requestUser = user;
  const response = await portalFetch(path, {
    signal,
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : {'Content-Type':'application/json','X-Portal-Request':'1'},
    ...(body === undefined ? {} : {body:JSON.stringify(body)})
  });
  const requestId = response.headers.get('x-request-id');
  if (!response.ok) {
    if (response.status === 401 && requestUser && user === requestUser) signOut(false);
    const result = await response.json().catch(() => null);
    throw Object.assign(new Error(result?.error || 'Request failed.'), {status:response.status,requestId,competition:result?.competition});
  }
  return response.json().catch(() => { throw Object.assign(new Error('Invalid response from the portal server.'), {status:502,requestId}); });
}

function toast(message, error = false) {
  const item = document.createElement('div');
  item.className = `toast${error ? ' error' : ''}`;
  item.setAttribute('role', error ? 'alert' : 'status');
  item.textContent = message;
  $('#notifications').append(item);
  setTimeout(() => item.remove(), 5000);
}

function modal(title, content, buttons, setup) {
  const root = $('#modal-root'), previous = document.activeElement;
  root.innerHTML = `<div class="modal-shade"><section class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><header><h2 id="modal-title">${esc(title)}</h2><button class="icon-btn" id="close-modal" aria-label="Close">${icon('x')}</button></header><div class="modal-body">${content}</div><footer>${buttons}</footer></section></div>`;
  const close = () => { root.innerHTML = ''; document.removeEventListener('keydown', trap); previous?.focus(); };
  const trap = event => {
    if (event.key === 'Escape') close();
    if (event.key !== 'Tab') return;
    const items = [...root.querySelectorAll('button,input,textarea')].filter(item => !item.disabled);
    if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1)?.focus(); }
    if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0]?.focus(); }
  };
  document.addEventListener('keydown', trap);
  $('#close-modal').onclick = close;
  root.querySelector('textarea,button')?.focus();
  setup(close);
}

function portalBackdrop(includeHeader = true) {
  return `<div class="portal-backdrop ${includeHeader ? 'full' : 'body-only'}" aria-hidden="true">${includeHeader ? '<div class="backdrop-header"><div class="backdrop-brand"><i></i><span></span></div><div class="backdrop-account"><i></i><i></i></div></div>' : ''}<div class="backdrop-body"><div class="backdrop-sidebar"><div class="backdrop-heading"></div><div class="backdrop-row" style="--indent:0;--width:70%"><i></i><span></span></div><div class="backdrop-row" style="--indent:1;--width:58%"><i></i><span></span></div><div class="backdrop-row" style="--indent:1;--width:74%"><i></i><span></span></div><div class="backdrop-row" style="--indent:0;--width:62%"><i></i><span></span></div><div class="backdrop-row" style="--indent:1;--width:68%"><i></i><span></span></div><div class="backdrop-row" style="--indent:2;--width:52%"><i></i><span></span></div></div><div class="backdrop-workspace"><div class="backdrop-toolbar"><div><i></i><span></span></div><div><i></i><i></i><i></i></div></div><div class="backdrop-console"><div></div></div></div></div></div>`;
}

function brandMarkup(large = false) {
  const artwork = large
    ? '<img class="brand-lockup" src="/branding/netdef-logo.png" width="173" height="69" alt="UB Network Defense">'
    : '<img class="brand-emblem" src="/branding/netdef-emblem.png" width="400" height="400" alt="UB Network Defense">';
  return `<div class="brand">${artwork}<span class="brand-wordmark">Lockdown</span>${demo ? '<small>Demo</small>' : ''}</div>`;
}

function showLogin(message = '') {
  stopLive();
  user = null;
  const teamLogin = !organizerLogin;
  const unavailable = teamLogin && !demo && !config.sso;
  const label = organizerLogin ? 'Sign in' : demo ? 'Enter as demo team' : 'Sign in with Keycloak';
  const fields = organizerLogin ? `
    <label for="username">Username</label>
    <input id="username" autocomplete="username" required maxlength="128" ${demo ? 'value="organizer"' : ''}>
    <label for="password">Password</label>
    <input id="password" type="password" autocomplete="current-password" required maxlength="1024" ${demo ? 'value="lockdown-demo"' : ''}>
  ` : '';
  app.innerHTML = `<main class="login-page">${portalBackdrop()}
    <section class="login-card">${brandMarkup(true)}
      <h1>${teamLogin ? 'Team sign in' : 'Organizer sign in'}</h1>
      <form id="login-form">
        ${fields}
        <p id="login-error" class="form-error" role="alert">${esc(message || (unavailable ? 'Ask an organizer to configure Keycloak sign-in.' : ''))}</p>
        <button class="btn primary" type="submit" id="submit-login" ${unavailable ? 'disabled' : ''}>${label} ${icon('arrow')}</button>
      </form>
      ${demo && organizerLogin ? '<p class="demo-note">Demo only. Sample credentials are filled in.</p>' : ''}
      <button class="text-button role-switch" id="role-switch">${teamLogin ? 'Organizer sign in' : 'Team sign in'}</button>
    </section>
    ${demo ? '<a class="download-link" href="/lockdown-server.tar.gz" download>Download server</a>' : ''}
  </main>`;
  $('#role-switch').onclick = () => { organizerLogin = !organizerLogin; showLogin(); };
  $('#login-form').onsubmit = async event => {
    event.preventDefault();
    if (unavailable) return;
    const submit = $('#submit-login'), errorMessage = $('#login-error');
    submit.disabled = true;
    errorMessage.textContent = '';
    try {
      if (teamLogin && !demo) {
        const result = await api('/sso/start', {});
        if (submit.isConnected) window.location.assign(result.url);
        return;
      }
      const credentials = teamLogin ? {admin:false} : {
        username:$('#username').value.trim(), password:$('#password').value, admin:true
      };
      const result = await api('/login', credentials);
      user = result.user; competition = result.competition;
      await enter();
    } catch (error) {
      errorMessage.textContent = error.message;
      submit.disabled = false;
    }
  };
}

function shell() {
  app.innerHTML = `<div class="portal"><header class="app-header"><button class="icon-btn mobile-toggle" id="mobile-toggle" aria-label="Show virtual machines" aria-expanded="false">${icon('folder')}</button>${brandMarkup()}<div class="header-account"><span>${esc(user.role === 'admin' ? 'Organizer' : user.team)}</span><button class="text-button" id="sign-out">Sign out</button></div></header><div class="app-body">${user.role === 'team' ? '<aside class="sidebar"><div class="tree-heading">Virtual machines</div><nav id="vm-tree" aria-label="Virtual machines"></nav><div class="tree-legend"><span><i class="dot running"></i>On</span><span><i class="dot stopped"></i>Off</span><span><i class="dot starting"></i>Working</span></div></aside>' : ''}<main id="workspace" class="workspace"></main></div></div>`;
  $('#sign-out').onclick = () => signOut();
  $('#mobile-toggle').onclick = () => {
    const open = $('.sidebar')?.classList.toggle('open');
    $('#mobile-toggle').setAttribute('aria-expanded', String(!!open));
  };
  if (user.role === 'admin') $('#mobile-toggle').remove();
  renderTree(); renderMain(); updateLock();
}

function treeMarkup(branch, path = [], depth = 0) {
  let html = '';
  for (const [name, child] of branch.children) {
    const key = JSON.stringify([vmGrouping(),...path,name]), closed = !expandedFolders.has(key);
    html += `<button class="folder-row" style="--depth:${depth}" data-folder="${esc(key)}" aria-expanded="${!closed}">${icon('chevron', closed ? '' : 'expanded')}${icon('folder')}<span>${esc(name)}</span></button>${closed ? '' : treeMarkup(child, [...path,name], depth + 1)}`;
  }
  return html + branch.vms.map(vm => `<button class="vm-row ${selected === vm.id ? 'selected' : ''}" data-vm="${vm.id}" style="--depth:${depth}" aria-current="${selected === vm.id ? 'true' : 'false'}" title="${esc(vm.name)} · ${esc(vm.status)}"><i class="dot ${esc(vm.status)}"></i><span>${esc(vm.name)}</span></button>`).join('');
}

function renderTree() {
  const tree = $('#vm-tree');
  if (!tree) return;
  const message = inventoryMessage();
  tree.innerHTML = vms.length ? treeMarkup(vmGrouping() === 'pools' ? buildPoolTree(vms) : buildTree(vms, config.tagOrder)) :
    `<p class="tree-empty" role="status">${esc(message || 'No machines available.')}</p>`;
  showInventoryWarning(vms.length ? message : '');
  tree.querySelectorAll('[data-folder]').forEach(button => button.onclick = () => {
    const key = button.dataset.folder;
    expandedFolders.has(key) ? expandedFolders.delete(key) : expandedFolders.add(key); renderTree();
  });
  tree.querySelectorAll('[data-vm]').forEach(button => button.onclick = () => selectVM(Number(button.dataset.vm)));
}

function selectVM(id) {
  rememberVM(id);
  if (selected === id) { $('.sidebar')?.classList.remove('open'); return; }
  disconnectConsole(); selected = id; diagnostic('inventory.select', {id});
  $('.sidebar')?.classList.remove('open');
  $('#mobile-toggle')?.setAttribute('aria-expanded', 'false');
  renderTree(); renderMain(); connectConsole();
}

function renderMain() {
  const root = $('#workspace');
  if (!root || !user) return;
  if (user.role === 'admin') {
    root.innerHTML = `<section class="admin-card"><div class="admin-icon">${icon(competition.running ? 'play' : 'lock')}</div><h1>Competition ${competition.running ? 'running' : 'stopped'}</h1><p>${competition.running ? 'Teams can use their machines.' : 'Teams are waiting for you to start.'}</p><button class="btn ${competition.running ? 'danger' : 'primary'}" id="toggle-competition">${icon(competition.running ? 'stop' : 'play')}${competition.running ? 'Stop competition' : 'Start competition'}</button><small>Stopping locks access. VMs keep running.</small><div class="organizer-setting"><label for="folder-group-by">Group VM folders by</label><select id="folder-group-by" aria-describedby="grouping-description"><option value="tags" ${vmGrouping() === 'tags' ? 'selected' : ''}>Tags</option><option value="pools" ${vmGrouping() === 'pools' ? 'selected' : ''}>Pools</option></select><p id="grouping-description">Applies to all teams. Pools appear as flat folders.</p></div></section>`;
    $('#toggle-competition').onclick = toggleCompetition;
    const grouping = $('#folder-group-by'), previous = vmGrouping();
    grouping.onchange = async () => {
      grouping.disabled = true;
      try {
        applyCompetition(await api('/admin/grouping', {folderGroupBy:grouping.value}));
        toast('VM folders updated for all teams.');
      } catch (error) {
        grouping.value = previous;
        toast(error.message, true);
      } finally { if (grouping.isConnected) grouping.disabled = false; }
    };
    return;
  }
  const vm = vms.find(item => item.id === selected);
  if (!vm) {
    const message = inventoryMessage() || (vms.length ? 'Select a virtual machine.' : 'No machines available.');
    root.innerHTML = `<div class="empty-workspace">${icon('terminal')}<p role="status">${esc(message)}</p>${inventoryFailures ? '<button class="btn" id="retry-inventory">Try again</button>' : ''}</div>`;
    $('#retry-inventory')?.addEventListener('click', () => refresh(true));
    return;
  }
  root.innerHTML = `<div class="vm-header"><div class="vm-title"><h1>${esc(vm.name)}</h1><span class="vm-state"><i class="dot ${esc(vm.status)}"></i><span id="vm-state-text">${esc(vm.status)}</span><span class="vm-id">VM ${vm.id}</span></span></div><div class="vm-actions">${['start','stop','reset'].map(action => `<button class="btn" data-action="${action}" ${(action === 'start' ? vm.status !== 'stopped' : vm.status !== 'running') || busy.has(vm.id) || inventoryState !== 'ready' ? 'disabled' : ''}>${icon(action === 'start' ? 'play' : action)}${action[0].toUpperCase() + action.slice(1)}</button>`).join('')}</div></div><section class="console-panel" id="console-panel"><div class="console-screen" id="console-screen">${consolePlaceholder(vm)}</div><footer class="console-footer"><span id="console-status">${demo ? 'Demo console · no live VM' : inventoryState === 'ready' ? 'Disconnected' : 'Awaiting VM status'}</span><details class="console-options"><summary>Console options ${icon('chevronDown')}</summary><div class="options-menu"><button id="reconnect" ${inventoryState === 'ready' ? '' : 'disabled'}>${icon('refresh')}Reconnect</button><button id="fullscreen">${icon('expand')}Fullscreen</button>${demo ? '' : `<button id="local-cursor" aria-pressed="${showLocalCursor}">${icon('cursor')}Local cursor <span aria-hidden="true">${showLocalCursor ? 'On' : 'Off'}</span></button>`}<button id="clipboard">${icon('clipboard')}Clipboard</button><button id="cad">${icon('keyboard')}Ctrl+Alt+Delete</button></div></details></footer></section>`;
  root.querySelectorAll('[data-action]').forEach(button => button.onclick = () => performAction(vm, button.dataset.action));
  $('#connect-console')?.addEventListener('click', connectConsole);
  $('#reconnect').onclick = () => { closeOptions(); connectConsole(); };
  $('#fullscreen').onclick = async () => {
    closeOptions();
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await $('#console-panel').requestFullscreen(); }
    catch { toast('Fullscreen is unavailable in this browser.', true); }
  };
  const cursorToggle = $('#local-cursor');
  if (cursorToggle) {
    const screen = $('#console-screen');
    screen.style.setProperty('--lockdown-local-cursor', showLocalCursor ? 'default' : 'none');
    cursorToggle.onclick = () => {
      showLocalCursor = !showLocalCursor;
      try { localStorage.setItem(LOCAL_CURSOR_KEY, showLocalCursor ? 'on' : 'off'); } catch {}
      screen.style.setProperty('--lockdown-local-cursor', showLocalCursor ? 'default' : 'none');
      cursorToggle.setAttribute('aria-pressed', String(showLocalCursor));
      cursorToggle.lastElementChild.textContent = showLocalCursor ? 'On' : 'Off';
    };
  }
  $('#clipboard').onclick = () => { closeOptions(); clipboard(); };
  $('#cad').onclick = () => {
    closeOptions();
    if (rfb) rfb.sendCtrlAltDel(); else toast(demo ? 'Keyboard shortcuts are unavailable in the demo.' : 'Connect to the console first.', true);
  };
}

function closeOptions() { $('.console-options')?.removeAttribute('open'); }
function consolePlaceholder(vm) {
  if (inventoryState !== 'ready') return `<div class="console-placeholder">${icon('terminal')}<p>Waiting for current VM status…</p></div>`;
  const running = vm.status === 'running';
  return `<div class="console-placeholder">${icon(running ? 'terminal' : 'moon')}<p>${running ? 'Console disconnected.' : vm.status === 'stopped' ? 'Machine is off.' : 'Machine is ' + esc(vm.status) + '.'}</p>${running ? '<button class="btn" id="connect-console">Connect</button>' : ''}</div>`;
}

async function enter() {
  expandedFolders.clear();
  resetInventory();
  feedConnected = !!demo; lastFeed = Date.now();
  restoreInventory();
  diagnostic('session.ready', {role:user.role,demo:!!demo,running:competition.running,revision:competition.revision});
  shell(); startLive(); await refresh();
}

function vmGrouping() { return competition.folderGroupBy === 'pools' ? 'pools' : 'tags'; }
function selectionKey() { return user ? `lockdown:selected-vm:${user.username}` : ''; }
function rememberVM(id) {
  try { localStorage.setItem(selectionKey(), String(id)); } catch {}
}
function rememberedVM() {
  try {
    const id = Number(localStorage.getItem(selectionKey()));
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch { return null; }
}

function clearSavedInventory() {
  try { sessionStorage.removeItem(INVENTORY_CACHE_KEY); } catch {}
}

function saveInventory(list) {
  if (demo || !list.length) { clearSavedInventory(); return; }
  try {
    const machines = list.map(({id,node,name,status,tags,pool}) => ({id,node,name,status,tags,pool}));
    sessionStorage.setItem(INVENTORY_CACHE_KEY, JSON.stringify({
      version:INVENTORY_CACHE_VERSION, user:user.username, session:user.expires, revision:competition.revision, time:Date.now(), machines
    }));
  } catch {}
}

function restoreInventory() {
  if (demo) return;
  try {
    const saved = JSON.parse(sessionStorage.getItem(INVENTORY_CACHE_KEY));
    if (user.role !== 'team' || !competition.running || saved?.version !== INVENTORY_CACHE_VERSION || saved?.user !== user.username ||
        saved.session !== user.expires || saved.revision !== competition.revision ||
        Date.now() - saved.time > INVENTORY_CACHE_AGE || !Array.isArray(saved.machines)) {
      clearSavedInventory();
      return;
    }
    vms = saved.machines.filter(vm => Number.isSafeInteger(vm.id) && vm.id > 0 && typeof vm.node === 'string');
    const remembered = rememberedVM();
    selected = vms.some(vm => vm.id === remembered) ? remembered : vms[0]?.id ?? null;
    diagnostic('inventory.restored', {count:vms.length,revision:competition.revision});
  } catch { clearSavedInventory(); }
}

function inventoryMessage() {
  if (!competition.running) return 'Waiting for competition to start.';
  if (inventoryFailures) return vms.length
    ? inventoryState === 'ready' ? 'Proxmox status update failed. Retrying…' : 'Showing saved machines. Retrying…'
    : 'Unable to load virtual machines. Retrying…';
  if (inventoryState === 'loading') return vms.length ? 'Showing saved machines. Refreshing…' : 'Loading virtual machines…';
  return inventoryState === 'unavailable' ? 'Unable to load virtual machines.' : '';
}

function showInventoryWarning(message) {
  const tree = $('#vm-tree');
  if (!tree) return;
  let warning = $('#inventory-warning');
  if (!message) { warning?.remove(); return; }
  if (!warning) {
    warning = document.createElement('p');
    warning.id = 'inventory-warning';
    warning.className = 'inventory-warning';
    warning.setAttribute('role', 'status');
    tree.before(warning);
  }
  if (warning.textContent !== message) warning.textContent = message;
}

function resetInventory() {
  clearTimeout(refreshTimer);
  const oldRequest = inventoryRequest;
  inventoryRequest = null;
  oldRequest?.abort();
  inventoryState = 'loading'; inventoryRetryAt = 0; inventoryFailures = 0;
  vms = []; selected = null; taskStates.clear(); busy.clear();
  disconnectConsole();
}

function scheduleRefresh(delay) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, delay);
}

async function refresh(force = false) {
  if (!user || inventoryRequest || (user.role === 'team' && !competition.running)) return;
  const wait = inventoryRetryAt - Date.now();
  if (!force && wait > 0) { scheduleRefresh(wait); return; }
  clearTimeout(refreshTimer);
  const requestUser = user, revision = competition.revision, started = performance.now();
  const request = new AbortController();
  const isCurrent = () => inventoryRequest === request && user === requestUser;
  inventoryRequest = request;
  try {
    if (requestUser.role === 'admin') {
      const overview = await api('/admin/overview', undefined, request.signal);
      if (isCurrent()) applyCompetition(overview.competition);
      return;
    }
    diagnostic('inventory.request', {revision,force,consecutiveFailures:inventoryFailures});
    const list = await api('/vms', undefined, request.signal);
    if (!isCurrent()) { diagnostic('inventory.discarded', {revision}); return; }
    if (!Array.isArray(list)) throw Object.assign(new Error('Invalid machine list.'), {status:502});
    saveInventory(list);
    const selectedId = selected ?? rememberedVM();
    const previous = inventoryState === 'ready' ? vms.find(vm => vm.id === selectedId)?.status : undefined;
    inventoryState = 'ready'; inventoryRetryAt = 0; inventoryFailures = 0;
    for (const vm of list) if (taskStates.has(vm.id)) vm.status = taskStates.get(vm.id);
    vms = list;
    diagnostic('inventory.ready', {count:vms.length,revision,elapsedMs:Math.round(performance.now() - started)});
    const active = vms.find(vm => vm.id === selectedId);
    if (!active) {
      selected = null;
      if (vms.length) selectVM(vms[0].id);
      else { disconnectConsole(); renderTree(); renderMain(); }
    } else {
      selected = selectedId;
      renderTree();
      if (active.status !== previous) { disconnectConsole(); renderMain(); connectConsole(); }
    }
  } catch (error) {
    if (!isCurrent()) return;
    if (error.status === 423) applyCompetition(error.competition || {...competition,running:false});
    else if (requestUser.role === 'team' &&
        (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500)) {
      inventoryFailures++;
      const retryMs = Math.min(5000 * 2 ** (inventoryFailures - 1), 30000);
      inventoryRetryAt = Date.now() + retryMs;
      diagnostic('inventory.retry', {
        revision,status:error.status,requestId:error.requestId,retryMs,visibleCount:vms.length,
        elapsedMs:Math.round(performance.now() - started)
      });
      renderTree();
      if (selected === null) renderMain();
    } else if (error.status !== 401) {
      if (requestUser.role === 'team') {
        resetInventory(); clearSavedInventory();
        inventoryState = 'unavailable'; renderTree();
      }
      showWorkspaceError(error.message);
    }
  } finally {
    if (isCurrent()) {
      inventoryRequest = null;
      scheduleRefresh(inventoryFailures ? Math.max(0, inventoryRetryAt - Date.now()) : 5000);
    }
  }
}

function showWorkspaceError(message) {
  if (!$('#workspace') || !user) return;
  disconnectConsole();
  $('#workspace').innerHTML = `<div class="empty-workspace">${icon('connection')}<p>${esc(message)}</p><button class="btn" id="retry-workspace">Try again</button></div>`;
  // Reset selection so a successful retry reconstructs the console.
  selected = null;
  $('#retry-workspace').onclick = () => refresh(true);
}

function startLive() {
  stopLive(false); lastFeed = Date.now();
  if (!demo) {
    const feed = new EventSource('/api/events');
    eventFeed = feed;
    feed.onopen = () => { if (eventFeed === feed) diagnostic('events.open'); };
    feed.onmessage = event => {
      if (eventFeed !== feed) return;
      let state;
      try { state = JSON.parse(event.data); } catch { diagnostic('events.invalid'); return; }
      const recovered = !feedConnected;
      lastFeed = Date.now(); feedConnected = true;
      if (recovered) diagnostic('events.ready', {running:state.running,revision:state.revision});
      applyCompetition(state);
      if (recovered && !rfb) connectConsole();
    };
    feed.onerror = () => {
      if (eventFeed !== feed) return;
      diagnostic('events.interrupted', {readyState:feed.readyState});
      feedConnected = false; updateLock();
    };
    feed.addEventListener('expired', () => { if (eventFeed === feed) signOut(false); });
  }
  healthTimer = setInterval(() => {
    if (demo) { feedConnected = true; applyCompetition(demo.state()); }
    else if (feedConnected && Date.now() - lastFeed > 5000) {
      diagnostic('events.stalled', {elapsedMs:Date.now() - lastFeed});
      feedConnected = false; updateLock();
    }
  }, 1000);
}
function stopLive(consoleToo = true) {
  eventFeed?.close(); eventFeed = null;
  clearTimeout(refreshTimer); clearInterval(healthTimer);
  if (consoleToo) disconnectConsole();
}
function applyCompetition(state) {
  if (Number.isInteger(state.revision) && state.revision < (competition.revision ?? 0)) return;
  if (Number.isInteger(state.folderRevision) && state.folderRevision < (competition.folderRevision ?? 0)) return;
  const groupingChanged = (competition.folderGroupBy || 'tags') !== (state.folderGroupBy || 'tags');
  const changed = competition.running !== state.running || competition.revision !== state.revision;
  competition = state;
  if (changed && user?.role === 'team') {
    diagnostic('competition.changed', {running:state.running,revision:state.revision});
    resetInventory(); clearSavedInventory();
    renderTree(); renderMain();
    if (state.running) refresh();
  } else if ((changed || groupingChanged) && user?.role === 'admin') renderMain();
  else if (groupingChanged && user?.role === 'team') renderTree();
  updateLock();
}
function updateLock() {
  let layer = $('#competition-lock');
  if (!user || user.role === 'admin') { layer?.remove(); return; }
  const lost = !demo && !feedConnected, locked = !competition.running || lost;
  $('.app-body')?.toggleAttribute('inert', locked);
  if (!locked) { layer?.remove(); return; }
  const reason = lost ? 'connection' : 'competition';
  if (layer?.dataset.reason === reason) return;
  disconnectConsole();
  if (!layer) { layer = document.createElement('div'); layer.id = 'competition-lock'; layer.className = 'competition-lock'; $('.portal').append(layer); }
  layer.dataset.reason = reason;
  layer.innerHTML = `<section class="waiting-card" role="alertdialog" aria-modal="true" aria-labelledby="waiting-title">${icon(lost ? 'connection' : 'lock')}<span>${esc(user.team)}</span><h1 id="waiting-title">${lost ? 'Reconnecting…' : 'Waiting for competition to start'}</h1><p>${lost ? 'Access resumes when the connection returns.' : 'This page will unlock automatically.'}</p></section>`;
  layer.insertAdjacentHTML('afterbegin', portalBackdrop(false));
}

async function signOut(call = true) {
  stopLive(false);
  diagnostic('session.ended', {explicit:call});
  user = null; resetInventory(); clearSavedInventory();
  let logoutUrl;
  try { if (call) ({logoutUrl} = await api('/logout', {})); } catch {}
  $('#modal-root').innerHTML = '';
  if (logoutUrl) window.location.assign(logoutUrl);
  else showLogin();
}

async function performAction(vm, action) {
  if (inventoryState !== 'ready' || busy.has(vm.id)) return;
  const actionUser = user, revision = competition.revision;
  const isCurrent = () => user === actionUser && competition.revision === revision && competition.running;
  const proceed = async close => {
    close?.();
    if (!isCurrent()) return;
    busy.add(vm.id);
    try {
      const task = await api(`/vms/${encodeURIComponent(vm.node)}/${vm.id}/${action}`, {});
      if (!isCurrent()) return;
      const status = action === 'start' ? 'starting' : action === 'stop' ? 'stopping' : 'restarting';
      taskStates.set(vm.id, status); vm.status = status;
      disconnectConsole(); renderTree(); renderMain();
      let done = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (!isCurrent()) break;
        const result = await api(`/tasks/${encodeURIComponent(task.node)}/${encodeURIComponent(task.task)}`);
        if (result.status === 'stopped') {
          if (result.exitstatus !== 'OK') throw new Error('Proxmox could not complete the operation.');
          done = true; break;
        }
      }
      if (!done && isCurrent()) toast('The operation is still in progress.');
    } catch (error) { if (isCurrent()) toast(error.message, true); }
    finally {
      if (isCurrent()) {
        busy.delete(vm.id); taskStates.delete(vm.id);
        // Force an update even when a failed operation left the state unchanged.
        const current = vms.find(item => item.id === vm.id);
        if (current) current.status = 'updating';
        await refresh(true);
      }
    }
  };
  if (action === 'start') return proceed();
  modal(`${action === 'stop' ? 'Stop' : 'Reset'} ${vm.name}?`, `<p>${action === 'stop' ? 'This immediately powers off the machine.' : 'This performs a hard reboot.'} Unsaved work may be lost.</p>`, `<button class="btn" id="cancel-action">Cancel</button><button class="btn danger" id="confirm-action">${action === 'stop' ? 'Stop' : 'Reset'}</button>`, close => {
    $('#cancel-action').onclick = close; $('#confirm-action').onclick = () => proceed(close);
  });
}

function disconnectConsole() {
  generation++; const previous = rfb; rfb = null; consolePending = false;
  previous?.disconnect(); lastGuestClipboard = '';
}
async function connectConsole() {
  const vm = vms.find(item => item.id === selected);
  if (!vm || vm.status !== 'running' || !competition.running || inventoryState !== 'ready' || consolePending || (!demo && !feedConnected)) return;
  disconnectConsole(); const attempt = generation, target = $('#console-screen');
  if (!target) return;
  if (demo) {
    target.innerHTML = `<div class="demo-terminal"><p class="terminal-note">Demo console · simulated output</p><pre>Ubuntu 24.04 LTS ${esc(vm.name)} tty1\n\n${esc(vm.name)} login: defender\n\nType help to view sample commands.\n</pre><div id="terminal-lines"></div><form id="terminal-form"><label for="terminal-input">defender@${esc(vm.name)}:~$</label><input id="terminal-input" autocomplete="off" spellcheck="false" aria-label="Demo terminal command"></form></div>`;
    $('#terminal-form').onsubmit = event => {
      event.preventDefault();
      const command = $('#terminal-input').value.trim();
      if (command === 'clear') $('#terminal-lines').innerHTML = '';
      else {
        const output = {help:'Sample commands: help, whoami, hostname, clear',whoami:'defender (demo)',hostname:vm.name};
        const line = document.createElement('pre');
        line.textContent = `defender@${vm.name}:~$ ${command}\n${output[command] || 'This is a demo. Type help.'}\n`;
        $('#terminal-lines').append(line);
      }
      $('#terminal-input').value = ''; target.scrollTop = target.scrollHeight;
    };
    return;
  }
  consolePending = true;
  diagnostic('console.opening', {id:vm.id});
  $('#console-status').textContent = 'Connecting…';
  try {
    const ticket = await api(`/console/${encodeURIComponent(vm.node)}/${vm.id}`, {});
    if (attempt !== generation || !competition.running || !feedConnected) return;
    target.innerHTML = '';
    const client = new RFB(target, `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${ticket.socket}`, {credentials:{password:ticket.password}});
    rfb = client; client.scaleViewport = true; client.resizeSession = false; client.background = '#080c13';
    client.addEventListener('connect', () => {
      if (rfb !== client) return;
      diagnostic('console.connected', {id:vm.id});
      $('#console-status').textContent = 'Connected';
    });
    client.addEventListener('disconnect', event => {
      if (rfb !== client) return;
      diagnostic('console.disconnected', {id:vm.id,clean:event.detail.clean});
      rfb = null; target.innerHTML = consolePlaceholder(vm);
      $('#console-status').textContent = 'Disconnected';
      $('#connect-console')?.addEventListener('click', connectConsole);
      if (!event.detail.clean) toast('Console disconnected. Choose Connect to retry.', true);
    });
    client.addEventListener('securityfailure', () => { if (rfb === client) toast('Console authentication failed.', true); });
    client.addEventListener('clipboard', event => { if (rfb === client) lastGuestClipboard = event.detail.text; });
  } catch (error) {
    if (attempt !== generation || !user) return;
    diagnostic('console.failed', {id:vm.id,status:error.status,requestId:error.requestId});
    $('#console-status').textContent = 'Disconnected';
    target.innerHTML = consolePlaceholder(vm);
    $('#connect-console')?.addEventListener('click', connectConsole);
    toast(error.message, true);
  } finally {
    if (attempt === generation) consolePending = false;
  }
}

function clipboard() {
  modal('Clipboard', `<p>Send text to the active field in the VM.</p><textarea id="clipboard-text" aria-label="Clipboard text" rows="6">${esc(lastGuestClipboard)}</textarea><div class="clipboard-meta"><span>Maximum ${CLIPBOARD_WORD_LIMIT} words</span><span id="clipboard-count">0 / ${CLIPBOARD_WORD_LIMIT} words</span></div>`, `<button class="btn" id="copy-text">Copy</button><button class="btn primary" id="send-text" ${rfb ? '' : 'disabled'}>Send to VM</button>`, close => {
    const textarea = $('#clipboard-text'), send = $('#send-text'), count = $('#clipboard-count');
    const updateCount = () => {
      const matches = [...textarea.value.matchAll(/\S+/gu)];
      if (matches.length > CLIPBOARD_WORD_LIMIT) {
        const last = matches[CLIPBOARD_WORD_LIMIT - 1];
        textarea.value = textarea.value.slice(0, last.index + last[0].length);
      }
      const words = textarea.value.trim() ? textarea.value.trim().split(/\s+/u).length : 0;
      count.textContent = `${words} / ${CLIPBOARD_WORD_LIMIT} words`;
      send.disabled = !rfb || words === 0;
    };
    textarea.addEventListener('input', updateCount); updateCount();
    $('#copy-text').onclick = async () => {
      try { await navigator.clipboard.writeText(textarea.value); toast('Copied.'); }
      catch { toast('Select the text and use your keyboard to copy.', true); }
    };
    $('#send-text').onclick = async () => {
      const client = rfb, text = textarea.value;
      if (!client || !text) return;
      close();
      try { await typeIntoVM(client, text); toast('Text sent to the VM.'); }
      catch (error) { toast(error.message, true); }
    };
  });
}

async function typeIntoVM(client, text) {
  const special = {'\n':0xff0d,'\t':0xff09,'\b':0xff08};
  client.focus({preventScroll:true});
  for (const character of text.replace(/\r\n?/g, '\n')) {
    if (rfb !== client) throw new Error('Console disconnected before the text finished.');
    const codePoint = character.codePointAt(0);
    const keysym = special[character] ?? (codePoint < 0x20 || codePoint === 0x7f ? null : codePoint <= 0xff ? codePoint : 0x01000000 | codePoint);
    if (keysym !== null) client.sendKey(keysym);
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}
function toggleCompetition() {
  const running = !competition.running;
  modal(running ? 'Start competition?' : 'Stop competition?', `<p>${running ? 'This unlocks access for all teams.' : 'This locks access for all teams and disconnects their consoles. VMs keep running.'}</p>`, `<button class="btn" id="cancel-toggle">Cancel</button><button class="btn ${running ? 'primary' : 'danger'}" id="confirm-toggle">${running ? 'Start' : 'Stop'}</button>`, close => {
    $('#cancel-toggle').onclick = close;
    $('#confirm-toggle').onclick = async () => {
      $('#confirm-toggle').disabled = true;
      try { const state = await api('/admin/competition', {running}); applyCompetition(state); close(); }
      catch (error) { toast(error.message, true); if ($('#confirm-toggle')) $('#confirm-toggle').disabled = false; }
    };
  });
}

window.addEventListener('storage', event => {
  if (!demo || event.key !== 'lockdown-demo-state') return;
  try { const state = JSON.parse(event.newValue); demo.running = state.running; demo.changed = state.changed; demo.folderGroupBy = state.folderGroupBy === 'pools' ? 'pools' : 'tags'; demo.folderRevision = state.folderRevision ?? 0; if (user) applyCompetition(state); } catch {}
});
document.addEventListener('click', event => { if (!event.target.closest('.console-options')) closeOptions(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape') closeOptions(); });
async function init() {
  try {
    const response = await portalFetch('/config');
    if (response.ok && response.headers.get('content-type')?.includes('application/json')) config = await response.json();
    else if (response.status === 404 || (response.ok && response.headers.get('content-type')?.includes('text/html'))) { demo = new Demo(); config = await demo.request('/config'); }
    else throw new Error('Competition control unavailable.');
  } catch {
    showStartupError('Unable to reach competition control.');
    return;
  }
  if (config.demo && !demo) demo = new Demo();
  let message = '';
  if (!demo) {
    const url = new URL(window.location.href);
    const ssoError = url.searchParams.get('sso');
    if (ssoError) {
      url.searchParams.delete('sso');
      history.replaceState(null, '', url);
      if (ssoError === 'expired') message = 'This sign-in request expired or started in another browser. Try signing in again.';
      if (ssoError === 'failed') message = 'Keycloak sign-in could not be completed. Try again or contact your organizer.';
    }
    try {
      const result = await api('/me');
      user = result.user; competition = result.competition;
      await enter();
      return;
    } catch (error) {
      if (error.status !== 401) {
        showStartupError('Unable to restore the portal session.');
        return;
      }
      clearSavedInventory();
    }
  }
  showLogin(message);
}
function showStartupError(message) {
  app.innerHTML = `<div class="startup-error"><p>${esc(message)}</p><button class="btn" id="retry-startup">Try again</button></div>`;
  $('#retry-startup').onclick = init;
}
init();
