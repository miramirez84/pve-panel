import { t as tr, translateError, getLocale } from '/shared/i18n.js?v=20261219-1';
// Passkeys in the browser: sign-in, and the "Passkeys" card on the account page.
// Uses @simplewebauthn/browser (served by the panel under /vendor/webauthn/).

import { startRegistration, startAuthentication, browserSupportsWebAuthn } from '/vendor/webauthn/index.js';
import { api, esc, toast, fail, confirmAction, promptText } from '/shared/ui.js?v=20261219-1';

/** Can this browser use passkeys here (needs WebAuthn and a secure context)? */
export const passkeysSupported = () => window.isSecureContext && browserSupportsWebAuthn();

// The browser's own messages for "cancelled" or "timed out" are not helpful to show.
function friendly(err, action) {
  if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') return null; // user cancelled
  if (err?.name === 'InvalidStateError') return tr("This device already has a passkey for your account.");
  if (err?.name === 'SecurityError') return tr("Passkeys need the panel to be opened by its domain name over https.");
  return tr("The passkey couldn't {0}: {1}", {0: action, 1: err?.message ?? err});
}

/** Sign-in with a passkey; resolves with the signed-in account, or null if cancelled. */
export async function signInWithPasskey() {
  const { options, key } = await api('/api/auth/passkey/options', { method: 'POST' });
  let response;
  try {
    response = await startAuthentication({ optionsJSON: options });
  } catch (err) {
    const msg = friendly(err, tr('be used'));
    if (msg) throw new Error(msg);
    return null;
  }
  return api('/api/auth/passkey/verify', { method: 'POST', body: { key, response } });
}

// A sensible default name, e.g. "Windows", "iPhone", "Mac"
function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux/.test(ua)) return 'Linux';
  return tr("Passkey");
}

async function addPasskey(container) {
  let opts = await api('/api/account/passkeys/options', { method: 'POST', body: {} }).catch((e) => e);
  if (opts instanceof Error) {
    if (!/password/i.test(opts.message)) return fail(opts);
    const password = await promptText(tr("Confirm with your password to add a passkey."), {
      type: 'password', okLabel: tr("Continue"), minLength: 1,
      hint: tr("You signed in a while ago. This makes sure it is really you."),
    });
    if (!password) return;
    try { opts = await api('/api/account/passkeys/options', { method: 'POST', body: { password } }); } catch (err) { return fail(err); }
  }
  let response;
  try {
    response = await startRegistration({ optionsJSON: opts.options });
  } catch (err) {
    const msg = friendly(err, tr('be created'));
    if (msg) toast(msg, 'error');
    return;
  }
  const name = await promptText(tr("Name this passkey"), {
    value: deviceName(), okLabel: tr("Save"), minLength: 1,
    hint: tr("So you can tell your passkeys apart, e.g. \"Laptop\" or \"YubiKey\"."),
  });
  try {
    const added = await api('/api/account/passkeys', { method: 'POST', body: { key: opts.key, response, name: name || deviceName() } });
    toast(tr("Passkey “{0}” added. Next time, choose “Sign in with a passkey”.", {0: added.name}));
    renderPasskeys(container);
  } catch (err) { fail(err); }
}

const when = (d) => (d ? new Date(`${d.replace(' ', 'T')}Z`).toLocaleDateString(getLocale()) : tr('Never'));

/** The "Passkeys" card on the account page. */
export async function renderPasskeys(container) {
  let data;
  try { data = await api('/api/account/passkeys'); } catch (err) { container.innerHTML = ''; return fail(err); }
  const usable = data.available && passkeysSupported();
  const list = data.passkeys;

  container.innerHTML = `
    <section class="security-card passkeys-card">
      <div>
        <h2 class="twofa-title">${tr("Passkeys {0}", {0: list.length ? `<span class="pill pill-running">${list.length}</span>` : `<span class="pill">${tr("None")}</span>`})}</h2>
        <p class="muted">${tr("Sign in with your fingerprint, face, device PIN or a security key instead of a password and code. Passkeys can't be phished: they only work on this panel's address.")}</p>
        ${!data.available ? `<p class="small warn-text">${tr("Passkeys need the panel to be opened by its domain name over https (or on localhost).")}</p>`
          : !passkeysSupported() ? `<p class="small warn-text">${tr("This browser can’t use passkeys here.")}</p>` : ''}
        ${list.length ? `
          <ul class="passkey-list">
            ${list.map((p) => `
              <li data-passkey="${esc(p.id)}">
                <div>
                  <strong>${esc(p.name)}</strong>
                  <span class="muted small">${tr("{2} · added {3} · last used {4}", {2: p.synced ? tr("Synced passkey") : tr("This device or security key"), 3: esc(when(p.createdAt)), 4: esc(when(p.lastUsedAt))})}</span>
                </div>
                <div class="row">
                  <button class="btn ghost" data-rename-passkey>${tr("Rename")}</button>
                  <button class="btn danger" data-remove-passkey>${tr("Remove")}</button>
                </div>
              </li>`).join('')}
          </ul>` : ''}
      </div>
      <div class="row"><button class="btn primary" data-add-passkey ${usable ? '' : 'disabled'}>${tr("Add a passkey")}</button></div>
    </section>`;

  container.querySelector('[data-add-passkey]').onclick = () => addPasskey(container);
  container.querySelectorAll('[data-passkey]').forEach((li) => {
    const id = li.dataset.passkey;
    const p = list.find((x) => x.id === id);
    li.querySelector('[data-rename-passkey]').onclick = async () => {
      const name = await promptText(tr("New name for this passkey"), { value: p.name, minLength: 1 });
      if (!name) return;
      try { await api(`/api/account/passkeys/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } }); renderPasskeys(container); } catch (err) { fail(err); }
    };
    li.querySelector('[data-remove-passkey]').onclick = async () => {
      if (!(await confirmAction(tr("Remove the passkey “{0}”? You can no longer sign in with it.", {0: p.name}), tr("Remove")))) return;
      try { await api(`/api/account/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast(tr("Passkey removed")); renderPasskeys(container); } catch (err) { fail(err); }
    };
  });
}
