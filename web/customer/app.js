import { t as tr, translateError, getLocale, initLanguageControls } from '/shared/i18n.js?v=20261228-unified-1';
import {
  $, esc, api, toast, fail, confirmAction, promptText, generatePassword,
  bytes, pct, duration, SignedOut, setUnauthorizedHandler,
} from '/shared/ui.js?v=20261219-1';
import { icon, osIcon, brandMark, applyBrand } from '/shared/icons.js?v=20261219-1';
import { netMap } from '/netmap.js?v=20261219-1';
import { signInSecondStep, renderSecurity } from '/shared/twofa.js?v=20261219-1';
import { prepareSignIn, resumeSso } from '/shared/signin.js?v=20261219-1';
import { renderPasskeys } from '/shared/passkeys.js?v=20261219-1';
import RFB from '/novnc/core/rfb.js';
import { renderCustomerPublications, clearPublicationViews } from '/shared/publications.js?v=20261219-1';

initLanguageControls();
const brandReady = applyBrand();
document.querySelectorAll('[data-brand-mark]').forEach((el) => { el.innerHTML = brandMark(32); });

setUnauthorizedHandler(() => showLogin());

const OS_NAMES = {
  l26: 'Linux', l24: 'Linux 2.4', win11: 'Windows 11 / 2022+', win10: 'Windows 10 / 2016–2019',
  win8: 'Windows 8 / 2012', win7: 'Windows 7 / 2008 R2', other: tr("Other"),
  debian: 'Debian', ubuntu: 'Ubuntu', centos: 'CentOS', alpine: 'Alpine', fedora: 'Fedora',
  archlinux: 'Arch Linux', rocky: 'Rocky Linux', almalinux: 'AlmaLinux', opensuse: 'openSUSE',
};

// ---------- state ----------------------------------------------------------
const state = {
  me: null,
  account: { canCreate: false },
  templates: null,       // loaded when the create form opens
  view: 'overview',      // 'overview' | 'server' | 'create' | 'vpn'
  vpnSummary: null,      // devices for the network map
  mapAnimated: false,    // the map draws itself in once per session
  vms: [],
  selected: null,        // vmid
  detail: null,
  tab: 'overview',
  timeframe: 'hour',
  busy: new Set(),       // vmids with a running task
  sshKeys: null,
  vpn: null,
  newDevice: null,
  resizeFrom: null,
  poll: null,
  tsTimer: null,
  updTimer: null,
};

const consoleScaleKey = 'pve-panel-console-scale';
let embeddedRfb;
let embeddedResizeObserver;
let closeLinuxSession;
let terminalSelection;
let terminalEligible = new Set();

function closeLinuxView() {
  terminalSelection = null;
  closeLinuxSession?.();
  closeLinuxSession = null;
}

function closeEmbeddedConsole() {
  embeddedResizeObserver?.disconnect();
  embeddedResizeObserver = null;
  if (embeddedRfb) {
    embeddedRfb.disconnect();
    embeddedRfb = null;
  }
}

function resetAccountState() {
  const restoreDialog = document.querySelector('#restore-dialog');
  if (restoreDialog?.open) restoreDialog.close('cancel');
  clearTimeout(state.bkTimer);
  state.bkTimer = null;
  state.backups = null;
  state.browse = null;
  clearPublicationViews();
  closeLinuxView();
  terminalEligible = new Set();
  closeEmbeddedConsole();
  clearInterval(state.poll);
  clearTimeout(state.tsTimer);
  clearTimeout(state.updTimer);
  state.me = null;
  state.account = { canCreate: false };
  state.templates = null;
  state.view = 'overview';
  state.vpnSummary = null;
  state.mapAnimated = false;
  state.vms = [];
  state.selected = null;
  state.detail = null;
  state.tab = 'overview';
  state.timeframe = 'hour';
  state.busy.clear();
  state.sshKeys = null;
  state.vpn = null;
  state.newDevice = null;
  state.resizeFrom = null;
  state.poll = null;
  state.tsTimer = null;
  state.updTimer = null;
}

function embeddedScaleMode() {
  return localStorage.getItem(consoleScaleKey) === 'fit' ? 'fit' : 'actual';
}

function applyEmbeddedScale() {
  if (!embeddedRfb) return;
  embeddedRfb.scaleViewport = $('#embedded-scale').value === 'fit';
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
}

function setEmbeddedControlsEnabled(enabled) {
  for (const id of ['embedded-scale', 'embedded-cad', 'embedded-paste', 'embedded-fullscreen']) {
    const control = $(`#${id}`);
    if (control) control.disabled = !enabled;
  }
}

async function connectEmbeddedConsole(vmid) {
  const screen = $('#embedded-screen');
  const status = $('#embedded-console-status');
  if (!screen || !status) return;
  try {
    const data = await api(`/api/vms/${vmid}/console`, { method: 'POST' });
    if (state.tab !== 'console' || state.selected !== vmid || !document.contains(screen)) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    embeddedRfb = new RFB(screen, `${proto}://${location.host}/api/console/${data.session}`, {
      credentials: { password: data.password },
    });
    embeddedRfb.resizeSession = false;
    applyEmbeddedScale();
    embeddedRfb.addEventListener('connect', () => {
      status.textContent = data.name || tr("Server {0}", {0: vmid});
      status.closest('.embedded-console-status')?.classList.add('running');
      setEmbeddedControlsEnabled(true);
      embeddedRfb.focus();
    });
    embeddedRfb.addEventListener('disconnect', (event) => {
      status.textContent = event.detail.clean ? tr("Disconnected") : tr("Connection lost");
      status.closest('.embedded-console-status')?.classList.remove('running');
      setEmbeddedControlsEnabled(false);
    });
    embeddedRfb.addEventListener('credentialsrequired', () => embeddedRfb?.sendCredentials({ password: data.password }));
    embeddedResizeObserver = new ResizeObserver(() => {
      if (embeddedRfb?.scaleViewport) window.dispatchEvent(new Event('resize'));
    });
    embeddedResizeObserver.observe($('#embedded-console'));
  } catch (err) {
    status.textContent = err.message;
  }
}

// ---------- sign-in --------------------------------------------------------
function resetLogin() {
  const box = $('#login-2fa');
  box.hidden = true;
  box.innerHTML = '';
  $('#login-form').hidden = false;
  $('#login-form [name=email]').focus();
}

const signInReady = prepareSignIn($('#login-form'), {
  onSignedIn: (me) => { resetLogin(); startApp(me); },
});

async function showLogin() {
  resetAccountState();
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
  resetLogin();
  await signInReady;
  resumeSso({
    form: $('#login-form'),
    box: $('#login-2fa'),
    errorEl: $('#login-error'),
    onSignedIn: (me) => { resetLogin(); startApp(me); },
    onRestart: resetLogin,
  });
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const err = $('#login-error');
  err.textContent = '';
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const email = form.email.value;
    const r = await api('/api/auth/login', {
      method: 'POST',
      body: { email, password: form.password.value },
    });
    form.reset();
    if (r.twoFactor) {
      // Password was right; now the code (or the forced 2FA setup)
      form.hidden = true;
      const box = $('#login-2fa');
      box.hidden = false;
      signInSecondStep(box, {
        stage: r.twoFactor,
        email,
        onSignedIn: (me) => { resetLogin(); startApp(me); },
        onRestart: resetLogin,
      });
    } else {
      startApp(r);
    }
  } catch (ex) {
    err.textContent = ex.message;
  } finally {
    button.disabled = false;
  }
});

$('#logout').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  history.replaceState(null, '', location.pathname); // next sign-in starts on the overview
  showLogin();
});

// ---------- server list ----------------------------------------------------
async function loadList() {
  const account = state.me;
  const vms = await api('/api/vms');
  if (account !== state.me) return;
  state.vms = vms;
  if (state.account.linuxTerminal) {
    const result = await api('/api/terminal/eligible').catch(() => null);
    if (account !== state.me) return;
    if (result) terminalEligible = new Set(result.vmids);
    if (terminalSelection && result) {
      const selected = state.vms.find((vm) => vm.vmid === terminalSelection);
      if (!terminalEligible.has(terminalSelection) || selected?.status !== 'running') {
        closeLinuxView();
        openHome();
      }
    }
  }
  renderList();
}

const STATE_TEXT = { creating: tr("Setting up…"), deleting: tr("Deleting…"), restoring: tr("Restoring backup…"), failed: tr("Setup failed") };

/** 'running' | 'stopped' | 'busy' | 'failed' — drives colours everywhere. */
function statusOf(vm) {
  if (vm.state === 'failed') return 'failed';
  if (vm.state !== 'ready' || state.busy.has(vm.vmid)) return 'busy';
  return vm.status === 'running' ? 'running' : 'stopped';
}
const statusWord = (vm) => (vm.restoreJob && vm.state === 'failed' ? tr("Restore failed") : STATE_TEXT[vm.state])
  ?? (state.busy.has(vm.vmid) ? tr("Working…") : vm.status === 'running' ? tr("Running") : tr("Stopped"));

function renderList() {
  $('#rack-actions').innerHTML = [
    `<button class="nav-item" id="nav-overview" aria-current="${state.view === 'overview'}">${icon('overview')}<span>${tr("Overview")}</span></button>`,
    state.account.canCreate
      ? `<button class="nav-item" id="new-server" aria-current="${state.view === 'create'}">${icon('plus')}<span>${tr("New server")}</span></button>` : '',
    state.account.vpn?.enabled
      ? `<button class="nav-item" id="vpn-access" aria-current="${state.view === 'vpn'}">${icon('shield')}<span>${tr("VPN access")}</span></button>` : '',
  ].join('');

  $('#vm-count').textContent = state.vms.length ? String(state.vms.length) : '';
  $('#vm-list').innerHTML = state.vms.length ? state.vms.map((vm) => `
      <li>
        <button class="unit" data-vmid="${vm.vmid}" aria-current="${state.view === 'server' && vm.vmid === state.selected}">
          <span class="unit-glyph status-${statusOf(vm)}">${osIcon(vm.os, 18)}<i class="led"></i></span>
          <span class="unit-text">
            <span class="unit-name">${esc(vm.name)}</span>
            <span class="unit-meta">${esc(statusWord(vm))}</span>
          </span>
        </button>
      </li>`).join('')
    : `<li class="side-empty">${tr("No servers yet")}</li>`;
}

$('#vm-list').addEventListener('click', (e) => {
  const btn = e.target.closest('.unit');
  if (btn) select(Number(btn.dataset.vmid));
});

// ---------- overview ---------------------------------------------------------
async function openHome() {
  closeEmbeddedConsole();
  state.view = 'overview';
  state.selected = null;
  history.replaceState(null, '', location.pathname);
  renderList();
  renderHome();
  if (state.account.vpn?.enabled) {
    try {
      state.vpnSummary = await api('/api/vpn');
      if (state.view === 'overview') renderMap(false);
    } catch { /* the map simply shows no device count */ }
  }
}

function renderMap(animate) {
  const holder = $('#netmap-holder');
  if (!holder) return;
  holder.innerHTML = netMap({
    vms: state.vms,
    network: state.account.network,
    vpn: state.account.vpn?.enabled ? { enabled: true, devices: state.vpnSummary?.devices ?? [] } : null,
    busy: state.busy,
    animate,
  });
  // On narrow screens the map scrolls sideways; start centred on the hub.
  const card = holder.parentElement;
  if (card.scrollWidth > card.clientWidth) card.scrollLeft = (card.scrollWidth - card.clientWidth) / 2;
}

function serverRow(vm) {
  const st = statusOf(vm);
  const memShare = vm.maxmem ? vm.mem / vm.maxmem : 0;
  const ready = vm.state === 'ready' && vm.status === 'running';
  const facts = [
    vm.os === 'windows' ? 'Windows' : vm.os === 'linux' ? 'Linux' : null,
    vm.cores ? `${vm.cores} ${vm.cores === 1 ? tr('core') : tr('cores')}` : null,
    vm.maxmem ? tr("{0} memory", {0: bytes(vm.maxmem)}) : null,
    vm.maxdisk ? tr("{0} disk", {0: bytes(vm.maxdisk)}) : null,
  ].filter(Boolean).join(', ');
  return `
    <li>
      <button class="server-row" data-vmid="${vm.vmid}">
        <span class="os-tile os-${vm.os ?? 'other'}">${osIcon(vm.os, 22)}</span>
        <span class="row-main">
          <span class="row-name">${esc(vm.name)}</span>
          <span class="row-facts">${esc(facts || (vm.type === 'lxc' ? tr("Container") : tr("Virtual machine")))} ${expiryBadge(vm.expiry)}</span>
        </span>
        <span class="pill pill-${st}">${esc(statusWord(vm))}</span>
        <span class="row-load" ${ready ? '' : 'hidden'}>
          <span class="load"><span class="load-label">CPU</span><span class="meter"><i style="width:${Math.min(100, (vm.cpu ?? 0) * 100)}%"></i></span><span class="load-val">${pct(vm.cpu)}</span></span>
          <span class="load"><span class="load-label">${tr("Memory")}</span><span class="meter"><i style="width:${Math.min(100, memShare * 100)}%"></i></span><span class="load-val">${pct(memShare)}</span></span>
        </span>
      </button>
    </li>`;
}

function renderHome() {
  const running = state.vms.filter((v) => v.state === 'ready' && v.status === 'running').length;
  const n = state.vms.length;
  const lede = n
    ? tr(n === 1 ? 'One server, {0} running.' : '{1} servers, {0} running.', {0: running, 1: n})
    : state.account.canCreate
      ? tr("You have no servers yet. Create your first one; it is ready to use in a few minutes.")
      : tr("You have no servers yet. When your provider adds one to your account, it appears here.");

  $('#detail').innerHTML = `
    <div class="page">
      <header class="page-head">
        <div>
          <h1>${tr("Overview")}</h1>
          <p class="lede">${lede}</p>
        </div>
        ${state.account.canCreate ? `<button class="btn primary" data-open-create>${icon('plus')}<span>${tr("New server")}</span></button>` : ''}
      </header>
      <section class="map-card" aria-label="${tr("Network map")}">
        <div id="netmap-holder"></div>
        ${state.account.network ? `<p class="map-note">${tr("Servers in your private network reach the internet and each other. Other customers and internal networks are blocked.")}</p>` : ''}
      </section>
      ${n ? `
        <section class="server-list">
          <h2 class="h2">${icon("server",{size:18,cls:"head-icon"})}${tr("Servers")}</h2>
          <ul class="rows">${state.vms.map(serverRow).join('')}</ul>
        </section>` : ''}
    </div>`;

  const animate = !state.mapAnimated;
  state.mapAnimated = true;
  renderMap(animate);
}

async function select(vmid) {
  closeLinuxView();
  closeEmbeddedConsole();
  if (!state.vms.some((v) => v.vmid === vmid)) return openHome();
  state.view = 'server';
  state.selected = vmid;
  state.tab = 'overview';
  renderList();
  history.replaceState(null, '', `#${vmid}`);
  await loadDetail();
}

// ---------- detail ---------------------------------------------------------
async function loadDetail() {
  if (!state.selected || state.view !== 'server') return;
  const listed = state.vms.find((v) => v.vmid === state.selected);
  if (listed && listed.state !== 'ready') {
    state.detail = null;
    renderPending(listed);
    return;
  }
  try {
    state.detail = await api(`/api/vms/${state.selected}`);
    renderDetail();
  } catch (err) { fail(err); }
}

