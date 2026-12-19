import { renderCustomerPublications as renderClient, clearCustomerPublications } from './customer-publications.js?v=20261219-1';
import { api, esc, fail, toast, confirmAction } from './ui.js?v=20261219-1';
import { t } from './i18n.js?v=20261219-1';

let generation = 0; let mounted;
export function clearPublicationViews() {
  clearCustomerPublications();
  generation += 1;
  if (mounted) mounted.replaceChildren();
  mounted = null;
}
const labels = { draft: 'Draft', ready: 'Ready to request', pending: 'Awaiting administrative review',
  activating: 'Activating', active: 'Active', changes_requested: 'Changes requested', rejected: 'Rejected',
  activation_error: 'Activation error', disabled: 'Disabled', disabling: 'Disabling', removing: 'Removing',
  retired: 'Retired', operation_error: 'Operation failed' };
const status = (p) => t(labels[p.state] || p.state);
const option = (v, label, current) => `<option value="${esc(v)}" ${v === current ? 'selected' : ''}>${esc(t(label))}</option>`;
function summary(p) {
  return `<h3>${esc(p.spec.name)}</h3><p><strong>${esc(p.spec.domain)}</strong> · ${esc(status(p))}</p>
    <p>${esc(p.spec.description)}</p><p>${esc(p.spec.domains.join(', '))}</p><p>${esc(t('Target VPS'))}: ${p.vmid} · ${esc(t('Application'))}: ${esc(p.spec.protocol)} · ${esc(t('Port'))} ${p.spec.port} · ${esc(p.spec.access)} · ${esc(t('Redirect HTTP to HTTPS'))}: ${p.spec.forceHttps ? esc(t('Yes')) : esc(t('No'))}</p>
    ${p.active ? `<p class="muted">${esc(t('Active version'))}: ${p.activeRevision} · VPS ${p.activeVmid} · ${esc(p.active.protocol)}:${p.active.port}</p>` : ''}
    ${p.verification ? `<p>${esc(t('Last check'))}: HTTP ${p.verification.httpStatus} · ${esc(p.verification.checkedAt)}<br>${esc(t('An HTTP response confirms reachability, not application health.'))}</p>` : ''}
    ${p.reason ? `<p>${esc(t('Administrative reason'))}: ${esc(p.reason)}</p>` : ''}
    ${p.error ? `<p role="alert">${esc(t(p.error))}</p>` : ''}
    ${p.jobs.filter((j) => j.error).map((j) => `<p role="alert">${esc(t(j.error))}</p>`).join('')}`;
}
export async function renderCustomerPublications(body, vmid) {
  clearPublicationViews(); mounted=body; return renderClient(body,vmid);
}

