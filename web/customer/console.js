import { t as tr, translateError, initLanguageControls } from '/shared/i18n.js?v=20261101-4';
import RFB from '/novnc/core/rfb.js';

initLanguageControls();

const vmid = Number(new URLSearchParams(location.search).get('vmid'));
const title = document.getElementById('console-title');
const led = document.getElementById('console-led');
const cad = document.getElementById('cad');
const paste = document.getElementById('paste');
const scaleMode = document.getElementById('scale-mode');
const scaleStorageKey = 'pve-panel-console-scale';
let rfb;

function getScaleMode() {
  return localStorage.getItem(scaleStorageKey) === 'fit' ? 'fit' : 'actual';
}

function applyScaleMode() {
  if (!rfb) return;
  rfb.scaleViewport = scaleMode.value === 'fit';
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
}

scaleMode.value = getScaleMode();

function setState(text, cls = '') {
  title.textContent = text;
  led.className = `led ${cls}`;
}

async function connect() {
  setState(tr("Connecting…"), 'busy');
  const res = await fetch(`/api/vms/${vmid}/console`, { method: 'POST', credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return setState(translateError(data.error) || tr("Could not open the console"));

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  rfb = new RFB(document.getElementById('screen'), `${proto}://${location.host}/api/console/${data.session}`, {
    credentials: { password: data.password },
  });
  rfb.resizeSession = false;
  applyScaleMode();

  rfb.addEventListener('connect', () => {
    setState(data.name || tr("Server {0}", {0: vmid}), 'running');
    document.title = tr("Console – {0}", {0: data.name || vmid});
    cad.disabled = false;
    paste.disabled = !navigator.clipboard?.readText;
    rfb.focus();
  });
  rfb.addEventListener('disconnect', (e) => {
    setState(e.detail.clean ? tr("Disconnected. Reload to reconnect.") : tr("Connection lost. Reload to reconnect."));
    cad.disabled = paste.disabled = true;
  });
  rfb.addEventListener('credentialsrequired', () => rfb.sendCredentials({ password: data.password }));
}

cad.addEventListener('click', () => rfb?.sendCtrlAltDel());

scaleMode.addEventListener('change', () => {
  localStorage.setItem(scaleStorageKey, scaleMode.value);
  applyScaleMode();
  rfb?.focus();
});

// Types clipboard text key by key; useful for pasting passwords into a login prompt.
paste.addEventListener('click', async () => {
  const text = await navigator.clipboard.readText().catch(() => '');
  for (const ch of text.slice(0, 2000)) {
    const cp = ch.codePointAt(0);
    const keysym = ch === '\n' ? 0xff0d : cp < 0x100 ? cp : 0x01000000 + cp;
    rfb.sendKey(keysym);
  }
  rfb.focus();
});

document.getElementById('fullscreen').addEventListener('click', () => {
  document.documentElement.requestFullscreen?.();
});

connect().catch((err) => setState(err.message));