const crumbs = () => `
  <nav class="crumbs" aria-label="${tr("Breadcrumb")}">
    <button class="link-btn" data-open="overview">${icon('back', { size: 16 })}<span>${tr("Overview")}</span></button>
  </nav>`;

function renderPending(vm) {
  const st = statusOf(vm);
  const restore = vm.restoreJob;
  const body = restore ? (restore.state === 'failed'
    ? `<div class="notice warn"><p><strong>${tr("The last restore failed:")}</strong> ${esc(restore.error ?? '')}</p><p>${tr("Contact your provider to review and recover the server.")}</p></div>`
    : `<div class="notice backup-progress"><p class="progress-step"><span class="spinner" aria-hidden="true"></span>${esc(tr("Restoring: {0}", {0: translateError(restore.step ?? 'starting')}))}…</p></div>`) : {
    creating: `
      ${vm.progress ? `<p class="progress-step"><span class="spinner" aria-hidden="true"></span>${esc(vm.progress)}…</p>` : ''}
      <p>${tr("Your server is being set up. Linux servers are usually ready in a few minutes; Windows servers take 10 to 20 minutes because Windows finishes its own setup first. This page updates by itself.")}</p>
      <p class="muted">${tr("When it's ready you can sign in with the user and password or SSH key you chose.")}</p>`,
    deleting: `<p class="progress-step"><span class="spinner" aria-hidden="true"></span>${tr("Deleting the server and its disks…")}</p>`,
    failed: `
      <p>${tr("Setting up this server didn't work.")}</p>
      ${vm.error ? `<p class="error-box">${esc(translateError(vm.error))}</p>` : ''}
      <p class="muted">${vm.reinstallable && state.account.canCreate
        ? tr("Reinstall it to try again, remove it, or contact support if it keeps happening.")
        : tr("Remove it and try again, or contact support if it keeps happening.")}</p>
      <div class="row">
        ${vm.reinstallable && state.account.canCreate ? `<button class="btn" data-reinstall>${icon('restart')}<span>${tr("Reinstall")}</span></button>` : ''}
        ${vm.deletable ? `<button class="btn danger" data-delete-server>${icon('trash')}<span>${tr("Remove server")}</span></button>` : ''}
      </div>`,
  }[vm.state];
  $('#detail').innerHTML = `
    <div class="page">
      ${crumbs()}
      <header class="server-head">
        <span class="os-tile os-${vm.os ?? 'other'} big">${osIcon(vm.os, 28)}</span>
        <div class="server-title">
          <h1>${esc(vm.name)}</h1>
          <p class="state-line"><span class="pill pill-${st}">${esc(statusWord(vm))}</span></p>
        </div>
      </header>
      <div class="pending">${body}</div>
    </div>`;
}

function renderDetail() {
  closeEmbeddedConsole();
  const vm = state.detail;
  const busy = state.busy.has(vm.vmid);
  const running = vm.status === 'running';
  const st = busy ? 'busy' : running ? 'running' : 'stopped';
  const statusText = busy ? tr("Working…") : running ? tr("Running for {0}", {0: duration(vm.uptime)}) : tr("Stopped");
  const facts = [
    OS_NAMES[vm.os] ?? null,
    vm.cores ? `${vm.cores} ${vm.cores === 1 ? tr('core') : tr('cores')}` : null,
    vm.memoryMb ? tr("{0} memory", {0: bytes(vm.memoryMb * 1024 * 1024)}) : null,
  ].filter(Boolean).join(', ');
  const tabs = [['overview', tr("Overview"), 'chart'], ['snapshots', tr("Snapshots"), 'camera'], ['console', tr("Console"), 'terminal']];
  if (vm.osFamily === 'linux' && terminalEligible.has(vm.vmid)) {
    tabs.push(['linux-terminal', tr("Linux terminal"), 'terminal']);
  } else if (state.tab === 'linux-terminal') {
    state.tab = 'overview';
  }
  if (vm.osFamily === 'linux' && vm.type !== 'lxc') tabs.push(['ssh', tr("SSH access"), 'key']);
  tabs.push(['publications', tr('Domains and websites'), 'link']);
  if (state.account.tailscale && vm.type !== 'lxc') tabs.push(['remote', tr("Remote access"), 'link']);
  if (vm.osFamily === 'windows') tabs.push(['updates', tr("Updates"), 'download']);
  if (state.account.backups) tabs.push(['backups', tr('Backups'), 'archive']);

  $('#detail').innerHTML = `
    <div class="page${state.tab === 'console' ? ' page-console' : ''}">
      ${crumbs()}
      <header class="server-head">
        <span class="os-tile os-${vm.osFamily ?? 'other'} big">${osIcon(vm.osFamily, 28)}</span>
        <div class="server-title">
          <h1>${esc(vm.name)}</h1>
          <p class="state-line"><span class="pill pill-${st}">${statusText}</span><span class="muted">${esc(facts)}</span></p>
        </div>
        <div class="power" role="group" aria-label="${tr("Power")}">
          <button class="btn primary" data-power="start" ${running || busy || vm.expiry?.expired ? 'disabled' : ''}>${icon('play')}<span>${tr("Start")}</span></button>
          <button class="btn" id="open-console" ${!running ? 'disabled' : ''}>${icon('terminal')}<span>${tr("Console")}</span></button>
          <button class="btn" data-power="shutdown" ${!running || busy ? 'disabled' : ''}>${icon('power')}<span>${tr("Shut down")}</span></button>
          <button class="btn" data-power="reboot" ${!running || busy ? 'disabled' : ''}>${icon('restart')}<span>${tr("Restart")}</span></button>
          <button class="btn danger" data-power="stop" ${!running || busy ? 'disabled' : ''}>${icon('stop')}<span>${tr("Force stop")}</span></button>
        </div>
      </header>
      ${expiryBanner(vm)}

      <div class="tabs" role="tablist">
        ${tabs.map(([id, label, ic]) => `
          <button class="tab" role="tab" data-tab="${id}" aria-selected="${state.tab === id}">${icon(ic, { size: 16 })}<span>${label}</span></button>`).join('')}
      </div>
      <section id="tab-body"></section>
    </div>`;

  renderTab();
}

function renderTab() {
  clearPublicationViews();
  closeEmbeddedConsole();
  closeLinuxView();
  const body = $('#tab-body');
  if (state.tab === 'overview') renderOverview(body);
  if (state.tab === 'snapshots') renderSnapshots(body);
  if (state.tab === 'console') renderConsole(body);
  if (state.tab === 'linux-terminal') renderLinuxTerminal(body, state.detail);
  if (state.tab === 'remote') renderRemote(body);
  if (state.tab === 'updates') renderUpdates(body);
  if (state.tab === 'backups') { state.browse = null; renderBackups(body); }
  if (state.tab === 'ssh') renderSshAccess(body);
  if (state.tab === 'publications') renderCustomerPublications(body, state.selected);
}

async function accountSshKeys(refresh = false) {
  if (refresh || !state.sshKeys) state.sshKeys = await api('/api/account/ssh-keys');
  return state.sshKeys;
}

async function renderSshAccess(body) {
  const vmid = state.selected;
  body.innerHTML = `<p class="muted">${tr("Loading SSH access…")}</p>`;
  try {
    const [access, keys] = await Promise.all([
      api(`/api/vms/${vmid}/ssh-access`), accountSshKeys(),
    ]);
    if (!body.isConnected || vmid !== state.selected || state.tab !== 'ssh') return;
    if (!access.enabled) {
      body.innerHTML = `<div class="empty"><h2>${tr("SSH key management is not enabled")}</h2>
        <p class="muted">${tr("Ask your provider to configure the Linux login user for this server.")}</p></div>`;
      return;
    }
    const installed = new Set(access.installedKeyIds);
    const endpoint = access.publicEndpoint;
    const command = endpoint ? `ssh -p ${endpoint.port} ${access.user}@${endpoint.host}` : null;
    body.innerHTML = `
      <div class="section-head"><div><h2 class="h2" style="margin:0">${tr("SSH access")}</h2>
        <p class="muted">${tr("Managed login user:")} <span class="mono">${esc(access.user)}</span></p></div></div>
      ${command ? `<section class="security-card ssh-password-card public-ssh-card">
        <div><h3>${tr("Public SSH access")}</h3><code class="mono">${esc(command)}</code></div>
        <button class="btn" type="button" data-copy-ssh-public="${esc(command)}">${tr("Copy command")}</button>
      </section>` : ''}
      <div class="security-card ssh-password-card">
        <div><h3>${tr("Password access")}</h3><p class="muted">${access.passwordDisabled
          ? tr("Password sign-in is disabled for this user.")
          : tr("Password sign-in is currently allowed for this user.")}</p></div>
        <button class="btn ${access.passwordDisabled ? '' : 'danger'}" data-ssh-password="${access.passwordDisabled ? 'enable' : 'disable'}">
          ${access.passwordDisabled ? tr("Enable password") : tr("Disable password")}</button>
      </div>
      <h3>${tr("Your keys on this server")}</h3>
      ${keys.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>${tr("Name")}</th><th>${tr("Fingerprint")}</th><th>${tr("Status")}</th><th></th></tr></thead><tbody>
        ${keys.map((key) => `<tr><td>${esc(key.name)}</td><td class="mono small">${esc(key.fingerprint)}</td>
          <td>${installed.has(key.id) ? `<span class="pill pill-running">${tr("Installed")}</span>` : `<span class="pill">${tr("Not installed")}</span>`}</td>
          <td class="actions"><button class="btn ${installed.has(key.id) ? 'danger' : ''}" data-ssh-key="${key.id}" data-action="${installed.has(key.id) ? 'remove' : 'install'}">
            ${installed.has(key.id) ? tr("Remove") : tr("Install")}</button></td></tr>`).join('')}
        </tbody></table></div>` : `<div class="empty"><p>${tr("You have no SSH keys yet.")}</p>
          <button class="btn" data-open-account-keys>${tr("Add a key in Account")}</button></div>`}
      <p class="muted small">${tr("Keep an existing session or the web console open while changing authentication.")}</p>`;
  } catch (err) { body.innerHTML = ''; fail(err); }
}

const USAGE_PERIODS = {
  hour: ['1 hour', 'Usage in the last hour', '1 hour ago'],
  day: ['1 day', 'Usage in the last day', '1 day ago'],
  week: ['1 week', 'Usage in the last week', '1 week ago'],
  month: ['1 month', 'Usage in the last month', '1 month ago'],
};

// Consider only guest interface addresses. An address used by NAT or a proxy is
// not visible through the guest agent and must not be inferred from panel settings.
function isPublicGuestIp(ip) {
  if (ip.includes(':')) {
    return /^[23][\da-f]{3}:/i.test(ip) && !/^2001:(?:0?[0-9a-f]{1,2}:|db8:)|^2002:|^3fff:/i.test(ip);
  }
  const octets = ip.split('.');
  if (octets.length !== 4 || octets.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const [a, b, c] = octets.map(Number);
  return a > 0 && a < 224 && ![10, 127].includes(a)
    && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254)
    && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    && !(a === 203 && b === 0 && c === 113);
}

function renderOverview(body) {
  const vm = state.detail;
  const ips = vm.ips ?? [];
  const addresses = (list, fallback = '—') => list.length
    ? list.map((ip) => `<div class="mono">${esc(ip)}</div>`).join('')
    : `<span class="muted">${tr(fallback)}</span>`;
  const disk = vm.maxdisk ?? (vm.diskGb ? vm.diskGb * 2 ** 30 : null);

  body.innerHTML = `
    <div class="overview-facts">
      <section class="overview-card">
        <h3>${tr("Hardware configuration")}</h3>
        <dl>
          <div><dt>${specIcon("cpu")}${tr("Processor")}</dt><dd>${vm.cores == null ? '—' : tr(vm.cores === 1 ? "{0} core" : "{0} cores", {0: vm.cores})}</dd></div>
          <div><dt>${specIcon("memory")}${tr("Memory")}</dt><dd>${vm.memoryMb ? bytes(vm.memoryMb * 2 ** 20) : bytes(vm.maxmem)}</dd></div>
          <div><dt>${specIcon("disk")}${tr("Disk")}</dt><dd>${disk ? tr("{0} allocated", {0: bytes(disk)}) : '—'} · <span class="muted">${tr("Usage unavailable")}</span></dd></div>
          <div><dt>${specIcon(vm.osFamily === 'windows' ? 'windows' : 'linux')}${tr("Operating system")}</dt><dd>${esc(OS_NAMES[vm.os] ?? vm.os ?? '—')}</dd></div>
        </dl>
      </section>
      <section class="overview-card">
        <h3>${tr("General information")}</h3>
        <dl>
          <div><dt>${tr("Server ID")}</dt><dd class="mono">${vm.vmid}</dd></div>
          <div><dt>IPv4</dt><dd>${addresses(ips.filter((ip) => !ip.includes(':')))}</dd></div>
          <div><dt>IPv6</dt><dd>${addresses(ips.filter((ip) => ip.includes(':')))}</dd></div>
          <div><dt>${tr("Public IP")}</dt><dd>${addresses(ips.filter(isPublicGuestIp), vm.ips ? "Not detected" : "Unavailable")}</dd></div>
        </dl>
        ${vm.ips == null && vm.type === 'qemu' && vm.status === 'running'
          ? `<p class="muted small">${tr("Install the QEMU guest agent to show addresses")}</p>` : ''}
      </section>
    </div>
    ${vm.pendingSize ? `
      <div class="notice warn size-pending">
        <p><strong>${tr("Size change waiting for a restart:")}</strong> ${tr("{0} {1}, {2} memory. It takes effect when the server is restarted from this panel; a restart inside the server isn't enough.", {0: esc(vm.pendingSize.cores), 1: vm.pendingSize.cores === 1 ? tr('core') : tr('cores'), 2: esc(bytes(vm.pendingSize.memoryMb * 1024 * 1024))})}</p>
        <button class="btn" data-power="reboot">${icon('restart')}<span>${tr("Restart now")}</span></button>
      </div>` : ''}
    ${vm.resizable && state.account.canCreate ? `
      <div class="row size-row"><button class="btn" data-resize>${icon('server')}<span>${tr("Change size…")}</span></button></div>` : ''}

    <div class="section-head">
      <h2>${icon("chart",{size:18,cls:"head-icon"})}${tr(USAGE_PERIODS[state.timeframe][1])}</h2>
      <div class="segmented" role="group" aria-label="${tr("Time range")}">
        ${Object.entries(USAGE_PERIODS).map(([tf, [label]]) =>
          `<button data-tf="${tf}" aria-pressed="${state.timeframe === tf}">${tr(label)}</button>`).join('')}
      </div>
    </div>
    <div class="charts" id="charts"><p class="muted">${tr("Loading graphs…")}</p></div>
    ${vm.reinstallable && state.account.canCreate ? `
      <div class="danger-zone">
        <div>
          <h2>${tr("Reinstall")}</h2>
          <p class="muted">${tr("Start fresh with a new copy of an image. Everything on the server is erased, snapshots too; name, size and network address stay.")}</p>
        </div>
        <button class="btn danger" data-reinstall>${icon('restart')}<span>${tr("Reinstall…")}</span></button>
      </div>` : ''}
    ${vm.deletable ? `
      <div class="danger-zone">
        <div>
          <h2>${tr("Delete server")}</h2>
          <p class="muted">${tr("Permanently deletes the server, its disks and snapshots. {0}", {0: vm.status === 'running'
            ? tr("Shut it down first.") : tr("This cannot be undone.")})}</p>
        </div>
        <button class="btn danger" data-delete-server ${vm.status === 'running' ? 'disabled' : ''}>${icon('trash')}<span>${tr("Delete server")}</span></button>
      </div>` : ''}`;

  loadCharts();
}

async function loadCharts() {
  const vmid = state.selected;
  const timeframe = state.timeframe;
  const el = $('#charts');
  const isCurrent = () => vmid === state.selected && state.tab === 'overview'
    && timeframe === state.timeframe && el?.isConnected;
  try {
    const points = await api(`/api/vms/${vmid}/rrd?timeframe=${timeframe}`);
    if (!isCurrent()) return;
    const vm = state.detail;
    const lastSample = (key) => points.findLast((sample) => Number.isFinite(sample[key]));
    const cpu = lastSample('cpu')?.cpu;
    const memory = lastSample('mem');
    const maxmem = memory?.maxmem || vm.maxmem;
    const rate = (key) => {
      const value = lastSample(key)?.[key];
      return value == null ? '—' : tr("{0}/s", {0: bytes(value)});
    };
    const rangeStart = tr(USAGE_PERIODS[timeframe][2]);

    el.innerHTML = `
      ${chart('CPU', cpu == null ? '—' : pct(cpu), vm.cores == null ? ''
        : tr(vm.cores === 1 ? "of {0} core" : "of {0} cores", {0: vm.cores}),
        [points.map((p) => p.cpu)], 1, rangeStart)}
      ${chart(tr("Memory"), memory && maxmem ? pct(memory.mem / maxmem) : '—',
        memory && maxmem ? tr("{0} of {1}", {0: bytes(memory.mem), 1: bytes(maxmem)}) : '',
        [points.map((p) => p.mem)], maxmem || null, rangeStart)}
      ${chart(tr("Network"), rate('netin'), tr("incoming · {0} outgoing", {0: rate('netout')}),
        [points.map((p) => p.netin), points.map((p) => p.netout)], null, rangeStart,
        [tr("Incoming"), tr("Outgoing")])}`;
  } catch (err) {
    if (isCurrent()) {
      el.innerHTML = `<p class="muted">${tr("Usage unavailable")}</p>`;
      fail(err);
    }
  }
}

/** OS tile for an image choice: Windows, Linux, or a container. */
const imageIcon = (t) => {
  const os = t.setup === 'windows' ? 'windows' : 'linux';
  return `<span class="os-tile choice-ico os-${os}">${t.kind === 'container' ? icon('layers', { size: 18 }) : osIcon(os, 18)}</span>`;
};

/** A small tinted icon tile in front of a fact (server page). */
const specIcon = (name) => `<span class="spec-ico">${icon(name, { size: 18 })}</span>`;

/** Minimal dependency-free SVG area/line chart. */
function chart(title, current, context, series, fixedMax, rangeStart, legend) {
  const W = 300, H = 90;
  const all = series.flat().filter((v) => v != null);
  const max = fixedMax ?? Math.max(1, ...all) * 1.1;
  const colors = ['var(--chart-a)', 'var(--chart-b)'];
  const gid = `g${Math.random().toString(36).slice(2, 8)}`;
  const defs = `<defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="var(--chart-a)" stop-opacity="0.24"/><stop offset="1" stop-color="var(--chart-a)" stop-opacity="0.02"/></linearGradient></defs>`;

  const paths = series.map((values, i) => {
    const segments = [];
    let segment = [];
    values.forEach((value, index) => {
      if (!Number.isFinite(value)) {
        if (segment.length) segments.push(segment);
        segment = [];
        return;
      }
      const x = index / Math.max(1, values.length - 1) * W;
      const y = H - Math.min(1, Math.max(0, value / max)) * (H - 4) - 2;
      segment.push([x.toFixed(1), y.toFixed(1)]);
    });
    if (segment.length) segments.push(segment);

    return segments.map((samples) => {
      const [firstX, firstY] = samples[0];
      if (samples.length === 1) return `<circle cx="${firstX}" cy="${firstY}" r="2" fill="${colors[i]}"/>`;
      const line = 'M' + samples.join('L');
      const lastX = samples.at(-1)[0];
      const area = i === 0 ? `<path d="${line}L${lastX},${H}L${firstX},${H}Z" fill="url(#${gid})"/>` : '';
      return `${area}<path d="${line}" fill="none" stroke="${colors[i]}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
    }).join('');
  }).join('');

  return `
    <figure class="chart" style="margin:0">
      <h3>${esc(title)}</h3>
      <p class="chart-current">${esc(current)}</p>
      <p class="chart-context muted">${esc(context)}</p>
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${tr("{4} over time", {4: esc(title)})}">${defs}<path d="M0 1H${W} M0 ${H / 2}H${W} M0 ${H - 2}H${W}" stroke="var(--line)" vector-effect="non-scaling-stroke"/>${paths}</svg>
      <figcaption class="chart-axis"><span>${esc(rangeStart)}</span><span>${tr("Now")}</span></figcaption>
      ${legend ? `<div class="legend">${legend.map((l, i) => `<span><i style="background:${colors[i]}"></i>${esc(l)}</span>`).join('')}</div>` : ''}
    </figure>`;
}