export async function renderAdminPublications(body) {
  clearPublicationViews(); mounted = body; const stamp = generation;
  const current = () => generation === stamp && body.isConnected;
  let selected = /^#publications\/([a-f0-9-]{36})$/.exec(location.hash)?.[1] || '';
  async function render() {
    try {
      const [rows, vms] = await Promise.all([api('/api/admin/publications'), api('/api/admin/vms')]); if (!current()) return;
      body.innerHTML = `<h2>Web publications</h2><p>Review requests before activation. Email notifications go to admin@egeek.cloud.</p><button class="btn" data-refresh>Refresh</button>
        <details><summary>VPS publication settings</summary><form id="web-vm-settings" class="publication-form">
        <label>VPS<select name="vmid" required><option value="">Select a VPS</option>${vms.filter((v) => v.userId).map((v) => `<option value="${v.vmid}">${v.vmid} · ${esc(v.name || v.label || '')}</option>`).join('')}</select></label>
        <label><input type="checkbox" name="enabled"> Enable web publications</label><div id="web-address-discovery"><button class="btn" type="button" data-detect-address disabled>Detect VM addresses</button><p class="muted" data-address-status role="status"></p><label hidden data-address-options>Detected private IPv4<select data-address-choice><option value="">Choose an address</option></select></label></div><label>Approved private IPv4<input name="address" placeholder="10.100.2.10" autocomplete="off"></label><p class="muted">Administration authorizes the exact VPS address here. Each check and activation sends that authorization securely to the connector. No per-customer connector configuration is needed. Leave the address empty only when disabled.</p><label>Quota<input type="number" name="quota" min="1" max="100" value="5"></label><p id="web-available"></p><button class="btn primary" type="submit">Save settings</button></form></details>
        <div class="table-wrap"><table class="table"><thead><tr><th>Application / domain</th><th>Customer / VPS</th><th>State</th><th>Review</th></tr></thead><tbody>${rows.map((p) => `<tr><td>${esc(p.spec.name)}<br>${esc(p.spec.domain)}</td><td>${esc(p.email || '')}<br>${p.vmid}</td><td>${esc(status(p))}</td><td><button class="btn" data-review="${esc(p.id)}">Details</button></td></tr>`).join('')}</tbody></table></div><section id="publication-review"></section>`;
      body.querySelector('[data-refresh]').onclick = render;
      const f = body.querySelector('#web-vm-settings');
      f.elements.enabled.onchange=()=>{f.elements.address.required=f.elements.enabled.checked;};
      let addressGeneration=0, addressDirty=false;
      f.elements.address.addEventListener('input',()=>{addressDirty=true;});
      const detect=f.querySelector('[data-detect-address]'),addressStatus=f.querySelector('[data-address-status]'),addressChoice=f.querySelector('[data-address-choice]'),addressOptions=f.querySelector('[data-address-options]');
      addressChoice.onchange=()=>{if(addressChoice.value){f.elements.address.value=addressChoice.value;addressDirty=true;addressStatus.textContent='Suggested by the guest agent. Save settings to authorize this address.';}};
      async function discover(vmid){
        const stamp=++addressGeneration;detect.disabled=true;addressOptions.hidden=true;addressStatus.textContent='Reading private addresses from the guest agent…';
        try{
          const result=await api(`/api/admin/vms/${vmid}/publications/addresses`);
          if(!current()||!f.isConnected||stamp!==addressGeneration||f.elements.vmid.value!==vmid)return;
          const addresses=result.addresses||[];
          addressChoice.innerHTML='<option value="">Choose an address</option>'+addresses.map(a=>`<option value="${esc(a.address)}">${esc(a.address)} · ${esc(a.interface)}</option>`).join('');
          addressOptions.hidden=!addresses.length;
          if(addresses.length===1&&!f.elements.address.value.trim()&&!addressDirty){f.elements.address.value=addresses[0].address;addressStatus.textContent='Suggested by the guest agent. Save settings to authorize this address.';}
          else addressStatus.textContent=addresses.length?'Guest-reported addresses are suggestions. Confirm the private address before saving.':'No private address could be detected. Check the guest agent or enter the address manually.';
        }catch{if(current()&&stamp===addressGeneration)addressStatus.textContent='Address detection is unavailable. You can enter the address manually.';}
        finally{if(current()&&stamp===addressGeneration)detect.disabled=false;}
      }
      detect.onclick=()=>{if(f.elements.vmid.value)void discover(f.elements.vmid.value);};
      f.elements.vmid.onchange = async () => {
        const settingsGeneration=++addressGeneration;addressDirty=false;addressStatus.textContent='';addressOptions.hidden=true;detect.disabled=true;
        f.elements.address.value='';f.elements.address.required=false;
        if (!f.elements.vmid.value) return;
        const vmid = f.elements.vmid.value;
        try {
          const data = await api(`/api/admin/vms/${vmid}/publications/settings`); if (!current() || !f.isConnected || settingsGeneration!==addressGeneration || f.elements.vmid.value !== vmid) return;
          f.elements.enabled.checked = data.enabled; if(!addressDirty)f.elements.address.value = data.address; f.elements.quota.value = data.quota;f.elements.address.required=data.enabled;
          void discover(vmid);
          f.querySelector('#web-available').textContent = data.available ? 'Connector configured' : 'Connector not configured or feature disabled globally';
        } catch (e) { if (current()) fail(e); }
      };
      f.onsubmit = async (e) => {
        e.preventDefault();
        try { await api(`/api/admin/vms/${f.elements.vmid.value}/publications/settings`, { method: 'PUT', body: { enabled: f.elements.enabled.checked, address: f.elements.address.value, quota: Number(f.elements.quota.value) } }); if (current()) toast('Settings saved'); }
        catch (err) { if (current()) fail(err); }
      };
      body.querySelectorAll('[data-review]').forEach((button) => { button.onclick = () => { selected = button.dataset.review; review(); }; });
      await review();
    } catch (e) { if (current()) fail(e); }
  }
  async function review() {
    if (!selected) return;
    try {
      const id = selected; const p = await api(`/api/admin/publications/${encodeURIComponent(id)}`); if (!current() || selected !== id) return;
      const box = body.querySelector('#publication-review');
      box.innerHTML = `${summary(p)}<p>Customer: ${esc(p.email || '')} · VPS ${p.vmid}<br>Destination: <code>${esc(p.spec.protocol)}://${esc(p.address)}:${p.spec.port}</code></p><p>Request revision ${p.revision}. Inspect the application using your authorized private access. The panel does not embed customer HTML.</p>
        <label>Reason for customer<textarea id="publication-reason" maxlength="1000"></textarea></label>
        ${p.state === 'pending' ? '<button class="btn primary" data-decision="approve">Approve and activate</button> <button class="btn" data-decision="changes">Request changes</button> <button class="btn danger" data-decision="reject">Reject</button>' : ''}
        ${p.jobs.some((j) => j.kind === 'notify' && j.state === 'error') && p.state === 'pending' ? '<button class="btn" data-operation="resend">Retry administrative email</button>' : ''}
        ${p.state === 'activation_error' ? '<button class="btn" data-operation="retry">Retry approved activation</button>' : ''}
        ${!['activating','disabling','removing'].includes(p.state) ? '<button class="btn" data-operation="disable">Deactivate</button> <button class="btn danger" data-operation="retire">Remove publication</button>' : ''}
        <h3>Review history</h3><ul>${p.history.map((r) => {
          const checked=r.reviewSnapshot?.verification || r.verification;
          return `<li>Revision ${r.revision}: ${esc(r.decision || 'draft')} · ${esc(r.reason || '')} ${esc(r.reviewed_at || '')}<br>VPS ${r.vmid} · ${esc(r.spec.domains.join(', '))} · ${esc(r.spec.protocol)}:${r.spec.port} · ${esc(r.spec.access)} · Reviewer: ${r.reviewed_by ?? '—'}${checked ? `<br>Checked ${esc(checked.checkedAt)} · ${esc(r.reviewSnapshot?.address || checked.address)} · HTTP ${checked.httpStatus}` : ''}</li>`;
        }).join('')}</ul>`;
      box.querySelectorAll('[data-decision], [data-operation]').forEach((button) => { button.onclick = async () => {
        const decision = button.dataset.decision; const operation = button.dataset.operation;
        if (!await confirmAction(`${button.textContent}: ${p.spec.domain}`, 'Confirm')) return;
        button.disabled = true;
        try {
          await api(`/api/admin/publications/${id}/${decision ? 'decision' : operation}`, { method: 'POST', body: decision ? { revision: p.revision, decision, reason: box.querySelector('#publication-reason').value } : {} });
          if (current()) { await render(); toast('Operation recorded. Refresh to see its progress.'); }
        } catch (e) { if (current()) { button.disabled = false; fail(e); } }
      }; });
    } catch (e) { if (current()) fail(e); }
  }
  await render();
}