async function renderSnapshots(body) {
  body.innerHTML = `<p class="muted">${tr("Loading snapshots…")}</p>`;
  const vmid = state.selected;
  let snaps;
  try { snaps = await api(`/api/vms/${vmid}/snapshots`); } catch (err) { return fail(err); }
  if (vmid !== state.selected || state.tab !== 'snapshots') return;

  const busy = state.busy.has(vmid);
  const canRam = state.detail.type === 'qemu';
  const running = state.detail.status === 'running';
  body.innerHTML = `
    <div class="section-head"><h2>${tr("Snapshots")}</h2></div>
    ${snaps.length ? `
      <ul class="snap-list">
        ${snaps.map((s) => `
          <li>
            <div class="grow">
              <div class="mono">${esc(s.name)}</div>
              <div class="muted">${s.time ? new Date(s.time * 1000).toLocaleString(getLocale()) : ''}${s.includesRam ? tr(' – includes RAM') : ''}${s.description ? ` – ${esc(s.description)}` : ''}</div>
            </div>
            <button class="btn" data-rollback="${esc(s.name)}" ${busy ? 'disabled' : ''}>${tr("Roll back")}</button>
            <button class="btn danger" data-delsnap="${esc(s.name)}" ${busy ? 'disabled' : ''}>${tr("Delete")}</button>
          </li>`).join('')}
      </ul>` : `<p class="muted">${tr("No snapshots yet. Take one before risky changes so you can return to this point.")}</p>`}

    <form id="snap-form" class="snap-form">
      <label>${tr("Name")} <input name="name" required pattern="[A-Za-z][A-Za-z0-9_\\-]{1,39}" placeholder="before-upgrade"></label>
      <label>${tr("Note")} <input name="description" maxlength="200" placeholder="${tr("Optional")}"></label>
      <button class="btn primary" ${busy ? 'disabled' : ''}>${tr("Take snapshot")}</button>
      ${canRam ? `
        <label class="check">
          <input type="checkbox" name="includeRam" ${running ? 'checked' : ''} ${running ? '' : 'disabled'}>
          <span>${tr("Include RAM")}
            <span class="muted">${running
              ? tr("Saves the running state so a rollback resumes exactly where it was. Uses extra disk space equal to the memory in use.")
              : tr("Only available while the server is running.")}</span>
          </span>
        </label>` : ''}
    </form>`;
}

function renderConsole(body) {
  const running = state.detail.status === 'running';
  body.innerHTML = `
    <div class="section-head">
      <button class="btn primary" id="toggle-embedded-console" ${running ? '' : 'disabled'}>${icon('terminal')}<span>${tr("Open console")}</span></button>
    </div>
    <div class="embedded-console-bar">
      <span class="embedded-console-status"><i class="led"></i><span id="embedded-console-status">${esc(state.detail.name)}</span></span>
      <span class="spacer"></span>
      <select id="embedded-scale" aria-label="${tr("Console scaling")}" title="${tr("Console scaling")}" disabled>
        <option value="actual">100%</option>
        <option value="fit">${tr("Fit")}</option>
      </select>
      <button class="btn" id="embedded-cad" disabled>${icon('terminal')}<span>Ctrl+Alt+Del</span></button>
      <button class="btn" id="embedded-paste" disabled><span>${tr("Paste")}</span></button>
      <button class="btn" id="embedded-fullscreen" disabled><span>${tr("Full screen")}</span></button>
    </div>
    <div id="embedded-console-mount"></div>
    ${running ? '' : `<p class="muted">${tr("Start the server to open its console.")}</p>`}`;

  $('#embedded-scale').value = embeddedScaleMode();
  $('#embedded-scale').addEventListener('change', (event) => {
    localStorage.setItem(consoleScaleKey, event.target.value);
    applyEmbeddedScale();
  });
  $('#embedded-cad').addEventListener('click', () => embeddedRfb?.sendCtrlAltDel());
  $('#embedded-paste').addEventListener('click', async () => {
    const text = await navigator.clipboard.readText().catch(() => '');
    for (const ch of text.slice(0, 2000)) {
      const cp = ch.codePointAt(0);
      embeddedRfb?.sendKey(ch === '\n' ? 0xff0d : cp < 0x100 ? cp : 0x01000000 + cp);
    }
    embeddedRfb?.focus();
  });
  $('#embedded-fullscreen').addEventListener('click', () => $('#embedded-console')?.requestFullscreen?.());
  if (!running) return;

  const toggle = $('#toggle-embedded-console');
  const mount = $('#embedded-console-mount');
  toggle.addEventListener('click', () => {
    if (mount.childElementCount) {
      closeEmbeddedConsole();
      mount.innerHTML = '';
      $('#embedded-console-status').textContent = state.detail.name;
      $('#embedded-console-status').closest('.embedded-console-status').classList.remove('running');
      setEmbeddedControlsEnabled(false);
      toggle.classList.remove('danger');
      toggle.classList.add('primary');
      toggle.innerHTML = `${icon('terminal')}<span>${tr("Open console")}</span>`;
      return;
    }
    mount.innerHTML = `
      <div class="embedded-console" id="embedded-console">
        <div class="embedded-screen" id="embedded-screen"></div>
        <div class="console-resizer" id="console-resizer" role="separator" aria-label="${tr("Resize console")}"></div>
      </div>
      <p class="console-resize-hint muted">${tr("Drag the lower edge to change the console height.")}</p>`;
    toggle.classList.remove('primary');
    toggle.classList.add('danger');
    toggle.innerHTML = `${icon('stop')}<span>${tr("Close console")}</span>`;
    $('#embedded-console-status').textContent = tr("Connecting…");
    $('#console-resizer').addEventListener('pointerdown', (event) => {
      const consoleBox = $('#embedded-console');
      const resizer = event.currentTarget;
      const startY = event.clientY;
      const startHeight = consoleBox.getBoundingClientRect().height;
      resizer.setPointerCapture(event.pointerId);
      const move = (moveEvent) => {
        const limit = Math.max(360, window.innerHeight * 0.9);
        consoleBox.style.height = `${Math.min(limit, Math.max(360, startHeight + moveEvent.clientY - startY))}px`;
      };
      const done = () => {
        resizer.removeEventListener('pointermove', move);
        resizer.removeEventListener('pointerup', done);
        resizer.removeEventListener('pointercancel', done);
      };
      resizer.addEventListener('pointermove', move);
      resizer.addEventListener('pointerup', done);
      resizer.addEventListener('pointercancel', done);
    });
    connectEmbeddedConsole(state.detail.vmid);
  });
}
// ---------- remote access (Tailscale) ---------------------------------------
async function renderRemote(body) {
  const vmid = state.selected;
  if (!body.querySelector('.ts')) body.innerHTML = `<p class="muted">${tr("Checking Tailscale…")}</p>`;
  let ts;
  try { ts = await api(`/api/vms/${vmid}/tailscale`); } catch (err) { body.innerHTML = ''; return fail(err); }
  if (vmid !== state.selected || state.tab !== 'remote' || state.view !== 'server') return;
  const vm = state.detail;

  if (ts.state === 'installing' || ts.state === 'disconnecting') {
    body.innerHTML = `
      <div class="ts">
        <p class="progress-step"><span class="spinner" aria-hidden="true"></span>${esc(ts.progress ?? tr("Working"))}…</p>
        <p class="muted">${ts.state === 'installing'
          ? tr("Tailscale is being installed and connected inside the server. This usually takes one to five minutes.")
          : tr("The server is leaving your tailnet.")}</p>
      </div>`;
    clearTimeout(state.tsTimer);
    state.tsTimer = setTimeout(() => { if (state.tab === 'remote') renderRemote($('#tab-body')); }, 4000);
    return;
  }

  if (ts.state === 'connected') {
    const live = ts.live;
    const online = live?.online && live?.backend === tr("Running");
    body.innerHTML = `
      <div class="ts">
        <dl class="specs cols-3">
          <div><dt>Tailscale</dt><dd><span class="pill ${online ? 'pill-running' : ''}">${live
            ? (online ? tr("Connected") : esc(live.backend === 'NeedsLogin' ? tr("Signed out") : tr("Offline")))
            : (vm.status === 'running' ? tr("Status unknown") : tr("Server stopped"))}</span></dd></div>
          <div><dt>${tr("Tailscale address")}</dt><dd class="mono">${esc(live?.ip ?? ts.ip ?? '–')}</dd></div>
          <div><dt>${tr("Name in your tailnet")}</dt><dd class="mono">${esc(live?.name ?? ts.hostname ?? '–')}</dd></div>
          <div class="wide"><dt>${tr("Mode")}</dt><dd>${ts.mode === 'gateway'
            ? `Gateway to your private network <span class="mono">${esc(ts.subnet ?? '')}</span>`
            : tr("Just this server")}</dd></div>
        </dl>
        ${ts.mode === 'gateway' && ts.routeApproved === false ? `
          <div class="notice warn">
            <p><strong>${tr("One step left:")}</strong> ${tr("approve the route")} <span class="mono">${esc(ts.subnet)}</span> ${tr("in your Tailscale admin console. Open")} <em>${tr("Machines")}</em>${tr(", choose")} <span class="mono">${esc(ts.hostname)}</span>${tr(", then")} <em>${tr("Edit route settings")}</em> ${tr("and turn the route on.")}</p>
          </div>` : ''}
        <p class="muted ts-howto">${ts.mode === 'gateway'
          ? tr("With Tailscale running on your device, all your servers in the private network are reachable at their private addresses.")
          : tr("With Tailscale running on your device, reach this server by its Tailscale address or name, for example with Remote Desktop or SSH.")}</p>
        <div class="row">
          <button class="btn danger" data-ts-disconnect ${vm.status === 'running' ? '' : 'disabled'}>${icon('logout')}<span>${tr("Disconnect from Tailscale")}</span></button>
        </div>
      </div>`;
    return;
  }

  // none or failed: the connect form
  const blocked = !ts.running ? tr("Start the server to connect it to Tailscale.")
    : !ts.agentConfigured ? tr("The QEMU guest agent must be installed in the server and enabled in its options. Ask your provider if you are unsure.")
    : '';
  const defaultName = (vm.name || `server-${vm.vmid}`).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  body.innerHTML = `
    <div class="ts">
      <h2 class="h2">${tr("Connect with Tailscale")}</h2>
      <p class="muted ts-lede">${tr("Use your own Tailscale account to reach {0} from your laptop or phone. This works in addition to the VPN of your provider.", {0: esc(vm.name)})}</p>
      ${ts.state === 'failed' && ts.error ? `<p class="error-box">${esc(ts.error)}</p>` : ''}
      ${blocked ? `<div class="notice warn"><p>${esc(blocked)}</p></div>` : ''}
      <form id="ts-form" class="ts-form" novalidate>
        <div class="choices" role="radiogroup" aria-label="${tr("What to connect")}">
          <label class="choice">
            <input type="radio" name="mode" value="server" checked>
            <span><strong>${tr("Just this server")}</strong>
            <span class="muted">${tr("Reach this server by its Tailscale name or address.")}</span></span>
          </label>
          <label class="choice">
            <input type="radio" name="mode" value="gateway" ${ts.gatewayPossible ? '' : 'disabled'}>
            <span><strong>${tr("Gateway to my private network")}</strong>
            <span class="muted">${ts.gatewayPossible
              ? tr("Reach all your servers in {0} through this server.", {0: esc(ts.subnet)})
              : tr("Needs a Linux server in your private network.")}</span></span>
          </label>
        </div>
        <label>${tr("Auth key")}
          <input name="authKey" type="password" required autocomplete="off" spellcheck="false" placeholder="tskey-auth-…">
          <span class="hint">${tr("Create one in your Tailscale admin console under Settings, Keys. Don't use an ephemeral key: the server would disappear from your tailnet whenever it's offline.")}</span>
        </label>
        <label>${tr("Name in your tailnet")}
          <input name="hostname" required maxlength="63" pattern="[a-z0-9]([a-z0-9\\-]*[a-z0-9])?" value="${esc(defaultName)}">
        </label>
        <p id="ts-error" class="form-error" role="alert"></p>
        <div class="row">
          <button class="btn primary" ${blocked ? 'disabled' : ''}>${icon('link')}<span>${tr("Connect to Tailscale")}</span></button>
        </div>
      </form>
    </div>`;
}

$('#detail').addEventListener('submit', async (e) => {
  if (e.target.id !== 'ts-form') return;
  e.preventDefault();
  const form = e.target;
  const err = $('#ts-error');
  err.textContent = '';
  if (!form.reportValidity()) return;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    await api(`/api/vms/${state.selected}/tailscale`, {
      method: 'POST',
      body: {
        authKey: form.authKey.value.trim(),
        mode: form.querySelector('[name=mode]:checked').value,
        hostname: form.hostname.value.trim(),
      },
    });
    form.authKey.value = '';
    toast(tr("Connecting to Tailscale"));
    renderRemote($('#tab-body'));
  } catch (ex) {
    err.textContent = ex.message;
    button.disabled = false;
  }
});

$('#detail').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-ts-disconnect]');
  if (!t) return;
  if (!(await confirmAction(tr("Disconnect this server from your tailnet? Devices can then no longer reach it through Tailscale."), tr("Disconnect")))) return;
  try {
    const r = await api(`/api/vms/${state.selected}/tailscale`, { method: 'DELETE' });
    if (r.removedFromTailnet) {
      toast(tr("Disconnected from Tailscale"));
    } else if (r.removedFromTailnet === null) {
      toast(tr("Disconnected. If “{0}” still appears under Machines in your Tailscale admin console, remove it there.", {0: r.hostname}), 'warn');
    } else {
      // Only the server side could be reset; the device is still listed in the tailnet.
      toast(tr("Disconnected. Also remove “{0}” under Machines in your Tailscale admin console; it stays listed there as offline.", {0: r.hostname}), 'warn');
    }
    renderRemote($('#tab-body'));
  } catch (err) { fail(err); }
});

// ---------- actions --------------------------------------------------------
const POWER_CONFIRM = {
  reboot: [tr("Restart this server? Running programs will be closed."), tr("Restart")],
  shutdown: [tr("Shut down this server?"), tr("Shut down")],
  stop: [tr("Force stop cuts power immediately, like pulling the plug. Unsaved data may be lost."), tr("Force stop")],
};
const DONE_TEXT = {
  power_start: tr("Server started"), power_shutdown: tr("Server shut down"), power_reboot: tr("Server restarted"),
  power_stop: tr("Server stopped"), snapshot_create: tr("Snapshot taken"), snapshot_rollback: tr("Rolled back to snapshot"),
  snapshot_delete: tr("Snapshot deleted"),
};

async function runTask(vmid, request) {
  state.busy.add(vmid);
  renderList();
  if (vmid === state.selected) renderDetail();
  try {
    const { task } = await request();
    while (task) {
      await new Promise((r) => setTimeout(r, 1500));
      const s = await api(`/api/tasks/${encodeURIComponent(task)}`);
      if (s.done) {
        if (s.ok) toast(DONE_TEXT[s.action] ?? tr("Done"));
        else toast(tr("Task failed: {0}", {0: s.message}), 'error');
        break;
      }
    }
  } catch (err) {
    fail(err);
  } finally {
    state.busy.delete(vmid);
    await loadList().catch(() => {});
    if (vmid === state.selected) await loadDetail();
  }
}

$('#detail').addEventListener('click', async (e) => {
  const vmid = state.selected;
  const t = e.target.closest('button');
  if (!t) return;

  if (t.dataset.power) {
    const action = t.dataset.power;
    if (POWER_CONFIRM[action] && !(await confirmAction(...POWER_CONFIRM[action]))) return;
    runTask(vmid, () => api(`/api/vms/${vmid}/power/${action}`, { method: 'POST' }));
  }

  if (t.dataset.tab) {
    state.tab = t.dataset.tab;
    renderDetail();
  }

  if (t.hasAttribute('data-copy-ssh-public')) {
    try {
      await navigator.clipboard.writeText(t.dataset.copySshPublic);
      toast(tr("Copied"));
    } catch {
      toast(tr("Copy failed. Select the command and copy it manually."), 'error');
    }
    return;
  }

  if (t.dataset.tf) {
    state.timeframe = t.dataset.tf;
    renderTab();
  }

  if (t.dataset.rollback) {
    const name = t.dataset.rollback;
    if (!(await confirmAction(tr("Roll back to \"{0}\"? Everything changed since that snapshot will be lost.", {0: name}), tr("Roll back")))) return;
    runTask(vmid, () => api(`/api/vms/${vmid}/snapshots/${encodeURIComponent(name)}/rollback`, { method: 'POST' }))
      .then(() => { if (state.tab === 'snapshots') renderTab(); });
  }

  if (t.dataset.delsnap) {
    const name = t.dataset.delsnap;
    if (!(await confirmAction(tr("Delete snapshot \"{0}\"? This can't be undone.", {0: name}), tr("Delete")))) return;
    runTask(vmid, () => api(`/api/vms/${vmid}/snapshots/${encodeURIComponent(name)}`, { method: 'DELETE' }))
      .then(() => { if (state.tab === 'snapshots') renderTab(); });
  }

  if (t.id === 'open-console') {
    window.open(`/console.html?vmid=${vmid}`, `console-${vmid}`, 'width=1100,height=760');
  }
});

$('#detail').addEventListener('submit', (e) => {
  if (e.target.id !== 'snap-form') return;
  e.preventDefault();
  const vmid = state.selected;
  const f = e.target;
  const body = {
    name: f.querySelector('[name=name]').value.trim(),
    description: f.querySelector('[name=description]').value.trim(),
    includeRam: !!f.querySelector('[name=includeRam]:checked'),
  };
  runTask(vmid, () => api(`/api/vms/${vmid}/snapshots`, { method: 'POST', body }))
    .then(() => { if (state.tab === 'snapshots') renderTab(); });
});

$('#detail').addEventListener('click', async (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  if (button.hasAttribute('data-open-account-keys')) { openAccount(); return; }
  if (button.dataset.sshKey) {
    const keyId = Number(button.dataset.sshKey);
    const action = button.dataset.action;
    if (action === 'remove' && !(await confirmAction(tr("Remove this SSH key from the server?"), tr("Remove")))) return;
    button.disabled = true;
    try {
      await api(`/api/vms/${state.selected}/ssh-keys/${keyId}`, { method: action === 'install' ? 'POST' : 'DELETE' });
      toast(action === 'install' ? tr("SSH key installed") : tr("SSH key removed"));
      renderSshAccess($('#tab-body'));
    } catch (err) { fail(err); button.disabled = false; }
    return;
  }
  if (button.dataset.sshPassword) {
    const disabled = button.dataset.sshPassword === 'disable';
    const message = disabled
      ? tr("Disable password sign-in for this user? First confirm that you can open a separate SSH session with an installed key.")
      : tr("Enable password sign-in for this user?");
    if (!(await confirmAction(message, disabled ? tr("Disable password") : tr("Enable password")))) return;
    button.disabled = true;
    try {
      await api(`/api/vms/${state.selected}/ssh-password`, { method: 'PUT', body: { disabled } });
      toast(disabled ? tr("SSH password access disabled") : tr("SSH password access enabled"));
      renderSshAccess($('#tab-body'));
    } catch (err) { fail(err); button.disabled = false; }
  }
});

// ---------- create a server --------------------------------------------------
const MEMORY_STEPS_MB = [512, 1024, 2048, 3072, 4096, 6144, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072];

function remaining() {
  const { limits, usage } = state.account;
  return {
    servers: limits.servers - usage.servers,
    cores: limits.cores - usage.cores,
    memoryMb: limits.memoryMb - usage.memoryMb,
    diskGb: limits.diskGb - usage.diskGb,
  };
}

async function openCreate() {
  state.view = 'create';
  history.replaceState(null, '', '#new');
  renderList();
  $('#detail').innerHTML = `<div class="detail-inner"><p class="muted">${tr("Loading…")}</p></div>`;
  try {
    const [account, templates] = await Promise.all([api('/api/account'), api('/api/templates')]);
    state.account = account;
    state.templates = templates;
    if (state.view === 'create') renderCreate();
  } catch (err) { fail(err); }
}

function renderCreate() {
  const left = remaining();
  const { limits } = state.account;
  const gb = (mb) => `${+(mb / 1024).toFixed(1)} GB`;
  const minDisk = Math.min(...state.templates.map((t) => t.minDiskGb));

  const blockers = [];
  if (left.servers < 1) blockers.push(tr("you already have {0} of {1} servers", {0: limits.servers, 1: limits.servers}));
  if (left.cores < 1) blockers.push('all CPU cores in your plan are in use');
  if (left.memoryMb < 512) blockers.push('less than 0.5 GB memory is left in your plan');
  if (state.templates.length && left.diskGb < minDisk) blockers.push(tr("less disk space is left ({0} GB) than the smallest image needs", {0: left.diskGb}));

  const head = `
    <div class="detail-head"><div><h1>${tr("New server")}</h1>
      <p class="muted plan-line">${tr("Left in your plan: {0} of {1} servers, {2} CPU cores, {3} memory, {4} GB disk.", {0: Math.max(0, left.servers), 1: limits.servers, 2: Math.max(0, left.cores), 3: gb(Math.max(0, left.memoryMb)), 4: Math.max(0, left.diskGb)})}</p>
      ${state.account.networksEnabled ? `<p class="muted plan-line">${state.account.network
        ? `New servers join your private network <span class="mono">${esc(state.account.network.subnet)}</span> ${tr("with internet access.")}`
        : tr("Your servers get their own private network with internet access. It is set up with your first server.")}</p>` : ''}
    </div></div>`;

  if (!state.templates.length || blockers.length) {
    $('#detail').innerHTML = `
      <div class="detail-inner">${head}
        <div class="pending">
          <p>${state.templates.length
            ? tr("You can't create another server right now: {0}.", {0: esc(blockers.join('; '))})
            : tr("No images are available to create servers from yet.")}</p>
          <p class="muted">${state.templates.length
            ? tr("Delete a server you no longer need, or contact support to upgrade your plan.")
            : tr("Contact support.")}</p>
        </div>
      </div>`;
    return;
  }

  const first = state.templates.find((t) => t.minDiskGb <= left.diskGb) ?? state.templates[0];
  const memOptions = MEMORY_STEPS_MB.filter((m) => m <= left.memoryMb);
  const defaultMem = memOptions.includes(2048) ? 2048 : memOptions[memOptions.length - 1];

  $('#detail').innerHTML = `
    <div class="detail-inner">${head}
      <form id="create-form" class="create-form" novalidate>
        <fieldset>
          <legend>${tr("Image")}</legend>
          <div class="choices">
            ${state.templates.map((t) => `
              <label class="choice">
                <input type="radio" name="templateId" value="${t.id}" ${t === first ? 'checked' : ''}
                       ${t.minDiskGb > left.diskGb ? 'disabled' : ''}>
                ${imageIcon(t)}
                <span><strong>${esc(t.name)}${t.kind === 'container' ? ` <span class="tag choice-tag">${tr("Container")}</span>` : ''}</strong>
                <span class="muted">${tr("Needs at least {4} GB disk", {4: t.minDiskGb})}</span></span>
              </label>`).join('')}
          </div>
        </fieldset>

        <fieldset>
          <legend>${tr("Size")}</legend>
          <div class="grid-3">
            <label>${tr("CPU cores")}
              <input name="cores" type="number" min="1" max="${left.cores}" value="${Math.min(2, left.cores)}" required>
            </label>
            <label>${tr("Memory")}
              <select name="memoryMb">
                ${memOptions.map((m) => `<option value="${m}" ${m === defaultMem ? 'selected' : ''}>${gb(m)}</option>`).join('')}
              </select>
            </label>
            <label>${tr("Disk (GB)")}
              <input name="diskGb" type="number" min="${first.minDiskGb}" max="${left.diskGb}"
                     value="${Math.min(Math.max(first.minDiskGb, 20), left.diskGb)}" required>
            </label>
          </div>
        </fieldset>

        <fieldset>
          <legend>${tr("Name and sign-in")}</legend>
          <div class="grid-2">
            <label>${tr("Hostname")}
              <input name="hostname" required maxlength="63" pattern="[a-z0-9]([a-z0-9\\-]*[a-z0-9])?"
                     placeholder="web01" autocomplete="off">
              <span class="hint" id="hostname-hint">${tr("Lowercase letters, numbers and hyphens.")}</span>
            </label>
            <label data-os="cloudinit">${tr("Username")}
              <input name="username" required maxlength="32" pattern="[a-z_][a-z0-9_\\-]*"
                     value="${esc(first.setup !== 'cloudinit' ? 'admin' : (first.defaultUser || 'admin'))}" autocomplete="off">
            </label>
            <div data-os="windows container" class="fixed-user">
              <span class="label">${tr("User")}</span>
              <span class="mono" id="windows-user"></span>
            </div>
          </div>
          <label>${tr("Password")}
            <span class="with-button">
              <input name="password" type="password" minlength="12" maxlength="200" autocomplete="new-password">
              <button type="button" class="btn" data-generate>${tr("Generate")}</button>
            </span>
            <span class="hint" data-os="cloudinit container">${tr("At least 12 characters. Leave empty if you only want to sign in with an SSH key.")}</span>
            <span class="hint" data-os="windows">${tr("At least 12 characters with three of: lowercase, uppercase, numbers, symbols.")}</span>
          </label>
          <label data-os="cloudinit container">${tr("SSH public keys")}
            <textarea name="sshKeys" rows="3" spellcheck="false" placeholder="ssh-ed25519 AAAA… you@laptop"></textarea>
            <span class="hint">${tr("Optional. One key per line.")}</span>
          </label>
        </fieldset>

        <p id="create-error" class="form-error" role="alert"></p>
        <div class="row">
          <button class="btn primary" id="create-submit">${tr("Create server")}</button>
          <button type="button" class="btn ghost" data-cancel-create>${tr("Cancel")}</button>
        </div>
      </form>
    </div>`;
  applyTemplateMode($('#create-form'), first);
}

const findTemplate = (value) => state.templates.find((t) => String(t.id) === String(value));

/** Shows the fields that apply to the chosen image: cloud-init, Windows or container. */
function applyTemplateMode(form, tpl) {
  const mode = tpl.setup;                 // cloudinit | windows | container
  const windows = mode === 'windows';
  form.querySelectorAll('[data-os]').forEach((el) => {
    const hide = !el.dataset.os.split(' ').includes(mode);
    el.hidden = hide;
    // Disabled fields are skipped by browser validation. Without this, a hidden
    // field with an invalid value blocks the form without any visible message.
    el.querySelectorAll('input, textarea, select').forEach((f) => { f.disabled = hide; });
  });
  form.username.required = mode === 'cloudinit';
  form.password.required = windows;
  if (form.hostname) {
    form.hostname.maxLength = windows ? 15 : 63;
    $('#hostname-hint').textContent = windows
      ? tr("Lowercase letters, numbers and hyphens, at most 15 characters.")
      : tr("Lowercase letters, numbers and hyphens.");
  }
  form.querySelector('#windows-user').textContent = mode === 'cloudinit' ? '' : tpl.defaultUser;
}

function onTemplateChange(form) {
  const tpl = findTemplate(form.templateId.value);
  if (!tpl) return;
  const disk = form.diskGb;
  disk.min = tpl.minDiskGb;
  if (Number(disk.value) < tpl.minDiskGb) disk.value = tpl.minDiskGb;
  if (!form.username.dataset.edited && tpl.setup === 'cloudinit') form.username.value = tpl.defaultUser || 'admin';
  applyTemplateMode(form, tpl);
}

// ---------- Windows updates --------------------------------------------------
const UPDATE_STEPS = {
  starting: tr("Starting…"), searching: tr("Searching for updates…"), downloading: tr("Downloading updates…"),
  installing: tr("Installing updates…"), restarting: tr("Restarting to finish the updates…"),
  'restart-required': tr("Restart required"), done: tr("Finished"), failed: tr("Failed"),
};
const ACTIVE_UPDATE = ['starting', 'searching', 'downloading', 'installing', 'restarting', 'restart-required'];

function updateList(items) {
  if (!items?.length) return '';
  return `<ul class="update-list">${items.map((u) => `<li><span class="mono">${esc(u.kb || '')}</span> ${esc(u.title)}</li>`).join('')}</ul>`;
}

async function renderUpdates(body) {
  const vmid = state.selected;
  if (!body.querySelector('.updates')) body.innerHTML = `<p class="muted">${tr("Checking…")}</p>`;
  let info;
  try { info = await api(`/api/vms/${vmid}/updates`); } catch (err) { body.innerHTML = ''; return fail(err); }
  if (vmid !== state.selected || state.tab !== 'updates' || state.view !== 'server') return;
  const vm = state.detail;
  const r = info.run;
  clearTimeout(state.updTimer);

  if (!info.available) {
    body.innerHTML = `<div class="updates"><p class="muted">${info.enabled
      ? tr("Updates through the panel are available for Windows servers.")
      : tr("Installing Windows updates through the panel is switched off by your provider.")}</p></div>`;
    return;
  }

  if (r && ACTIVE_UPDATE.includes(r.state)) {
    const pct = r.total ? Math.round((r.current / r.total) * 100) : 0;
    const counting = ['downloading', 'installing'].includes(r.state) && r.total;
    body.innerHTML = `
      <div class="updates">
        <p class="progress-step">${r.state === 'restart-required' ? icon('restart') : `<span class="spinner" aria-hidden="true"></span>`}
          ${esc(UPDATE_STEPS[r.state])}${r.round > 1 && ['searching', 'downloading', 'installing'].includes(r.state) ? ` <span class="muted">${tr("(round {0})", {0: esc(r.round)})}</span>` : ''}</p>
        ${counting ? `<div class="bar update-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></div>
          <p class="muted small">${esc(r.message ?? '')}</p>` : r.message && r.state !== 'restart-required' ? `<p class="muted small">${esc(r.message)}</p>` : ''}
        ${r.state === 'restart-required' ? `
          <div class="notice warn update-restart">
            <p>${tr("Windows needs a restart to finish installing. The panel continues automatically after the restart.")}</p>
            <button class="btn" data-power="reboot">${icon('restart')}<span>${tr("Restart now")}</span></button>
          </div>` : `<p class="muted small">${tr("This can take 30 minutes or more. You can leave this page; the updates continue{0}.", {0: r.autoRestart ? ', and the server restarts by itself when needed' : ''})}</p>`}
        ${r.installed?.length ? `<details class="update-details"><summary>${tr("Installed so far ({0})", {0: r.installed.length})}</summary>${updateList(r.installed)}</details>` : ''}
      </div>`;
    state.updTimer = setTimeout(() => { if (state.tab === 'updates') renderUpdates($('#tab-body')); }, 4000);
    return;
  }

  const last = r ? `
    <div class="notice ${r.state === 'failed' ? 'warn' : ''} update-last">
      <p><strong>${tr("Last run {1}:", {1: esc(new Date(`${(r.finishedAt || r.startedAt).replace(' ', 'T')}Z`).toLocaleString(getLocale()))})}</strong>
        ${r.state === 'failed' ? esc(r.error || tr("Windows Update failed."))
          : r.installed.length ? tr(r.installed.length === 1 ? '1 update installed.' : '{0} updates installed.', {0: r.installed.length}) : tr("Windows was already up to date.")}
        ${r.failed?.length ? tr("{0} could not be installed.", {0: r.failed.length}) : ''}
        ${r.snapshot ? ` Snapshot before updating: <span class="mono">${esc(r.snapshot)}</span>.` : ''}</p>
      ${r.installed.length || r.failed?.length ? `<details class="update-details"><summary>${tr("Details")}</summary>${updateList(r.installed)}${r.failed?.length ? `<p class="small warn-text">${tr("Not installed:")}</p>${updateList(r.failed)}` : ''}</details>` : ''}
    </div>` : '';
  const running = vm.status === 'running';
  body.innerHTML = `
    <div class="updates">
      <h2 class="h2">${tr("Windows updates")}</h2>
      <p class="muted updates-lede">${tr("Install the latest updates from Microsoft. Feature upgrades to a new Windows version and preview updates are never installed.")}</p>
      ${last}
      ${running ? '' : `<div class="notice warn"><p>${tr("Start the server to install updates.")}</p></div>`}
      <form id="update-form" class="update-form">
        <div class="choices" role="radiogroup" aria-label="${tr("Which updates")}">
          <label class="choice"><input type="radio" name="scope" value="security" checked>
            <span><strong>${tr("Security and critical updates")}</strong><span class="muted">${tr("Recommended. Includes the monthly cumulative update and Defender updates.")}</span></span></label>
          <label class="choice"><input type="radio" name="scope" value="all">
            <span><strong>${tr("All quality updates")}</strong><span class="muted">${tr("Also optional updates such as .NET improvements.")}</span></span></label>
        </div>
        <label class="check"><input type="checkbox" name="snapshot" checked>
          <span>${tr("Take a snapshot first")} <span class="muted">${tr("If an update causes problems, roll back to it under Snapshots.")}</span></span></label>
        <label class="check"><input type="checkbox" name="autoRestart" checked>
          <span>${tr("Restart automatically when needed")} <span class="muted">${tr("Otherwise the panel asks you to restart, and continues afterwards.")}</span></span></label>
        <div class="row">
          <button class="btn primary" ${running ? '' : 'disabled'}>${icon('download')}<span>${tr("Install updates")}</span></button>
        </div>
      </form>
    </div>`;
}

$('#detail').addEventListener('submit', async (e) => {
  if (e.target.id !== 'update-form') return;
  e.preventDefault();
  const f = e.target;
  const b = f.querySelector('.btn.primary');
  b.disabled = true;
  try {
    await api(`/api/vms/${state.selected}/updates`, {
      method: 'POST',
      body: { scope: f.scope.value, snapshot: f.snapshot.checked, autoRestart: f.autoRestart.checked },
    });
    toast(tr("Installing Windows updates"));
    renderUpdates($('#tab-body'));
  } catch (err) { fail(err); b.disabled = false; }
});

// ---------- backups ----------------------------------------------------------
const KIND_TEXT = { manual: 'Made by you', scheduled: 'Automatic', 'before-restore': 'Before a restore', provider: 'By your provider' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad2 = (n) => String(n).padStart(2, '0');
const enc = encodeURIComponent;

/** A schedule in the browser's time → UTC (what the panel stores). */
function scheduleToUtc(frequency, weekday, time) {
  const [h, m] = time.split(':').map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  if (frequency === 'weekly') d.setDate(d.getDate() + ((weekday - d.getDay() + 7) % 7));
  return { weekday: d.getUTCDay(), hour: d.getUTCHours(), minute: d.getUTCMinutes() };
}
function scheduleFromUtc(s) {
  const d = new Date();
  d.setUTCHours(s.hour, s.minute, 0, 0);
  if (s.frequency === 'weekly') d.setUTCDate(d.getUTCDate() + ((s.weekday - d.getUTCDay() + 7) % 7));
  return { weekday: d.getDay(), time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}` };
}

async function renderBackups(body) {
  const vmid = state.selected;
  if (state.browse) return renderBrowse(body);
  if (!body.querySelector('.backups')) body.innerHTML = `<p class="muted">${tr("Loading backups…")}</p>`;
  let b;
  try { b = await api(`/api/vms/${vmid}/backups`); } catch (err) { body.innerHTML = ''; return fail(err); }
  if (vmid !== state.selected || state.tab !== 'backups' || state.view !== 'server' || state.browse) return;
  clearTimeout(state.bkTimer);
  state.backups = b;
  if (b.readOnly) {
    await loadList();
    await loadDetail();
    return;
  }
  if (!b.available) {
    body.innerHTML = `<div class="backups"><p class="muted">${tr("Backups are not available for your account. Ask your provider.")}</p></div>`;
    return;
  }
  const j = b.job;
  const working = j && ['queued', 'running'].includes(j.state);
  const room = b.used < b.max;
  const sch = b.schedule ? { ...b.schedule, ...scheduleFromUtc(b.schedule) } : null;
  const freq = sch?.frequency ?? 'off';
  body.innerHTML = `
    <div class="backups">
      <div class="section-head backups-head">
        <div>
          <h2>${tr("Backups")}</h2>
          <p class="muted small">${tr("Backup usage: {0} of {1}. A full copy is kept outside the server.",{0:b.used,1:b.max})}</p>
        </div>
        <button class="btn primary" data-backup-now ${working || !room ? 'disabled' : ''}>${icon('archive')}<span>${tr("Back up now")}</span></button>
      </div>
      ${b.error ? `<div class="notice warn"><p>${esc(b.error)}</p></div>` : ''}
      ${working ? `<div class="notice backup-progress"><p class="progress-step"><span class="spinner" aria-hidden="true"></span>
          ${esc(j.action === 'restore' ? tr("Restoring: {0}",{0:translateError(j.step ?? "starting")}) : translateError(j.step ?? "Backing up"))}…</p>
          <p class="muted small">${j.action === 'restore'
            ? tr("The server is not usable until the restore has finished. You can leave this page.")
            : tr("The server keeps running. You can leave this page; the backup continues.")}</p></div>` : ''}
      ${!working && j?.state === 'failed' ? `<div class="notice warn"><p><strong>${j.action === "restore" ? tr("The last restore failed:") : tr("The last backup failed:")}</strong> ${esc(j.error ?? '')}</p></div>` : ''}
      ${!room && !working ? `<p class="muted small">${tr("All your backups for this server are in use. Delete one to make a new backup.")}</p>` : ''}
      ${b.backups.length ? `
        <ul class="snap-list backup-list">
          ${b.backups.map((x) => `
            <li data-backup="${esc(x.id)}">
              <div class="grow">
                <div><strong>${esc(new Date(x.time).toLocaleString())}</strong>
                  <span class="tag">${esc(tr(KIND_TEXT[x.kind] ?? x.kind))}</span>
                  ${x.protected ? `<span class="tag">${tr("Protected")}</span>` : ''}
                  ${x.verified === 'failed' ? `<span class="tag warn">${tr("Verification failed")}</span>` : ''}</div>
                <div class="muted small">${x.size ? esc(bytes(x.size)) : ''}${x.verified === 'ok' ? ` · ${tr('verified')}` : ''}</div>
              </div>
              ${b.fileRestore ? `<button class="btn" data-backup-browse ${working ? 'disabled' : ''}>${icon('folder', { size: 16 })}<span>${tr("Browse files")}</span></button>` : ''}
              ${b.restore ? `<button class="btn" data-backup-restore ${working ? 'disabled' : ''}>${tr("Restore")}</button>` : ''}
              ${x.deletable ? `<button class="btn danger" data-backup-delete ${working ? 'disabled' : ''}>${tr("Delete")}</button>` : ''}
            </li>`).join('')}
        </ul>` : `<p class="muted">${tr("No backups yet.")}</p>`}

      ${b.schedulesAllowed ? `
        <form id="backup-schedule" class="schedule-form">
          <h3 class="small-head">${tr("Automatic backups")}</h3>
          <div class="schedule-grid">
            <label>How often
              <select name="frequency">
                <option value="off" ${freq === 'off' ? 'selected' : ''}>${tr("Off")}</option>
                <option value="daily" ${freq === 'daily' ? 'selected' : ''}>${tr("Every day")}</option>
                <option value="weekly" ${freq === 'weekly' ? 'selected' : ''}>${tr("Every week")}</option>
              </select>
            </label>
            <label data-sched="weekly" ${freq === 'weekly' ? '' : 'hidden'}>Day
              <select name="weekday">${DAYS.map((d, i) => `<option value="${i}" ${(sch?.weekday ?? 0) === i ? 'selected' : ''}>${tr(d)}</option>`).join('')}</select>
            </label>
            <label data-sched="on" ${freq === 'off' ? 'hidden' : ''}>${tr("Time")} <input type="time" name="time" value="${esc(sch?.time ?? '03:00')}" required></label>
            <label data-sched="on" ${freq === 'off' ? 'hidden' : ''}>${tr("Keep the newest")} <input type="number" name="keep" min="1" max="${b.max}" value="${sch?.keep ?? Math.min(3, b.max)}" required></label>
            <button class="btn">${tr("Save")}</button>
          </div>
          <p class="muted small">${sch
            ? `${tr("Next automatic backup:")} <strong>${esc(new Date(sch.nextRunAt).toLocaleString())}</strong>${tr(". Older automatic backups are deleted; the ones you make yourself are kept.")}`
            : tr("The newest automatic backups are kept; older ones are deleted. The ones you make yourself are never deleted automatically.")}
            ${tr("Times are in your time zone.")}</p>
          ${sch?.lastError ? `<p class="small warn-text">${tr("Last automatic backup:")} ${esc(sch.lastError)}</p>` : ''}
        </form>` : ''}
    </div>`;
  if (working) state.bkTimer = setTimeout(() => { if (state.tab === 'backups') renderBackups($('#tab-body')); }, 3000);
}

async function renderBrowse(body) {
  const vmid = state.selected;
  const br = state.browse;
  const here = br.stack.at(-1);
  body.innerHTML = `
    <div class="backups">
      <div class="section-head">
        <div>
          <h2>${tr("Files in the backup of {0}",{0:esc(new Date(br.time).toLocaleString(getLocale()))})}</h2>
          <nav class="file-crumbs" aria-label="Folder">${br.stack.map((c, i) => (i === br.stack.length - 1
            ? `<span>${esc(c.name)}</span>` : `<button class="linklike" data-browse-up="${i}">${esc(c.name)}</button>`)).join(`<span class="muted">/</span>`)}</nav>
        </div>
        <button class="btn ghost" data-browse-close>${icon('back', { size: 16 })}<span>${tr("Back to backups")}</span></button>
      </div>
      <p class="muted"><span class="spinner" aria-hidden="true"></span> Opening the backup… The first time can take up to a minute.</p>
    </div>`;
  let entries;
  try {
    entries = await api(`/api/vms/${vmid}/backups/files?id=${enc(br.volid)}${here.path ? `&path=${enc(here.path)}` : ''}`);
  } catch (err) {
    if (state.browse !== br) return;
    body.querySelector('.backups > p').outerHTML = `<div class="notice warn"><p>${esc(err.message)}</p></div>`;
    return;
  }
  if (state.browse !== br || state.tab !== 'backups' || vmid !== state.selected) return;
  const link = (e, folder) => `/api/vms/${vmid}/backups/download?id=${enc(br.volid)}&path=${enc(e.path)}${folder ? '&folder=1' : ''}`;
  body.querySelector('.backups > p').outerHTML = entries.length ? `
    <ul class="snap-list file-list">
      ${entries.map((e, i) => `
        <li>
          <span class="file-icon">${icon(e.type === 'folder' ? 'folder' : 'file', { size: 18 })}</span>
          <div class="grow">
            ${e.type === 'folder' ? `<button class="linklike file-name" data-browse-into="${i}">${esc(e.name)}</button>` : `<span class="file-name">${esc(e.name)}</span>`}
            <div class="muted small">${e.type === 'file' && e.size !== null ? esc(bytes(e.size)) : ''}${e.mtime ? `${e.type === 'file' ? ' · ' : ''}${esc(new Date(e.mtime * 1000).toLocaleString())}` : ''}</div>
          </div>
          ${e.type === 'file' ? `<a class="btn" href="${link(e)}" download>${icon('download', { size: 16 })}<span>${tr("Download")}</span></a>` : ''}
          ${e.type === 'folder' && br.stack.length > 1 ? `<a class="btn" href="${link(e, true)}" download>${icon('download', { size: 16 })}<span>${tr("Download as .zip")}</span></a>` : ''}
        </li>`).join('')}
    </ul>` : `<p class="muted">${tr("This folder is empty.")}</p>`;
  br.entries = entries;
}

function restoreDialog(backup) {
  const vm = state.detail;
  const b = state.backups;
  const dialog = $('#restore-dialog');
  const form = dialog.querySelector('form');
  $('#rs-text').innerHTML = tr("Everything on {0} is replaced by the backup of {1}, including snapshots. The server is stopped for the restore.",{0:esc(vm.name),1:esc(new Date(backup.time).toLocaleString(getLocale()))});
  const room = b.used < b.max;
  form.backupFirst.checked = room;
  form.backupFirst.disabled = !room;
  $('#rs-first-hint').textContent = room
    ? tr("So you can go back if the restore is not what you wanted. It uses one of your backups.")
    : tr("Not possible: all your backups are in use. Delete one first if you want this.");
  form.start.checked = vm.status === 'running';
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'
      ? { backupFirst: form.backupFirst.checked, start: form.start.checked } : null), { once: true });
  });
}

$('#detail').addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t || state.tab !== 'backups') return;
  const vmid = state.selected;
  const body = $('#tab-body');
  const id = t.closest('[data-backup]')?.dataset.backup;
  const backup = state.backups?.backups.find((x) => x.id === id);

  if (t.hasAttribute('data-backup-now')) {
    t.disabled = true;
    try {
      await api(`/api/vms/${vmid}/backups`, { method: 'POST' });
      toast(tr("Backup started"));
    } catch (err) { fail(err); }
    renderBackups(body);
  }
  if (t.hasAttribute('data-backup-delete') && backup) {
    if (!(await confirmAction(tr("Delete the backup of {0}? This cannot be undone.",{0:new Date(backup.time).toLocaleString(getLocale())}), tr("Delete")))) return;
    t.disabled = true;
    try {
      await api(`/api/vms/${vmid}/backups?id=${enc(id)}`, { method: 'DELETE' });
      toast(tr("Backup deleted"));
    } catch (err) { fail(err); }
    renderBackups(body);
  }
  if (t.hasAttribute('data-backup-restore') && backup) {
    const choice = await restoreDialog(backup);
    if (!choice) return;
    try {
      await api(`/api/vms/${vmid}/backups/restore`, { method: 'POST', body: { id, ...choice } });
      toast(tr("Restore started"));
      await loadList();
      await loadDetail();
      return;
    } catch (err) { fail(err); }
    renderBackups(body);
  }
  if (t.hasAttribute('data-backup-browse') && backup) {
    state.browse = { volid: id, time: backup.time, stack: [{ name: tr("Backup"), path: null }] };
    renderBrowse(body);
  }
  if (t.dataset.browseInto !== undefined && state.browse?.entries) {
    const entry = state.browse.entries[Number(t.dataset.browseInto)];
    state.browse.stack.push({ name: entry.name, path: entry.path });
    renderBrowse(body);
  }
  if (t.dataset.browseUp !== undefined && state.browse) {
    state.browse.stack = state.browse.stack.slice(0, Number(t.dataset.browseUp) + 1);
    renderBrowse(body);
  }
  if (t.hasAttribute('data-browse-close')) {
    state.browse = null;
    renderBackups(body);
  }
});

$('#detail').addEventListener('change', (e) => {
  if (e.target.name !== 'frequency' || !e.target.closest('#backup-schedule')) return;
  const f = e.target.closest('#backup-schedule');
  f.querySelectorAll('[data-sched="on"]').forEach((el) => { el.hidden = e.target.value === 'off'; });
  f.querySelector('[data-sched="weekly"]').hidden = e.target.value !== 'weekly';
});

$('#detail').addEventListener('submit', async (e) => {
  if (e.target.id !== 'backup-schedule') return;
  e.preventDefault();
  const f = e.target;
  const frequency = f.frequency.value;
  const body = frequency === 'off' ? { frequency }
    : { frequency, keep: Number(f.keep.value), ...scheduleToUtc(frequency, Number(f.weekday.value), f.time.value) };
  if (frequency === 'daily') delete body.weekday;
  try {
    await api(`/api/vms/${state.selected}/backups/schedule`, { method: 'PUT', body });
    toast(frequency === 'off' ? tr("Automatic backups are off") : tr("Automatic backups saved"));
    renderBackups($('#tab-body'));
  } catch (err) { fail(err); }
});

// ---------- expiry -----------------------------------------------------------
const fmtDay = (iso) => new Date(iso).toLocaleDateString(getLocale(), { day: 'numeric', month: 'long', year: 'numeric' });
const daysLeft = (iso) => Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000));

/** Short badge for lists: "Expires in 5 days" / "Expired". */
function expiryBadge(e) {
  if (!e) return '';
  if (e.expired) return `<span class="tag warn">${tr("Expired")}</span>`;
  const d = daysLeft(e.expiresAt);
  return d <= 14 ? `<span class="tag ${d <= 3 ? 'warn' : ''}">${tr("Expires in {1} day{2}", {1: d, 2: d === 1 ? '' : 's'})}</span>` : '';
}

/** Banner on the server page. */
function expiryBanner(vm) {
  const e = vm.expiry;
  if (!e) return '';
  const extend = e.canExtend
    ? `<button class="btn" data-extend>${icon('clock')}<span>${tr("Extend by {1} days", {1: e.extendDays})}</span></button>` : '';
  if (e.expired) {
    return `
      <div class="notice warn expiry-banner">
        <p><strong>${tr("This server expired on {0} and was stopped.", {0: esc(fmtDay(e.expiredAt))})}</strong>
          ${e.deleteAt ? `It will be deleted with all its data on <strong>${esc(fmtDay(e.deleteAt))}</strong>.` : tr("Its data is kept until your provider decides.")}
          ${e.canExtend ? '' : tr("Contact your provider if you still need it.")}</p>
        ${extend}
      </div>`;
  }
  const d = daysLeft(e.expiresAt);
  return `
    <div class="notice ${d <= 7 ? 'warn' : ''} expiry-banner">
      <p>${tr("{1} This server expires on", {1: icon('clock', { size: 16 })})} <strong>${esc(fmtDay(e.expiresAt))}</strong>
        ${tr("(in {3} day{4}). It is then stopped{5}.", {3: d, 4: d === 1 ? '' : 's', 5: e.canExtend ? '' : '; contact your provider to extend it'})}</p>
      ${extend}
    </div>`;
}

async function extendExpiry() {
  const vm = state.detail;
  if (!vm?.expiry) return;
  if (!(await confirmAction(tr("Extend {0} by {1} days? You can do this once; after that, contact your provider.", {0: vm.name, 1: vm.expiry.extendDays}), tr("Extend")))) return;
  try {
    const r = await api(`/api/vms/${vm.vmid}/extend`, { method: 'POST' });
    toast(tr("{0} now expires on {1}", {0: vm.name, 1: fmtDay(r.expiresAt)}));
    await loadList();
    select(vm.vmid);
  } catch (err) { fail(err); }
}

// ---------- resize -----------------------------------------------------------
async function openResize() {
  const vm = state.detail;
  if (!vm) return;
  state.view = 'resize';
  $('#detail').innerHTML = `<div class="detail-inner"><p class="muted">${tr("Loading…")}</p></div>`;
  try {
    state.account = await api('/api/account'); // fresh plan usage
    if (state.view === 'resize') renderResize(vm);
  } catch (err) { fail(err); }
}

function renderResize(vm) {
  const { limits, usage } = state.account;
  const gb = (mb) => `${+(mb / 1024).toFixed(1)} GB`;
  const windows = vm.osFamily === 'windows';
  // This server's configured size (a pending change counts; usage includes it)
  const cur = {
    cores: vm.pendingSize?.cores ?? vm.cores,
    memoryMb: vm.pendingSize?.memoryMb ?? vm.memoryMb,
    diskGb: vm.diskGb,
  };
  const max = {
    cores: limits.cores - usage.cores + cur.cores,
    memoryMb: limits.memoryMb - usage.memoryMb + cur.memoryMb,
    diskGb: limits.diskGb - usage.diskGb + cur.diskGb,
  };
  const minMem = windows ? 2048 : 512;
  const steps = [...new Set([...MEMORY_STEPS_MB, cur.memoryMb])].sort((a, b) => a - b)
    .filter((m) => m >= Math.min(minMem, cur.memoryMb) && m <= Math.max(max.memoryMb, cur.memoryMb));
  const running = vm.status === 'running';

  $('#detail').innerHTML = `
    <div class="detail-inner">
      <button class="link-btn" data-back-to-server>${icon('back', { size: 16 })}<span>${esc(vm.name)}</span></button>
      <div class="detail-head"><div><h1>${tr("Change size of {2}", {2: esc(vm.name)})}</h1>
        <p class="muted plan-line">${tr("Now: {3} {4}, {5} memory, {6} GB disk. Your plan allows this server up to {7} cores, {8} memory and {9} GB disk.", {3: cur.cores, 4: cur.cores === 1 ? tr('core') : tr('cores'), 5: gb(cur.memoryMb), 6: cur.diskGb, 7: max.cores, 8: gb(max.memoryMb), 9: max.diskGb})}</p>
      </div></div>
      <form id="resize-form" class="create-form" novalidate>
        <fieldset>
          <legend>${tr("New size")}</legend>
          <div class="grid-3">
            <label>${tr("CPU cores")}
              <input name="cores" type="number" min="1" max="${Math.max(max.cores, cur.cores)}" value="${cur.cores}" required>
            </label>
            <label>${tr("Memory")}
              <select name="memoryMb">
                ${steps.map((m) => `<option value="${m}" ${m === cur.memoryMb ? 'selected' : ''}>${gb(m)}${m === cur.memoryMb ? ' (now)' : ''}</option>`).join('')}
              </select>
              ${windows ? `<span class="hint">${tr("Windows needs at least 2 GB.")}</span>` : ''}
            </label>
            <label>${tr("Disk (GB)")}
              <input name="diskGb" type="number" min="${cur.diskGb}" max="${Math.max(max.diskGb, cur.diskGb)}" value="${cur.diskGb}" required>
              <span class="hint">${tr("Can only grow; this can't be undone.")}</span>
            </label>
          </div>
          ${running ? `
            <label class="check">
              <input type="checkbox" name="restart" checked>
              <span>${tr("Restart the server now")}
                <span class="muted">${tr("New CPU and memory settings take effect only when the panel restarts the server. Without this, they wait for the next restart. A larger disk works right away.")}</span>
              </span>
            </label>` : `<p class="muted small">${tr("The server is stopped; the new size applies when you start it.")}</p>`}
          ${windows ? `<p class="muted small">${tr("For Windows, the panel also extends drive C: into the new disk space while the server is running.")}</p>`
            : `<p class="muted small">${tr("Linux cloud images use new disk space automatically after the next restart.")}</p>`}
        </fieldset>
        <p id="resize-error" class="form-error" role="alert"></p>
        <div class="row">
          <button class="btn primary" id="resize-submit">${tr("Apply")}</button>
          <button type="button" class="btn ghost" data-back-to-server>${tr("Cancel")}</button>
        </div>
      </form>
    </div>`;
  state.resizeFrom = cur;
}

async function submitResize(form) {
  const err = $('#resize-error');
  err.textContent = '';
  if (!form.reportValidity()) return;
  const cur = state.resizeFrom;
  const body = {};
  const cores = Number(form.cores.value);
  const memoryMb = Number(form.memoryMb.value);
  const diskGb = Number(form.diskGb.value);
  if (cores !== cur.cores) body.cores = cores;
  if (memoryMb !== cur.memoryMb) body.memoryMb = memoryMb;
  if (diskGb !== cur.diskGb) body.diskGb = diskGb;
  if (!Object.keys(body).length) { err.textContent = tr("Nothing changed."); return; }
  if (body.diskGb && !(await confirmAction(tr("Grow the disk to {0} GB? Disks can't be made smaller again.", {0: diskGb}), tr("Grow disk")))) return;
  body.restart = !!form.restart?.checked;
  const button = $('#resize-submit');
  button.disabled = true;
  try {
    const vmid = state.detail.vmid;
    const r = await api(`/api/vms/${vmid}/resize`, { method: 'POST', body });
    const notes = [r.restartTask ? tr("Restarting to apply the new size.") : r.pendingRestart ? tr("CPU and memory take effect at the next restart from the panel.") : tr("Size changed.")];
    let kind;
    if (r.windowsDisk === 'extended') notes.push(tr("Drive C: was extended."));
    if (r.windowsDisk === 'blocked') { notes.push(tr("Windows can't extend drive C: because another partition (usually Recovery) sits behind it. Extend it in Disk Management after moving that partition.")); kind = 'warn'; }
    if (r.windowsDisk === 'not-running' || r.windowsDisk === 'failed') { notes.push(tr("Extend drive C: in Windows Disk Management to use the new space.")); kind = 'warn'; }
    toast(notes.join(' '), kind);
    await loadList();
    select(vmid);
  } catch (ex) {
    err.textContent = ex.message;
    button.disabled = false;
  }
}

// ---------- reinstall --------------------------------------------------------
async function openReinstall() {
  const listed = state.vms.find((v) => v.vmid === state.selected);
  const vm = state.detail?.vmid === state.selected ? { ...listed, ...state.detail } : listed;
  if (!vm) return;
  state.detail = vm;
  state.view = 'reinstall';
  $('#detail').innerHTML = `<div class="detail-inner"><p class="muted">${tr("Loading…")}</p></div>`;
  try {
    state.templates = await api('/api/templates');
    if (state.view === 'reinstall') renderReinstall(vm);
  } catch (err) { fail(err); }
}

function renderReinstall(vm) {
  const name = vm.name;
  // a container is reinstalled from a container image, a VM from a VM template
  state.templates = state.templates.filter((t) => (t.kind === 'container') === (vm.type === 'lxc'));
  const fits = (t) => !vm.diskGb || t.minDiskGb <= vm.diskGb;
  const current = state.templates.find((t) => t.id === vm.templateId && fits(t));
  const first = current ?? state.templates.find(fits);
  const head = `
    <button class="link-btn" data-back-to-server>${icon('back', { size: 16 })}<span>${esc(name)}</span></button>
    <div class="detail-head"><div><h1>${tr("Reinstall {2}", {2: esc(name)})}</h1></div></div>`;

  if (!first) {
    $('#detail').innerHTML = `<div class="detail-inner">${head}
      <div class="pending"><p>${tr("No image fits this server's disk ({1} GB).", {1: esc(vm.diskGb)})}</p>
      <p class="muted">${tr("Contact support.")}</p></div></div>`;
    return;
  }

  $('#detail').innerHTML = `
    <div class="detail-inner">${head}
      <div class="notice warn reinstall-notice">
        <p><strong>${tr("Everything on {1} will be erased", {1: esc(name)})}</strong>${tr(", including all snapshots{2}. The server keeps its name, ID{3} and usually its network address. It is stopped for the reinstall.", {2: state.account.tailscale ? tr(' and any Tailscale connection') : '', 3: vm.cores ? tr(", size ({0} {1}, {2} memory, {3} GB disk)", {0: esc(vm.cores), 1: vm.cores === 1 ? tr('core') : tr('cores'), 2: esc(bytes(vm.maxmem)), 3: esc(vm.diskGb)}) : tr(', size')})}</p>
      </div>
      <form id="reinstall-form" class="create-form" novalidate>
        <fieldset>
          <legend>${tr("Image")}</legend>
          <div class="choices">
            ${state.templates.map((t) => `
              <label class="choice">
                <input type="radio" name="templateId" value="${t.id}" ${t === first ? 'checked' : ''} ${fits(t) ? '' : 'disabled'}>
                ${imageIcon(t)}
                <span><strong>${esc(t.name)}</strong>
                <span class="muted">${t.id === vm.templateId ? tr("Current image") : fits(t) ? tr("Needs at least {0} GB disk", {0: t.minDiskGb}) : tr("Needs {0} GB, more than this server has", {0: t.minDiskGb})}</span></span>
              </label>`).join('')}
          </div>
        </fieldset>

        <fieldset>
          <legend>${tr("New sign-in")}</legend>
          <div class="grid-2">
            <label data-os="cloudinit">${tr("Username")}
              <input name="username" required maxlength="32" pattern="[a-z_][a-z0-9_\\-]*"
                     value="${esc(first.setup !== 'cloudinit' ? 'admin' : (first.defaultUser || 'admin'))}" autocomplete="off">
            </label>
            <div data-os="windows container" class="fixed-user">
              <span class="label">${tr("User")}</span>
              <span class="mono" id="windows-user"></span>
            </div>
          </div>
          <label>${tr("Password")}
            <span class="with-button">
              <input name="password" type="password" minlength="12" maxlength="200" autocomplete="new-password">
              <button type="button" class="btn" data-generate>${tr("Generate")}</button>
            </span>
            <span class="hint" data-os="cloudinit container">${tr("At least 12 characters. Leave empty if you only want to sign in with an SSH key.")}</span>
            <span class="hint" data-os="windows">${tr("At least 12 characters with three of: lowercase, uppercase, numbers, symbols.")}</span>
          </label>
          <label data-os="cloudinit container">${tr("SSH public keys")}
            <textarea name="sshKeys" rows="3" spellcheck="false" placeholder="ssh-ed25519 AAAA… you@laptop"></textarea>
            <span class="hint">${tr("Optional. One key per line.")}</span>
          </label>
        </fieldset>

        <fieldset>
          <legend>${tr("Confirm")}</legend>
          <label><span>${tr("Type")} <span class="mono">${esc(name)}</span> ${tr("to confirm")}</span>
            <input name="confirm" required autocomplete="off" spellcheck="false">
          </label>
        </fieldset>

        <p id="reinstall-error" class="form-error" role="alert"></p>
        <div class="row">
          <button class="btn danger" id="reinstall-submit" disabled>${tr("Erase and reinstall")}</button>
          <button type="button" class="btn ghost" data-back-to-server>${tr("Cancel")}</button>
        </div>
      </form>
    </div>`;
  const form = $('#reinstall-form');
  applyTemplateMode(form, first);
  form.confirm.addEventListener('input', () => {
    $('#reinstall-submit').disabled = form.confirm.value.trim() !== name;
  });
}

async function submitReinstall(form) {
  const err = $('#reinstall-error');
  err.textContent = '';
  if (form.confirm.value.trim() !== state.detail?.name) return;
  if (!form.reportValidity()) return;
  const tpl = findTemplate(form.templateId.value);
  const windows = tpl?.setup === 'windows';
  const body = { templateId: tpl.id };
  if (form.password.value) body.password = form.password.value;
  if (!windows) {
    if (tpl.setup === 'cloudinit') body.username = form.username.value.trim();
    if (form.sshKeys.value.trim()) body.sshKeys = form.sshKeys.value.trim();
  }
  const button = $('#reinstall-submit');
  button.disabled = true;
  try {
    const vmid = state.detail.vmid;
    await api(`/api/vms/${vmid}/reinstall`, { method: 'POST', body });
    toast(tr("Reinstalling {0}", {0: state.detail.name}));
    await loadList();
    select(vmid);
  } catch (ex) {
    err.textContent = ex.message;
    button.disabled = false;
  }
}

async function submitCreate(form) {
  const err = $('#create-error');
  err.textContent = '';
  if (!form.reportValidity()) {
    // Safety net: never fail silently, even if the browser can't point at the field.
    const bad = [...form.querySelectorAll('input, select, textarea')].find((f) => !f.disabled && !f.checkValidity());
    const label = bad?.closest('label')?.firstChild?.textContent?.trim() || bad?.name || 'a field';
    err.textContent = tr("Check {0}: {1}", {0: label, 1: bad?.validationMessage || 'the value is not valid'});
    return;
  }
  const tpl = findTemplate(form.templateId.value);
  const windows = tpl?.setup === 'windows';
  const password = form.password.value;
  const sshKeys = windows ? '' : form.sshKeys.value.trim();
  if (!password && !sshKeys) {
    err.textContent = windows
      ? tr("Set a password for the Administrator account.")
      : tr("Set a password or add an SSH key so you can sign in to the server.");
    return;
  }
  const body = {
    templateId: tpl.id,
    hostname: form.hostname.value.trim(),
    ...(tpl.setup === 'cloudinit' ? { username: form.username.value.trim() } : {}),
    cores: Number(form.cores.value),
    memoryMb: Number(form.memoryMb.value),
    diskGb: Number(form.diskGb.value),
    ...(password ? { password } : {}),
    ...(sshKeys ? { sshKeys } : {}),
  };
  const button = $('#create-submit');
  button.disabled = true;
  try {
    const { vmid } = await api('/api/vms', { method: 'POST', body });
    toast(tr("Setting up {0}", {0: body.hostname}));
    state.account = await api('/api/account');
    await loadList();
    await select(vmid);
  } catch (ex) {
    err.textContent = ex.message;
    button.disabled = false;
  }
}

async function deleteServer(vm) {
  const answer = await promptText(tr("Type {0} to delete “{1}”", {0: vm.vmid, 1: vm.name}), {
    hint: tr("The server, its disks and all snapshots are deleted permanently."),
    okLabel: tr("Delete server"),
    pattern: String(vm.vmid),
    danger: true,
  });
  if (answer !== String(vm.vmid)) return;
  try {
    const { removed } = await api(`/api/vms/${vm.vmid}`, { method: 'DELETE' });
    toast(removed ? tr("{0} removed", {0: vm.name}) : tr("Deleting {0}", {0: vm.name}));
    state.account = await api('/api/account');
    await loadList();
    if (removed) {
      await openHome();
    } else {
      await loadDetail();
    }
  } catch (err) { fail(err); }
}

// Map nodes, server rows and "back" links: open a server or a view.
function openTarget(el) {
  if (el.dataset.vmid) return select(Number(el.dataset.vmid));
  if (el.dataset.open === 'overview') return openHome();
  if (el.dataset.open === 'vpn') return openVpn();
}
$('#detail').addEventListener('click', (e) => {
  const el = e.target.closest('[data-vmid], [data-open]');
  if (el && $('#detail').contains(el)) openTarget(el);
});
$('#detail').addEventListener('keydown', (e) => {
  // SVG map nodes aren't buttons; give them button keys.
  if (e.key !== tr("Enter") && e.key !== ' ') return;
  const el = e.target.closest('.map-node[data-vmid], .map-node[data-open]');
  if (!el) return;
  e.preventDefault();
  openTarget(el);
});

$('#sidebar-toggle').addEventListener('click', () => {
  const open = $('#app-view').classList.toggle('nav-open');
  $('#sidebar-toggle').setAttribute('aria-expanded', String(open));
});
// Close the mobile menu after choosing something in it.
$('.sidebar').addEventListener('click', (e) => {
  if (e.target.closest('.nav-item, .unit')) {
    $('#app-view').classList.remove('nav-open');
    $('#sidebar-toggle').setAttribute('aria-expanded', 'false');
  }
});

$('#rack-actions').addEventListener('click', (e) => {
  if (e.target.closest('#nav-overview')) openHome();
  if (e.target.closest('#new-server')) openCreate();
  if (e.target.closest('#vpn-access')) openVpn();
});

function renderLinuxTerminal(body, vm) {
  const { vmid } = vm;
  const running = vm.status === 'running';
  body.innerHTML = `
      <section class="linux-terminal-card">
        <div class="linux-terminal-bar">
          <span class="linux-terminal-status" data-state="closed" role="status">${running ? tr('Disconnected') : tr('Start the server to open its console.')}</span>
          <button class="btn linux-terminal-disconnect" ${running ? '' : 'disabled'}>${tr('Connect')}</button>
        </div>
        <div class="linux-terminal-frame" ${vm.status === 'running' ? '' : 'hidden'}>
          <div class="linux-terminal-screen"></div>
        </div>
      </section>`;
  const screen = $('.linux-terminal-screen');
  const status = $('.linux-terminal-status');
  const disconnect = $('.linux-terminal-disconnect');
  const observer = new MutationObserver(() => {
    if (!screen.isConnected) dispose();
  });
  observer.observe($('#detail'), { childList: true, subtree: true });
  let close;
  let connecting = false;
  function dispose() {
    observer.disconnect();
    close?.();
    if (closeLinuxSession === dispose) {
      closeLinuxSession = null;
      terminalSelection = null;
      renderList();
    }
  }
  closeLinuxSession = dispose;
  function showStatus(next, message) {
    status.dataset.state = next;
    status.textContent = tr(message);
    disconnect.textContent = tr(close ? 'Disconnect' : 'Connect');
    disconnect.disabled = connecting || !running;
  }

  disconnect.addEventListener('click', async () => {
    if (close) {
      close();
      close = null;
      terminalSelection = null;
      showStatus('closed', 'Disconnected');
      return;
    }
    if (connecting || !running) return;
    connecting = true;
    terminalSelection = vmid;
    showStatus('connecting', 'Connecting…');
    try {
      let stylesheet = document.getElementById('xterm-styles');
      if (!stylesheet) {
        stylesheet = document.createElement('link');
        stylesheet.id = 'xterm-styles';
        stylesheet.rel = 'stylesheet';
        stylesheet.href = '/vendor/xterm/css/xterm.css';
        document.head.append(stylesheet);
      }
      if (!stylesheet.sheet) await new Promise((resolve, reject) => {
        stylesheet.addEventListener('load', resolve, { once: true });
        stylesheet.addEventListener('error', () => {
          stylesheet.remove();
          reject(new Error('Could not load xterm stylesheet'));
        }, { once: true });
      });
      const { mountTerminal } = await import('/terminal-session.js?v=20261222-terminal-5');
      await document.fonts.load('14px "eGeek Terminal Mono"', '\uE0B0').catch(() => {});
      if (closeLinuxSession !== dispose || !screen.isConnected) return;
      close = mountTerminal(screen, vmid, (result) => {
        if (result !== 'connected') {
          close = null;
          terminalSelection = null;
        }
        showStatus(result, result === 'connected' ? 'Connected'
          : result === 'closed' ? 'Disconnected' : 'Could not open Linux terminal.');
      });
      connecting = false;
      showStatus('connecting', 'Connecting…');
    } catch {
      connecting = false;
      if (closeLinuxSession !== dispose) return;
      terminalSelection = null;
      showStatus('failed', 'Could not open Linux terminal.');
    }
  });
}

window.addEventListener('pagehide', closeLinuxView);

// ---------- VPN access -------------------------------------------------------
function ago(unixSeconds) {
  if (unixSeconds == null) return 'unknown';
  if (!unixSeconds) return tr("Never");
  const s = Math.max(0, Date.now() / 1000 - unixSeconds);
  if (s < 180) return tr("Connected now");
  if (s < 3600) return tr("{0} minutes ago", {0: Math.round(s / 60)});
  if (s < 86400) return tr("{0} hours ago", {0: Math.round(s / 3600)});
  return new Date(unixSeconds * 1000).toLocaleDateString(getLocale());
}

async function openVpn() {
  state.view = 'vpn';
  state.newDevice = null;
  history.replaceState(null, '', '#vpn');
  renderList();
  $('#detail').innerHTML = `<div class="detail-inner"><p class="muted">${tr("Loading…")}</p></div>`;
  await loadVpn();
}

async function loadVpn() {
  try {
    state.vpn = await api('/api/vpn');
    if (state.view === 'vpn') renderVpn();
  } catch (err) { fail(err); }
}

function renderVpn() {
  const v = state.vpn;
  const nd = state.newDevice;
  const full = v.devices.length >= v.maxDevices;

  const newDevice = nd ? `
    <section class="new-device" aria-labelledby="nd-title">
      <h2 id="nd-title">${tr("“{0}” is ready to connect", {0: esc(nd.device.name)})}</h2>
      <p><strong>${tr("This is the only time the key for this device is shown.")}</strong>
        ${tr("Download the file or scan the code now. If you lose it, remove the device and add it again.")}</p>
      <div class="nd-grid">
        <div class="qr" aria-label="${tr("QR code with the VPN configuration")}">${nd.qrSvg}</div>
        <div>
          <ol class="steps">
            <li>${tr("Install the WireGuard app on the device (wireguard.com/install).")}</li>
            <li><strong>${tr("Phone:")}</strong> ${tr("tap “+”, then “Scan from QR code”.")}<br>
                <strong>${tr("Computer:")}</strong> ${tr("“Import tunnel(s) from file” and choose the downloaded file.")}</li>
            <li>${tr('Activate the tunnel. Your servers are now reachable at their private addresses ({0}).', {0: esc(v.network)})}</li>
          </ol>
          <div class="row">
            <button class="btn primary" data-download-conf>${tr("Download configuration")}</button>
            <button class="btn ghost" data-dismiss-device>${tr("Done")}</button>
          </div>
        </div>
      </div>
      <details><summary>${tr("Show configuration as text")}</summary><pre class="conf">${esc(nd.config)}</pre></details>
    </section>` : '';

  $('#detail').innerHTML = `
    <div class="detail-inner">
      <div class="detail-head"><div>
        <h1>${tr("VPN access")}</h1>
        <p class="muted plan-line">${tr("Connect your computer or phone securely to your private network")}
          <span class="mono">${esc(v.network)}</span>${tr(", for example to use Remote Desktop or SSH on your servers. Only traffic to your servers goes through the VPN.")}</p>
      </div></div>

      ${newDevice}

      <h2 class="h2">${tr("Your devices")}</h2>
      ${v.devices.length ? `
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>${tr("Device")}</th><th>${tr("VPN address")}</th><th>${tr("Last connected")}</th><th><span class="sr-only">${tr("Remove")}</span></th></tr></thead>
            <tbody>
              ${v.devices.map((d) => `
                <tr>
                  <td>${esc(d.name)}</td>
                  <td class="mono">${esc(d.address)}</td>
                  <td>${d.lastHandshake && Date.now() / 1000 - d.lastHandshake < 180
                    ? `<span class="led running"></span> ` : ''}${esc(ago(d.lastHandshake))}</td>
                  <td class="actions"><button class="btn danger" data-remove-device="${d.id}" data-name="${esc(d.name)}">${tr("Remove")}</button></td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>` : `<p class="muted">${tr("No devices yet. Add your laptop or phone below.")}</p>`}

      <h2 class="h2">${tr("Add a device")}</h2>
      ${full ? `<p class="muted">${tr("You have {0} of {1} devices. Remove one to add another.", {0: v.maxDevices, 1: v.maxDevices})}</p>` : `
        <form id="vpn-form" class="vpn-form" novalidate>
          <label>${tr("Device name")}
            <input name="name" required maxlength="40" pattern="[\\w .()\\-]+" placeholder="${tr("e.g. Office laptop")}" autocomplete="off">
          </label>
          <button class="btn primary">${tr("Add device")}</button>
        </form>
        <p id="vpn-error" class="form-error" role="alert"></p>`}
    </div>`;
}

$('#detail').addEventListener('submit', async (e) => {
  if (e.target.id !== 'vpn-form') return;
  e.preventDefault();
  const form = e.target;
  const err = $('#vpn-error');
  err.textContent = '';
  if (!form.reportValidity()) return;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    state.newDevice = await api('/api/vpn/devices', { method: 'POST', body: { name: form.name.value.trim() } });
    toast(tr("{0} added", {0: state.newDevice.device.name}));
    state.vpn = await api('/api/vpn');
    renderVpn();
  } catch (ex) {
    err.textContent = ex.message;
    button.disabled = false;
  }
});

$('#detail').addEventListener('click', async (e) => {
  const t = e.target.closest('button');
  if (!t || state.view !== 'vpn') return;

  if (t.hasAttribute('data-download-conf')) {
    const nd = state.newDevice;
    const file = `${nd.device.name.replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '') || 'vpn'}.conf`;
    const url = URL.createObjectURL(new Blob([nd.config], { type: 'text/plain' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: file });
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  if (t.hasAttribute('data-dismiss-device')) {
    state.newDevice = null; // drop the private key from memory
    renderVpn();
  }

  if (t.dataset.removeDevice) {
    if (!(await confirmAction(tr("Remove “{0}”? It can no longer connect to your network.", {0: t.dataset.name}), tr("Remove")))) return;
    try {
      await api(`/api/vpn/devices/${t.dataset.removeDevice}`, { method: 'DELETE' });
      toast(tr("{0} removed", {0: t.dataset.name}));
      state.vpn = await api('/api/vpn');
      renderVpn();
    } catch (err) { fail(err); }
  }
});

$('#detail').addEventListener('click', (e) => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.hasAttribute('data-open-create')) openCreate();
  if (t.hasAttribute('data-cancel-create')) openHome();
  if (t.hasAttribute('data-generate')) {
    const input = t.closest('form').password;
    input.value = generatePassword();
    input.type = 'text';
  }
  if (t.hasAttribute('data-extend')) { extendExpiry(); return; }
  if (t.hasAttribute('data-reinstall')) openReinstall();
  if (t.hasAttribute('data-resize')) openResize();
  if (t.hasAttribute('data-back-to-server') && state.detail) select(state.detail.vmid);
  if (t.hasAttribute('data-delete-server')) {
    const vm = state.vms.find((v) => v.vmid === state.selected);
    if (vm) deleteServer(state.detail?.vmid === vm.vmid ? { ...vm, ...state.detail, name: vm.name } : vm);
  }
});

$('#detail').addEventListener('change', (e) => {
  const reinstall = e.target.closest('#reinstall-form');
  if (reinstall && e.target.name === 'templateId') {
    const tpl = findTemplate(e.target.value);
    if (tpl && !reinstall.username.dataset.edited && tpl.setup === 'cloudinit') reinstall.username.value = tpl.defaultUser || 'admin';
    if (tpl) applyTemplateMode(reinstall, tpl);
    return;
  }
  const form = e.target.closest('#create-form');
  if (!form) return;
  if (e.target.name === 'templateId') onTemplateChange(form);
});
$('#detail').addEventListener('input', (e) => {
  if (e.target.name === 'username') e.target.dataset.edited = '1';
});
$('#detail').addEventListener('submit', (e) => {
  if (e.target.id === 'reinstall-form') {
    e.preventDefault();
    submitReinstall(e.target);
    return;
  }
  if (e.target.id === 'resize-form') {
    e.preventDefault();
    submitResize(e.target);
    return;
  }
  if (e.target.id !== 'create-form') return;
  e.preventDefault();
  submitCreate(e.target);
});

// ---------- account ----------------------------------------------------------
function openAccount() {
  state.view = 'account';
  state.selected = null;
  history.replaceState(null, '', '#account');
  renderList();
  $('#detail').innerHTML = `
    <div class="page">
      <header class="page-head">
        <div>
          <h1>${tr("Account")}</h1>
          <p class="lede">${tr("Signed in as {0}.", {0: esc(state.me.email)})}</p>
        </div>
      </header>
      <div id="security"></div>
      <div id="passkeys" class="account-section"></div>
      <div id="ssh-account" class="account-section"></div>
      ${state.account.panelVersion ? `
        <section class="security-card about-panel">
          <div>
            <h2 class="twofa-title">${tr("About this panel")}</h2>
            <p class="muted">${tr("You're using version")} <span class="mono">${esc(state.account.panelVersion)}</span>.</p>
          </div>
        </section>` : ''}
    </div>`;
  renderSecurity($('#security'), { email: state.me.email });
  renderPasskeys($('#passkeys'));
  renderAccountSshKeys($('#ssh-account'));
}

async function renderAccountSshKeys(container) {
  container.innerHTML = `<p class="muted">${tr("Loading SSH keys…")}</p>`;
  try {
    const keys = await accountSshKeys();
    container.innerHTML = `
      <section class="security-card ssh-account-card">
        <div class="wide"><h2 class="twofa-title">${tr("SSH keys")}</h2>
          <p class="muted">${tr("Add public keys that you can install on your Linux servers.")}</p>
          ${keys.length ? `<div class="ssh-key-list">${keys.map((key) => `<div class="ssh-key-row">
            <div><strong>${esc(key.name)}</strong><div class="mono small">${esc(key.fingerprint)}</div></div>
            <button class="btn danger" data-delete-account-key="${key.id}" data-key-name="${esc(key.name)}">${tr("Delete")}</button>
          </div>`).join('')}</div>` : `<p class="muted">${tr("No SSH keys saved.")}</p>`}
          <form id="ssh-key-form" class="ssh-key-form">
            <label>${tr("Key name")}<input name="name" maxlength="80" required placeholder="${tr("Office laptop")}"></label>
            <label>${tr("OpenSSH public key")}<textarea name="publicKey" rows="3" maxlength="16000" required placeholder="ssh-ed25519 AAAA… user@computer"></textarea></label>
            <button class="btn primary">${tr("Add SSH key")}</button>
          </form>
        </div>
      </section>`;
  } catch (err) { container.innerHTML = ''; fail(err); }
}

$('#detail').addEventListener('submit', async (e) => {
  if (e.target.id !== 'ssh-key-form') return;
  e.preventDefault();
  const form = e.target;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    await api('/api/account/ssh-keys', { method: 'POST', body: {
      name: form.name.value.trim(), publicKey: form.publicKey.value.trim(),
    } });
    state.sshKeys = null;
    toast(tr("SSH key added"));
    renderAccountSshKeys($('#ssh-account'));
  } catch (err) { fail(err); button.disabled = false; }
});

$('#detail').addEventListener('click', async (e) => {
  const button = e.target.closest('[data-delete-account-key]');
  if (!button) return;
  if (!(await confirmAction(tr("Delete “{0}” from your account?", {0: button.dataset.keyName}), tr("Delete")))) return;
  try {
    await api(`/api/account/ssh-keys/${button.dataset.deleteAccountKey}`, { method: 'DELETE' });
    state.sshKeys = null;
    toast(tr("SSH key deleted"));
    renderAccountSshKeys($('#ssh-account'));
  } catch (err) { fail(err); }
});
$('#nav-account').addEventListener('click', openAccount);

// ---------- boot -----------------------------------------------------------
async function startApp(me) {
  resetAccountState();
  await brandReady; // product name and own OS icons before the first render
  state.me = me;
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  $('#account-email').textContent = me.email;

  state.account = await api('/api/account').catch(() => ({ canCreate: false }));
  const pv = $('#panel-version');
  pv.hidden = !state.account.panelVersion;
  pv.textContent = state.account.panelVersion ? tr("Version {0}", {0: state.account.panelVersion}) : '';
  await loadList().catch(fail);

  if (location.hash === '#new' && state.account.canCreate) {
    await openCreate();
  } else if (location.hash === '#account') {
    openAccount();
  } else if (location.hash === '#vpn' && state.account.vpn?.enabled) {
    await openVpn();
  } else {
    const fromHash = Number(location.hash.slice(1));
    if (state.vms.some((v) => v.vmid === fromHash)) await select(fromHash);
    else await openHome();
  }

  // Every 10 s normally, every 5 s while a server is being created or deleted.
  clearInterval(state.poll);
  let tick = 0;
  state.poll = setInterval(async () => {
    if (document.hidden) return;
    tick += 1;
    const pending = state.vms.some((v) => v.state === 'creating' || v.state === 'deleting' || v.state === 'restoring');
    if (!pending && tick % 2) return;

    const before = new Map(state.vms.map((v) => [v.vmid, `${v.state}/${v.status}/${v.progress}/${v.restoreJob?.step}/${v.restoreJob?.state}`]));
    await loadList().catch(() => {});
    if (pending) state.account = await api('/api/account').catch(() => state.account);

    if (state.view === 'overview') {
      // Redraw only when something visible changed (keeps keyboard focus otherwise).
      const after = state.vms.map((v) => `${v.vmid}/${v.state}/${v.status}/${v.progress}/${v.restoreJob?.step}/${v.restoreJob?.state}`).join();
      if (after !== [...before].map(([id, v]) => `${id}/${v}`).join()) renderHome();
      return;
    }
    if (state.view !== 'server' || !state.selected) return;

    const now = state.vms.find((v) => v.vmid === state.selected);
    if (!now) {
      // e.g. finished deleting
      openHome();
      return;
    }
    const changed = before.get(now.vmid) !== `${now.state}/${now.status}/${now.progress}/${now.restoreJob?.step}/${now.restoreJob?.state}`;
    if (changed && !state.busy.has(now.vmid) && (now.state !== 'ready' || !state.detail || state.tab === 'overview')) loadDetail();
  }, 5_000);
}

// ---------- invitation link (#invite=<token>) --------------------------------
// The token is after "#", so it never reaches the server's logs; it's sent in
// the request body and removed from the address bar right away.
async function showInvitation(token) {
  history.replaceState(null, '', location.pathname);
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
  $('#login-form').hidden = true;
  const box = $('#login-2fa');
  box.hidden = false;
  box.innerHTML = `<p class="muted">${tr("Checking your invitation…")}</p>`;

  let check;
  try { check = await api('/api/invite/check', { method: 'POST', body: { token } }); } catch { check = { valid: false }; }
  if (!check.valid) {
    box.innerHTML = `
      <div class="twofa">
        <h2 class="twofa-title">${check.reason === 'expired' ? tr("This invitation has expired") : tr("This link is not valid")}</h2>
        <p class="muted">${check.reason === 'expired'
          ? tr("Invitation links work for 3 days. Ask your provider to send a new one.")
          : tr("It may have been used already or replaced by a newer invitation. Ask your provider for a new one, or sign in if you have already set your password.")}</p>
        <button class="btn primary wide" data-to-signin>${tr("Go to sign-in")}</button>
      </div>`;
    box.querySelector('[data-to-signin]').onclick = () => showLogin();
    return;
  }

  box.innerHTML = `
    <form class="twofa" id="invite-form" novalidate>
      <h2 class="twofa-title">${tr("Set your password")}</h2>
      <p class="muted">${tr("Welcome! Choose a password for")} <strong>${esc(check.email)}</strong>${tr(". You'll use it with this email to sign in.")}</p>
      <input type="email" name="username" value="${esc(check.email)}" autocomplete="username" hidden>
      <label>${tr("New password")}
        <input name="password" type="password" required minlength="12" maxlength="200" autocomplete="new-password">
        <span class="hint">${tr("At least 12 characters. A passphrase of several words works well.")}</span>
      </label>
      <label>${tr("Repeat the password")}
        <input name="password2" type="password" required minlength="12" maxlength="200" autocomplete="new-password">
      </label>
      ${check.requireTotp ? `<p class="muted small">${tr("At your first sign-in you'll also set up two-factor authentication with an authenticator app.")}</p>` : ''}
      <p class="form-error" role="alert"></p>
      <button class="btn primary wide">${tr("Set password")}</button>
    </form>`;
  const form = box.querySelector('#invite-form');
  form.password.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = form.querySelector('.form-error');
    err.textContent = '';
    if (!form.reportValidity()) return;
    if (form.password.value !== form.password2.value) {
      err.textContent = tr("The two passwords don't match.");
      return;
    }
    const b = form.querySelector('.btn.primary');
    b.disabled = true;
    try {
      const r = await api('/api/invite/accept', { method: 'POST', body: { token, password: form.password.value } });
      showLogin();
      $('#login-form [name=email]').value = r.email;
      $('#login-form [name=password]').focus();
      $('#login-error').textContent = '';
      toast(tr("Your password is set. Sign in now."));
    } catch (ex) {
      err.textContent = ex.message;
      b.disabled = false;
    }
  };
}

const inviteToken = /^#invite=([A-Za-z0-9_-]{40,60})$/.exec(location.hash)?.[1];
if (inviteToken) {
  showInvitation(inviteToken);
} else {
  api('/api/auth/session').then((session) => {
    if (session.authenticated) startApp(session.user);
    else showLogin();
  }).catch((err) => {
    showLogin();
    fail(err);
  });
}
