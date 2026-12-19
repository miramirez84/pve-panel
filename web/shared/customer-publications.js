import { api, esc, toast, SignedOut } from './ui.js?v=20261219-1';
import { t, getLocale } from './i18n.js?v=20261219-1';

let disposeCurrent = () => {};
export function clearCustomerPublications() { disposeCurrent(); disposeCurrent=()=>{}; }
const labels={draft:'Draft',ready:'Ready to request',pending:'Awaiting administrative review',active:'Active',
  activating:'Activating',activation_error:'Activation error',changes_requested:'Changes requested',rejected:'Rejected',
  disabled:'Disabled',disabling:'Disabling',removing:'Removing',retired:'Retired',operation_error:'Operation failed'};
const modes={https:'HTTPS / direct or platform',http:'HTTP',cf_full:'Cloudflare Full (strict)',cf_flexible:'Cloudflare Flexible'};
const operating=p=>['activating','disabling','removing'].includes(p.state);
const editable=p=>!operating(p)&&p.state!=='retired'&&!(p.state==='activation_error'&&p.exposureUnknown);
const checkable=p=>['draft','ready','active'].includes(p.state);
const asUtc=value=>/[zZ]$|[+-]\d\d:\d\d$/.test(value||'')?value:String(value||'').replace(' ','T')+'Z';
const dated=value=>value&&Number.isFinite(Date.parse(asUtc(value)))?`<time datetime="${esc(asUtc(value))}" title="${esc(asUtc(value))} · UTC">${esc(new Intl.DateTimeFormat(getLocale(),{timeZone:'America/Asuncion',dateStyle:'medium',timeStyle:'short'}).format(new Date(asUtc(value))))}</time>`:'—';
const badge=(text,kind='neutral',spin=false)=>`<span class="badge ${kind}">${spin?'<span class="spinner" aria-hidden="true"></span>':'<span class="status-dot" aria-hidden="true"></span>'}${esc(t(text))}</span>`;
const stateBadge=p=>badge(labels[p.state]||p.state,({active:'success',ready:'blue',pending:'warning',changes_requested:'warning',rejected:'error',activation_error:'error',operation_error:'error',activating:'blue'})[p.state]||'neutral',operating(p));
const option=(value,label,selected)=>`<option value="${esc(value)}" ${value===selected?'selected':''}>${esc(label)}</option>`;

export async function renderCustomerPublications(body,vmid) {
  clearCustomerPublications();
  const controller=new AbortController(), signal=controller.signal;
  const overlay=document.createElement('div');overlay.className='pub-client';overlay.dataset.publicationOverlay='';document.body.append(overlay);
  overlay.innerHTML=`<dialog id="pub-modal" aria-labelledby="pub-title"><div class="modal-header"><div><p class="eyebrow" data-kicker></p><h2 id="pub-title" tabindex="-1"></h2><p data-subtitle></p></div><button class="close-button" data-close aria-label="${esc(t('Close'))}">×</button></div><div class="modal-body"></div><div class="modal-footer"></div></dialog>
    <dialog id="pub-confirm" aria-labelledby="pub-confirm-title"><div class="confirm-content"><div class="confirm-symbol">!</div><h2 id="pub-confirm-title"></h2><p data-confirm-message></p><div class="actions"><button class="btn" data-confirm-cancel>${esc(t('Cancel'))}</button><button class="btn danger" data-confirm-ok></button></div></div></dialog>`;
  const $=(s,root=overlay)=>root.querySelector(s), modal=$('#pub-modal'), confirm=$('#pub-confirm');
  for(const dialog of [modal,confirm]){
    const notice=document.createElement('div');notice.className='pub-modal-notice';notice.hidden=true;notice.setAttribute('role','status');notice.setAttribute('aria-live','polite');notice.setAttribute('aria-atomic','true');
    if(dialog===modal)dialog.insertBefore(notice,$('.modal-footer'));else $('.confirm-content',dialog).append(notice);
  }
  const content=$('.modal-body'), footer=$('.modal-footer');
  let alive=true,data=null,view=null,wizard=null,dirty=false,returnFocus=null,returnSelector='',pollTimer=0,loadPending=false,loadError='',fresh='',menu=null,menuFrame=0,confirmation=null;
  let detail=null,detailTab='summary',requestPending=false,stagePending='',formError='';
  const zones=new Map();
  const current=()=>alive&&!signal.aborted&&body.isConnected;
  const get=id=>data?.publications.find(p=>p.id===id);
  let noticeTimer=0;
  function clearNotices(){clearTimeout(noticeTimer);for(const el of overlay.querySelectorAll('.pub-modal-notice')){el.hidden=true;el.textContent='';}}
  const notify=(text,vars)=>{
    if(!current())return;
    const dialog=confirm.open?confirm:modal.open?modal:null;
    if(!dialog)return toast(t(text,vars));
    clearNotices();const notice=$('.pub-modal-notice',dialog);notice.textContent=t(text,vars);notice.hidden=false;
    noticeTimer=setTimeout(clearNotices,3500);
  };
  function closeMenu(focus=false) {
    if(!menu)return;const old=menu;menu=null;cancelAnimationFrame(menuFrame);menuFrame=0;old.popup.hidden=true;old.anchor.setAttribute('aria-expanded','false');
    if(old.home.isConnected)old.home.append(old.popup);else old.popup.remove();
    if(focus&&old.anchor.isConnected)old.anchor.focus({preventScroll:true});
  }
  function positionMenu() {
    if(!menu)return;const {popup,anchor}=menu;if(!anchor.isConnected)return closeMenu();
    const a=anchor.getBoundingClientRect(),clip=anchor.closest('.table-scroll')?.getBoundingClientRect(),v=visualViewport;
    const bounds={left:(v?.offsetLeft||0)+8,top:(v?.offsetTop||0)+8,right:(v?.offsetLeft||0)+(v?.width||innerWidth)-8,bottom:(v?.offsetTop||0)+(v?.height||innerHeight)-8};
    if(a.bottom<bounds.top||a.top>bounds.bottom||a.right<bounds.left||a.left>bounds.right||clip&&(a.top<clip.top-1||a.bottom>clip.bottom+1||a.left<clip.left-1||a.right>clip.right+1))return closeMenu();
    popup.style.minWidth=`${Math.min(220,bounds.right-bounds.left)}px`;popup.style.maxWidth=`${bounds.right-bounds.left}px`;popup.style.maxHeight=`${bounds.bottom-bounds.top}px`;
    const height=popup.getBoundingClientRect().height,below=Math.max(0,bounds.bottom-a.bottom-6),above=Math.max(0,a.top-bounds.top-6),up=below<height&&above>below;
    popup.style.maxHeight=`${Math.max(1,Math.min(height,up?above:below))}px`;const box=popup.getBoundingClientRect();
    popup.style.left=`${Math.max(bounds.left,Math.min(a.right-box.width,bounds.right-box.width))}px`;
    popup.style.top=`${Math.max(bounds.top,Math.min(up?a.top-6-box.height:a.bottom+6,bounds.bottom-box.height))}px`;
  }
  function menuPositionLater(){if(menu&&!menuFrame)menuFrame=requestAnimationFrame(()=>{menuFrame=0;positionMenu();});}
  function toggleMenu(anchor) {
    const popup=body.querySelector(`#pub-menu-${anchor.dataset.menu}`),same=menu?.popup===popup;closeMenu();if(same)return;
    menu={popup,anchor,home:popup.parentElement};overlay.append(popup);popup.hidden=false;anchor.setAttribute('aria-expanded','true');positionMenu();
    if(menu)popup.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
  }
  function cleanup() {
    alive=false;clearTimeout(pollTimer);clearNotices();closeMenu();controller.abort();
    if(confirm.open)confirm.close();confirmation?.(false);confirmation=null;if(modal.open)modal.close();overlay.remove();data=null;detail=null;wizard=null;zones.clear();body.classList.remove('pub-client');
  }
  disposeCurrent=cleanup;
  const normalize=raw=>({...raw,publications:raw.publications.map(p=>({...p,checks:p.checks||{},exposureUnknown:Boolean(p.exposureUnknown)}))});
  function canSubmit(p) {return p.state==='ready'&&allChecked(p)&&p.verification&&Date.now()-Date.parse(p.verification.checkedAt)<15*60000;}
  function primary(p) {
    if(operating(p))return ['details','View progress'];if(p.state==='pending')return ['details','View request'];
    if(p.state==='active')return ['visit','Open website'];if(p.state==='ready')return canSubmit(p)?['submit','Request activation']:['validate','Check application'];
    if(p.state==='activation_error')return ['retry','Retry approved activation'];
    if(p.state==='disabled')return ['reactivate','Prepare reactivation request'];
    if(p.state==='changes_requested'||p.state==='rejected')return ['edit','Edit proposal'];
    if(p.state==='operation_error')return ['details','Details'];
    return ['validate',p.spec.kind==='custom'&&p.checks.property?.status!=='ok'?'Validate domain':'Check application'];
  }
  function allChecked(p){return ['ok','not_needed'].includes(p.checks.property?.status)&&p.checks.dns?.status==='ok'&&p.checks.app?.status==='ok';}
  function checkBadge(check) {return badge(check?.status==='ok'?'Passed':check?.status==='not_needed'?'Not required':check?.status==='issue'?'Needs attention':'Pending',check?.status==='ok'?'success':check?.status==='issue'?'warning':'neutral');}
  function row(p) {
    const [action,label]=primary(p),liveProposal=p.active&&p.state!=='active';
    const error=p.error||p.jobs.find(j=>j.state==='error')?.error;
    let validation=error?'Needs attention':allChecked(p)?'Checks passed':p.checks.property?.status==='ok'?'Ownership verified':p.verification?'Previous verification':p.spec.kind==='custom'?'Ownership pending':'Not checked';
    if(p.jobs.some(j=>j.state==='pending'&&j.nextAttemptAt>Date.now()))validation='Waiting for the connector';
    return `<tr data-publication="${esc(p.id)}" class="${fresh===p.id?'pub-flash-row':''}"><td><strong class="app-name">${esc(p.spec.name)}</strong><div class="domain-line">${p.active?`<button class="domain-open" data-action="visit" data-id="${p.id}">${esc(p.spec.domain)} ↗</button>`:`<span>${esc(p.spec.domain)}</span>`}<button class="copy-mini" data-copy="${esc(p.spec.domain)}" aria-label="${esc(t('Copy domain'))}">⧉</button></div>${p.spec.includeWww?`<span class="cell-sub">${esc(t('Includes www alias'))}</span>`:''}</td>
      <td><span class="destination">${esc(p.spec.protocol.toUpperCase())} · ${p.spec.port}</span><span class="cell-sub">VPS ${p.vmid}${liveProposal?' · '+esc(t('Proposal')):''}</span></td>
      <td>${liveProposal?badge('Active','success')+`<span class="badge warning proposal-badge">${esc(t(p.state==='pending'?'Changes awaiting review':p.state==='ready'?'Changes ready to request':'Changes in draft'))}</span>`:stateBadge(p)}${p.exposureUnknown&&!p.active?`<span class="cell-sub">${esc(t('Public route not yet confirmed'))}</span>`:''}</td>
      <td><button class="validation-link ${error?'attention':allChecked(p)?'good':''}" data-action="validate" data-id="${p.id}"><span class="validation-icon" aria-hidden="true">${error?'!':allChecked(p)?'✓':'·'}</span>${esc(t(validation))}</button></td>
      <td class="action-cell"><div class="row-actions"><button class="btn small ${['submit','retry','validate'].includes(action)?'primary':''}" data-action="${action}" data-id="${p.id}">${esc(t(label))}</button>${action!=='details'?`<button class="btn small quiet" data-action="details" data-id="${p.id}">${esc(t('Details'))}</button>`:''}<button class="btn icon" data-menu="${p.id}" aria-label="${esc(t('More publication actions'))}" aria-expanded="false">⋯</button></div>
      <div class="menu" id="pub-menu-${p.id}" hidden><button data-action="edit" data-id="${p.id}" ${editable(p)?'':'disabled'}>${esc(t('Edit proposal'))}</button><button data-action="validate" data-id="${p.id}" ${checkable(p)?'':'disabled'}>${esc(t('Validate domain and application'))}</button><button data-action="details" data-id="${p.id}">${esc(t('Details and activity'))}</button><hr>${p.active||p.exposureUnknown?`<button data-action="disable" data-id="${p.id}" ${operating(p)?'disabled':''}>${esc(t('Deactivate'))}</button>`:''}<button class="destructive" data-action="retire" data-id="${p.id}" ${operating(p)?'disabled':''}>${esc(t('Remove publication'))}</button></div></td></tr>`;
  }
  function render() {
    if(!current())return;closeMenu();body.classList.add('pub-client');
    const allowed=data?.settings.enabled&&data.settings.available;
    body.innerHTML=`<div class="page-heading"><div><h2>${esc(t('Domains and websites'))}</h2><p>${esc(t('Prepare your application. We review its publication.'))}</p></div><span class="approval-note">${esc(t('Activation requires administrative approval'))}</span></div>
      <div class="table-card"><div class="toolbar"><div class="toolbar-actions"><button class="btn primary" data-new ${!allowed||data.reserved>=data.settings.quota?'disabled':''}>＋ ${esc(t('New publication'))}</button><button class="btn" data-refresh ${loadPending?'disabled':''}>${loadPending?'<span class="spinner" aria-hidden="true"></span>':'↻'} ${esc(t('Refresh'))}</button></div>${data?`<div class="quota">${esc(t('Reserved publications'))}: <strong>${data.reserved}/${data.settings.quota}</strong><button class="help-button" data-help aria-label="${esc(t('About reserved publications'))}" title="${esc(t('Drafts, requests and disabled reserved publications also consume quota.'))}">?</button></div>`:''}</div>
      ${loadError?`<div class="notice error" role="alert"><div><strong>${esc(t('Could not refresh publications'))}</strong><p>${esc(loadError)}</p></div><button class="btn small" data-refresh>${esc(t('Retry'))}</button></div>`:''}
      ${data&&!allowed?`<div class="notice">${esc(t('Web publications are not enabled for this VPS'))}</div>`:''}
      ${data&&data.reserved>=data.settings.quota?`<div class="notice"><div><strong>${esc(t('This VPS has reached its publication quota'))}</strong><p>${esc(t('Remove a publication to free its reservation. Deactivation keeps the name reserved.'))}</p></div></div>`:''}
      ${!data?`<div class="skeleton" role="status"><p>${esc(t('Loading publications…'))}</p><div class="skeleton-row"></div></div>`:data.publications.length?`<div class="table-scroll" tabindex="0" role="region" aria-label="${esc(t('Publication table'))}"><table><thead><tr>${['Application / domain','Destination','State','Validation','Actions'].map(x=>`<th scope="col">${esc(t(x))}</th>`).join('')}</tr></thead><tbody>${data.publications.map(row).join('')}</tbody></table></div>`:`<div class="empty-state"><div class="empty-symbol">▧</div><h3>${esc(t('Your next application starts here'))}</h3><p>${esc(t('Choose a domain and connect your application. Review everything before requesting activation.'))}</p>${allowed?`<button class="btn primary" data-new>${esc(t('New publication'))}</button>`:''}</div>`}
      <div class="table-footer"><span>${esc(t('Exposure changes require administrative review.'))}</span><span>${data?dated(new Date().toISOString()):''}</span></div></div><div class="section-footnote">ⓘ <p>${esc(t('Public HTTPS can connect to an application using HTTP inside your VPS.'))}</p></div>`;
  }
  function schedulePoll() {
    clearTimeout(pollTimer);if(!current()||!data)return;
    if(data.publications.some(p=>operating(p)||p.state==='pending'||p.jobs.some(j=>j.state==='pending'||j.state==='running')))
      pollTimer=setTimeout(()=>{if(!document.hidden)load(true);else schedulePoll();},4000);
  }
  async function load(silent=false) {
    if(!current()||loadPending)return;loadPending=true;if(!silent)render();
    try {const result=await api(`/api/vms/${vmid}/publications`);if(!current())return;data=normalize(result);loadError='';}
    catch(error){if(current()&&!(error instanceof SignedOut))loadError=error.message;}
    finally{loadPending=false;if(current()){render();if(view&&!requestPending&&!stagePending&&view.name!=='wizard'&&view.name!=='submit')renderModal();schedulePoll();}}
  }
  function remember(trigger) {
    returnFocus=trigger;returnSelector=trigger?.dataset.menu?`[data-menu="${trigger.dataset.menu}"]`:trigger?.dataset.id?`.row-actions [data-id="${trigger.dataset.id}"][data-action="${trigger.dataset.action}"]`:'[data-new]';
  }
  function open(name,p,trigger=document.activeElement) {
    clearNotices();
    closeMenu();remember(trigger);view={name,id:p?.id,revision:p?.revision};dirty=false;formError='';detail=null;detailTab='summary';
    if(name==='wizard'){
      const domain=data.settings.domain;
      wizard={step:1,id:p?.id,revision:p?.revision,data:p?{...p.spec,vmid:p.vmid}:{name:'',description:'',kind:'platform',domain:'',includeWww:false,protocol:'http',port:80,access:'https',forceHttps:true,vmid}};
      if(p?.spec.kind==='platform')wizard.data.domain=p.spec.domain.slice(0,-domain.length-1);
    }
    renderModal();if(!modal.open)modal.showModal();focusModal();
    if(name==='details')loadDetails(p.id);
  }
  function focusModal(){requestAnimationFrame(()=>{if(current()&&modal.open)($('[autofocus]')||$('input:not(:disabled),select:not(:disabled),button',content)||$('[data-close]')).focus();});}
  function closeModal(){clearNotices();if(modal.open)modal.close();dirty=false;view=null;wizard=null;detail=null;if(current())(returnFocus?.isConnected?returnFocus:body.querySelector(returnSelector)||body.querySelector('[data-new]'))?.focus();}
  function ask(title,message,label){
    return new Promise(resolve=>{
      $('#pub-confirm-title').textContent=t(title);$('[data-confirm-message]').textContent=message;$('[data-confirm-ok]').textContent=t(label);
      confirmation=resolve;confirm.showModal();$('[data-confirm-cancel]').focus();
    });
  }
  function resolveConfirm(value){const done=confirmation;confirmation=null;if(confirm.open)confirm.close();done?.(value);}
  async function requestClose(){if(requestPending)return;if(dirty&&!await ask('Discard unsaved changes?',t('Your changes have not been saved. Cancel to continue editing.'),'Discard changes'))return;if(current())closeModal();}
  function header(title,subtitle,kicker='Domains and websites',raw=false){$('#pub-title').textContent=raw?title:t(title);$('[data-subtitle]').textContent=subtitle||'';$('[data-kicker]').textContent=t(kicker);}
  function renderModal(){
    if(!view||!current())return;
    const p=get(view.id);
    if(view.name==='wizard')return renderWizard();
    if(!p){closeModal();return;}
    if(view.name==='validate')return renderValidation(p);
    if(view.name==='details')return renderDetails(p);
    if(view.name==='submit')return renderSubmit(p);
  }
  function captureForm(){
    const f=$('#publication-form');if(!f)return;
    for(const e of f.elements)if(e.name)wizard.data[e.name]=e.type==='checkbox'?e.checked:e.type==='number'||e.name==='vmid'?Number(e.value):e.value;
  }
  function domainOf(d){return d.kind==='platform'?`${d.domain||t('your-name')}.${data.settings.domain}`:d.domain;}
  function renderWizard(){
    const d=wizard.data,p=get(wizard.id),field=(name,label,placeholder='',extra='')=>`<label class="field">${esc(t(label))}<input name="${name}" value="${esc(d[name])}" placeholder="${esc(t(placeholder))}" ${extra}></label>`;
    header(p?'Edit proposal':'New publication',t('Save a draft first. Activation requires administrative approval.'));
    let form='';
    if(wizard.step===1)form=`<div class="form-grid"><label class="field full-width">${esc(t('Application name'))}<input autofocus name="name" value="${esc(d.name)}" required maxlength="80"><span class="field-help">${esc(t('Use a name you can recognize in your publications.'))}</span></label><label class="field full-width">${esc(t('Description for administration'))}<textarea name="description" required maxlength="1000">${esc(d.description)}</textarea><span class="field-help">${esc(t('Describe the application and its audience. Do not include passwords or keys.'))}</span></label></div>`;
    if(wizard.step===2)form=`<label class="field">${esc(t('Domain'))}<select name="kind" ${p?'disabled':''}>${option('platform',data.settings.domain,d.kind)}${option('custom',t('My own domain'),d.kind)}</select><span class="field-help">${esc(t(d.kind==='platform'?'Choose a name under this eGeek domain. DNS is managed for you.':'Use a domain you manage. We will guide you through ownership verification after saving.'))}</span></label><label class="field top-gap">${esc(t(d.kind==='platform'?'Subdomain name':'Your domain'))}<div class="${d.kind==='platform'?'suffix-input':''}"><input autofocus name="domain" value="${esc(d.domain)}" required maxlength="253" autocapitalize="none" spellcheck="false" ${p?'readonly':''}>${d.kind==='platform'?`<span>.${esc(data.settings.domain)}</span>`:''}</div><span class="field-help">${esc(t(p?'Create a new publication to change its domain':d.kind==='platform'?'Enter only letters, numbers and hyphens, without dots.':'Enter the domain without a protocol, port or path.'))}</span></label>${d.kind==='custom'?`<label class="checkbox"><input type="checkbox" name="includeWww" ${d.includeWww?'checked':''}>${esc(t('Include www (own domain only)'))}</label>`:''}<div class="domain-preview"><small>${esc(t('Your address'))}</small><strong data-domain-preview>${esc(domainOf(d))}</strong></div>`;
    if(wizard.step===3)form=`${p?`<label class="field">${esc(t('Target VPS'))}<select name="vmid">${data.targets.map(v=>option(String(v.vmid),`${v.vmid} · ${v.label||''}`,String(d.vmid))).join('')}</select></label>`:''}<fieldset class="field-group"><legend>${esc(t('Inside your VPS'))}</legend><p>${esc(t('Internal application protocol is independent of public HTTPS.'))}</p><div class="form-grid"><label class="field">${esc(t('Application protocol'))}<select name="protocol">${option('http','HTTP',d.protocol)}${option('https','HTTPS',d.protocol)}</select></label>${field('port','Application port','', 'type="number" min="1" max="65535" step="1" required')}</div><p class="field-help" data-internal-hint></p></fieldset><fieldset class="field-group"><legend>${esc(t('From the Internet'))}</legend><label class="field">${esc(t('Public access'))}<select name="access">${Object.entries(modes).filter(([key])=>d.kind==='custom'||!key.startsWith('cf_')).map(([key,label])=>option(key,t(label),d.access)).join('')}</select><span class="field-help" data-access-hint></span></label><label class="checkbox"><input type="checkbox" name="forceHttps" ${d.forceHttps?'checked':''}>${esc(t('Redirect HTTP to HTTPS'))}</label><div class="route-diagram" data-route></div></fieldset><div class="summary-card"><h3>${esc(t('Review your draft'))}</h3><dl class="summary-grid"><div><dt>${esc(t('Application'))}</dt><dd>${esc(d.name)}</dd></div><div><dt>${esc(t('Domain'))}</dt><dd>${esc(domainOf(d))}</dd></div><div><dt>${esc(t('Destination'))}</dt><dd data-destination></dd></div><div><dt>${esc(t('Public access'))}</dt><dd data-mode></dd></div></dl></div>`;
    content.innerHTML=`<ol class="steps" aria-label="${esc(t('Form steps'))}">${['Application','Domain','Connection'].map((label,i)=>`<li class="${wizard.step===i+1?'current':wizard.step>i+1?'done':''}" ${wizard.step===i+1?'aria-current="step"':''}><span class="step-number">${wizard.step>i+1?'✓':i+1}</span>${esc(t(label))}</li>`).join('')}</ol>${p?`<div class="inline-info ${p.active?'':'warning'}">${esc(t(p.active?'The active version remains available while this proposal is reviewed.':'Saving changes creates a new proposal requiring checks and administrative review.'))}</div>`:''}<div class="pub-form-error" role="alert">${formError?`<div class="notice error">${esc(formError)}</div>`:''}</div><form id="publication-form" class="publication-form">${form}</form>`;
    footer.innerHTML=`<span class="footer-hint">${esc(t('Step {0} of 3',{0:wizard.step}))}</span><div class="actions"><button class="btn quiet" data-modal="close">${esc(t('Cancel'))}</button>${wizard.step>1?`<button class="btn" data-modal="back">${esc(t('Back'))}</button>`:''}<button class="btn primary" data-modal="next" ${requestPending?'disabled':''}>${esc(t(wizard.step===3?(p?'Save proposal':'Save draft'):'Continue'))}</button></div>`;
    if(wizard.step===3)connectionHints();
  }
  function connectionHints(){
    const f=$('#publication-form'),d=wizard.data,restricted=['http','cf_flexible'].includes(d.access);if(restricted)d.forceHttps=false;f.elements.forceHttps.disabled=restricted;f.elements.forceHttps.checked=d.forceHttps;
    $('[data-internal-hint]').textContent=t(d.protocol==='https'?'Internal HTTPS requires a trusted certificate valid for this domain. TLS verification remains enabled.':'HTTP usually works for the private connection between the proxy and your application.');
    $('[data-access-hint]').textContent=t(d.access==='cf_flexible'?'Match Flexible in Cloudflare. Cloudflare connects to the proxy over HTTP; HTTPS cannot be forced on that connection.':d.access==='cf_full'?'Match Full (strict) in Cloudflare. The proxy uses an automatically managed public certificate.':d.kind==='platform'?'HTTPS uses the platform certificate managed by eGeek.':'Direct access expects DNS pointing to this service without the Cloudflare proxy.');
    if(d.access==='http')$('[data-access-hint]').textContent=t('HTTP access has no certificate and cannot force an HTTPS redirect.');
    $('[data-route]').textContent=d.access.startsWith('cf_')?`${t('Visitor')} HTTPS → Cloudflare ${d.access==='cf_flexible'?'HTTP':'HTTPS'} → ${t('eGeek proxy')}`:`${t('Visitor')} ${d.access==='http'?'HTTP':'HTTPS'} → ${t('eGeek proxy')}`;
    $('[data-destination]').textContent=`VPS ${d.vmid} · ${d.protocol.toUpperCase()} · ${d.port}`;$('[data-mode]').textContent=t(modes[d.access]);
  }
  async function nextStep(){
    captureForm();const f=$('#publication-form');if(!f.reportValidity())return;
    if(!wizard.data.name.trim()||!wizard.data.description.trim()){formError=t('Enter an application name and description');renderWizard();return;}
    if(wizard.step<3){wizard.step++;formError='';renderWizard();focusModal();return;}
    const input={...wizard.data,domain:wizard.data.domain.trim().toLowerCase(),name:wizard.data.name.trim(),description:wizard.data.description.trim()};
    delete input.domains;
    if(wizard.id)input.expectedRevision=wizard.revision;else delete input.vmid;
    requestPending=true;renderWizard();
    try{
      const saved=await api(wizard.id?`/api/publications/${wizard.id}`:`/api/vms/${vmid}/publications`,{method:wizard.id?'PATCH':'POST',body:input});
      if(!current())return;fresh=saved.id;dirty=false;requestPending=false;closeModal();await load(true);notify('Draft saved. Check it before requesting activation.');
    }catch(error){if(current()&&!(error instanceof SignedOut)){formError=error.message;requestPending=false;renderWizard();}}
    finally{requestPending=false;}
  }
  function errorCard(message){return message?`<div class="notice error" role="alert"><div><strong>${esc(t(message))}</strong><p>${esc(t('Review this step, correct its configuration and check again.'))}</p></div></div>`:'';}
  function summary(spec,title,targetVmid){return `<div class="summary-card"><h3>${esc(t(title))}</h3><dl class="summary-grid"><div><dt>${esc(t('Domain'))}</dt><dd>${esc(spec.domain)}</dd></div><div><dt>${esc(t('Destination'))}</dt><dd>VPS ${targetVmid} · ${esc(spec.protocol.toUpperCase())} · ${spec.port}</dd></div><div><dt>${esc(t('Public access'))}</dt><dd>${esc(t(modes[spec.access]))}</dd></div><div><dt>${esc(t('Redirect HTTP to HTTPS'))}</dt><dd>${esc(t(spec.forceHttps?'Yes':'No'))}</dd></div></dl></div>`;}
  function renderValidation(p){
    header('Validate domain and application',`${p.spec.domain} · ${t('Revision')} ${p.revision}`);
    const custom=p.spec.kind==='custom',zone=zones.get(p.id)||'',short=zone&&(p.spec.domain===zone||p.spec.domain.endsWith('.'+zone))?p.dns.name.slice(0,-zone.length-1):'';
    const prerequisites={property:true,dns:!custom||p.checks.property?.status==='ok',app:p.checks.dns?.status==='ok'};
    const titles={property:'Domain ownership',dns:'DNS and public access',app:'Application connectivity'};
    content.innerHTML=`${formError?errorCard(formError):''}${!p.checks.property&&p.verification?`<div class="inline-info">${esc(t('A previous combined check exists. Check each step to refresh its individual result.'))} ${dated(p.verification.checkedAt)}</div>`:''}${!checkable(p)?`<div class="inline-info">${esc(t('Checks are read-only in this publication state. Use its available actions to continue.'))}</div>`:''}
      ${['property','dns','app'].map((key,i)=>`<section class="check-card"><div class="check-card-header"><h3><span class="check-number">${i+1}</span>${esc(t(titles[key]))}</h3>${stagePending===key?badge('Checking application…','blue',true):key==='property'&&!custom?badge('Not required'):checkBadge(p.checks[key])}</div>
        ${key==='property'?custom?`<p>${esc(t('Add a TXT record in your DNS provider to prove that you manage this domain. This does not publish the application.'))}</p><div class="dns-instructions"><div class="dns-row"><div><strong>${esc(t('Type'))}</strong><code>TXT</code></div></div><div class="dns-row"><div><strong>${esc(t('Full record name'))}</strong><code>${esc(p.dns.name)}</code></div><button class="btn small" data-copy="${esc(p.dns.name)}">${esc(t('Copy'))}</button></div><div class="dns-row"><div><strong>${esc(t('Value'))}</strong><code>${esc(p.dns.value)}</code></div><button class="btn small" data-copy="${esc(p.dns.value)}">${esc(t('Copy'))}</button></div></div><label class="field pub-zone">${esc(t('Zone shown by your DNS provider'))}<input name="dnsZone" value="${esc(zone)}" placeholder="example.com" autocapitalize="none" spellcheck="false"><span class="field-help">${esc(t('Some providers append this zone automatically. Enter it to calculate the short record name.'))}</span></label><div class="dns-row top-gap"><div><strong>${esc(t('Record name within that zone'))}</strong><code data-short-name>${esc(short||t('Enter your DNS zone above'))}</code></div><button class="btn small" data-copy-short ${short?'':'disabled'}>${esc(t('Copy'))}</button></div><p>${esc(t('Keep existing records. DNS changes can take a few minutes to propagate.'))}</p>`:`<p>${esc(t('eGeek manages this domain. You do not need an ownership TXT record.'))}</p>`:key==='dns'?`<p>${esc(t(custom?'Point the public DNS A record to':'DNS for this platform domain is managed by eGeek.'))} ${custom?`<code>${esc(p.dns.address)}</code>`:''}</p><p>${esc(t('Public access'))}: <strong>${esc(t(modes[p.spec.access]))}</strong></p>${p.spec.includeWww?`<p>${esc(t('Configure both DNS names if www is included.'))}</p>`:''}`:`<p>VPS ${p.vmid} · ${esc(p.spec.protocol.toUpperCase())} · ${p.spec.port}</p><p>${esc(t('An HTTP response confirms reachability, not application health.'))}</p>${p.checks.app?.httpStatus?`<p>HTTP ${p.checks.app.httpStatus}</p>`:''}`}
        ${errorCard(p.checks[key]?.error)}${key==='property'&&!custom?'':`<div class="check-actions"><span class="checked-date">${p.checks[key]?.checkedAt?dated(p.checks[key].checkedAt):esc(t('Not checked'))}</span><button class="btn small" data-check="${key}" ${!checkable(p)||stagePending||!prerequisites[key]?'disabled':''}>${esc(t(key==='property'?'Check ownership':key==='dns'?'Check DNS':'Check application'))}</button></div>`}</section>`).join('')}
      <div class="inline-info ${canSubmit(p)?'':'warning'}">${esc(t(canSubmit(p)?'Checks are ready. Review the summary to request administrative approval.':'Complete the checks before requesting activation.'))}</div>`;
    footer.innerHTML=`<span class="footer-hint">America/Asuncion · ${esc(t('Live check results'))}</span><div class="actions"><button class="btn" data-modal="close">${esc(t('Close'))}</button>${checkable(p)?`<button class="btn primary" data-modal="submit" ${canSubmit(p)?'':'disabled'}>${esc(t('Review request'))} →</button>`:''}</div>`;
  }
  async function verifyStage(p,stage){
    if(stagePending||requestPending)return;stagePending=stage;formError='';let failed='';const id=p.id;renderValidation(p);$('#pub-title').focus();
    try{await api(`/api/publications/${id}/verify/${stage}`,{method:'POST',body:{revision:p.revision}});}
    catch(error){if(current()&&!(error instanceof SignedOut))failed=error.message;}
    finally{stagePending='';if(current()){await load(true);if(view?.name==='validate'&&view.id===id){const p=get(id);if(!p)return;formError=failed&&!Object.values(p.checks).some(c=>c.error&&t(c.error)===failed)?failed:'';renderValidation(p);$(`[data-check="${stage}"]`)?.focus();}}}
  }
  function renderSubmit(p){
    header('Request activation',`${p.spec.name} · ${t('Revision')} ${view.revision}`);
    content.innerHTML=`<div class="inline-info">${esc(t('Submitting does not publish the application. Administration must review and approve this version.'))}</div>${summary(p.spec,'Review your request',p.vmid)}<div class="summary-card"><h3>${esc(t('Description for administration'))}</h3><p>${esc(p.spec.description)}</p></div>${p.active?`<div class="inline-info top-gap">${esc(t('The active version remains available while this proposal is reviewed.'))}</div>`:''}<label class="checkbox"><input type="checkbox" data-submit-confirm>${esc(t('I reviewed the domain and destination and understand that activation requires approval.'))}</label>${formError?errorCard(formError):''}`;
    footer.innerHTML=`<button class="btn" data-modal="validate">${esc(t('Back to checks'))}</button><button class="btn primary" data-modal="send" disabled>${esc(t('Request activation'))}</button>`;
  }
  async function send(p){
    if(requestPending||!$('[data-submit-confirm]')?.checked)return;requestPending=true;const revision=view.revision;
    $('[data-modal=send]').disabled=true;
    try {await api(`/api/publications/${p.id}/submit`,{method:'POST',body:{revision}});if(!current())return;requestPending=false;closeModal();await load(true);notify('Request recorded. Administration must approve it before activation.');}
    catch(error){if(current()&&!(error instanceof SignedOut)){formError=error.message;renderSubmit(get(p.id));}}
    finally{requestPending=false;}
  }
  async function loadDetails(id){
    try{const value=await api(`/api/publications/${id}`);if(current()&&view?.name==='details'&&view.id===id){detail=value;renderDetails(get(id));}}
    catch(error){if(current()&&view?.id===id&&!(error instanceof SignedOut)){formError=error.message;renderDetails(get(id));}}
  }
  function renderDetails(p){
    header(p.spec.name,p.spec.domain,'Publication details',true);
    let html=`<div class="tabs" role="tablist" aria-label="${esc(t('Publication details'))}">${[['summary','Summary'],['checks','Checks'],['activity','Activity']].map(([key,label])=>`<button id="pub-tab-${key}" role="tab" data-tab="${key}" aria-controls="pub-details-panel" aria-selected="${detailTab===key}" tabindex="${detailTab===key?0:-1}">${esc(t(label))}</button>`).join('')}</div><section id="pub-details-panel" role="tabpanel" aria-labelledby="pub-tab-${detailTab}">`;
    if(detailTab==='summary'){
      const waiting=p.jobs.find(j=>j.state==='pending'&&j.nextAttemptAt>Date.now());
      const errors=[...new Set([p.error,...p.jobs.filter(j=>j.state==='error').map(j=>j.error)].filter(Boolean))];
      html+=`<div class="detail-title"><p>${esc(p.spec.domain)}</p>${stateBadge(p)}</div>${waiting?`<div class="inline-info">${esc(t('Waiting for the connector. This operation will retry automatically.'))} ${dated(new Date(waiting.nextAttemptAt).toISOString())}</div>`:''}${errors.map(errorCard).join('')}${p.active&&p.state!=='active'?summary(p.active,'Active version · still available',p.activeVmid):''}${summary(p.spec,p.active&&p.state!=='active'?'Proposed changes':'Publication configuration',p.vmid)}<div class="summary-card"><h3>${esc(t('Description for administration'))}</h3><p>${esc(p.spec.description)}</p><span class="field-help">${esc(t('Created'))}: ${dated(p.createdAt)} · VPS ${p.vmid}</span></div>${p.reason?`<div class="reason"><strong>${esc(t('Administrative reason'))}</strong>${esc(p.reason)}</div>`:''}`;
    }else if(detailTab==='checks'){
      html+=`${['property','dns','app'].map(key=>`<div class="check-card"><div class="check-card-header"><h3>${esc(t({property:'Domain ownership',dns:'DNS and public access',app:'Application connectivity'}[key]))}</h3>${checkBadge(p.checks[key])}</div><p>${p.checks[key]?.checkedAt?dated(p.checks[key].checkedAt):esc(t('Not checked'))}</p>${key==='app'&&p.checks.app?.httpStatus?`<p>HTTP ${p.checks.app.httpStatus} · ${esc(t('An HTTP response confirms reachability, not application health.'))}</p>`:''}${errorCard(p.checks[key]?.error)}</div>`).join('')}<button class="btn" data-modal="validate">${esc(t('View instructions and checks'))}</button>`;
    }else{
      html+=formError?errorCard(formError):!detail?`<p>${esc(t('Loading…'))}</p>`:`<ol class="history"><li>${esc(t('Publication created'))}${dated(p.createdAt)}</li>${detail.history.map(r=>`<li><strong>${esc(t('Revision'))} ${r.revision}</strong> · VPS ${r.vmid}<br>${esc(r.spec.domain)} · ${esc(r.spec.protocol.toUpperCase())} · ${r.spec.port}${r.reviewed_at?`<br>${esc(t({approve:'Approved',reject:'Rejected',changes:'Changes requested'}[r.decision]||'Awaiting administrative review'))} ${dated(r.reviewed_at)}`:''}${r.reason?`<p>${esc(r.reason)}</p>`:''}${r.verification?`<br>${esc(t('Last check'))}: HTTP ${r.verification.httpStatus} · ${dated(r.verification.checkedAt)}`:''}</li>`).join('')}</ol>`;
    }
    content.innerHTML=html+'</section>';footer.innerHTML=`<span class="footer-hint">${esc(t('Revision'))} ${p.revision}</span><div class="actions"><button class="btn" data-modal="close">${esc(t('Close'))}</button>${checkable(p)?`<button class="btn primary" data-modal="validate">${esc(t('View instructions and checks'))}</button>`:''}</div>`;
  }
  async function perform(p,action,trigger){
    if(menu?.popup.contains(trigger))trigger=menu.anchor;closeMenu();trigger?.focus({preventScroll:true});
    if(action==='details'||action==='validate'||action==='submit')return open(action,p,trigger);
    if(action==='edit'){
      if(requestPending)return;requestPending=true;
      try{
        const latest=await api(`/api/vms/${vmid}/publications`);if(!current())return;
        data=normalize(latest);render();requestPending=false;const fresh=get(p.id);if(fresh)open('wizard',fresh,trigger);
      }catch(error){if(current()&&!(error instanceof SignedOut))notify(error.message);}
      finally{requestPending=false;}return;
    }
    if(action==='visit'){
      if(!p.active)return;const url=`${['http','cf_flexible'].includes(p.active.access)?p.active.access==='http'?'http':'https':'https'}://${p.active.domain}`;
      const link=document.createElement('a');link.href=url;link.target='_blank';link.rel='noopener noreferrer';link.click();return;
    }
    if(requestPending)return;
    if(['disable','retire'].includes(action)){
      const approved=await ask(action==='retire'?'Remove publication':'Deactivate',t(action==='retire'?'The public route will be removed and its reservation released. Creating it again requires another approval.':'The public route will stop, but its name stays reserved and consumes quota. Reactivation requires another approval.')+' '+p.spec.domain,action==='retire'?'Remove publication':'Deactivate');
      if(!approved||!current())return;
    }
    requestPending=true;if(trigger?.isConnected)trigger.disabled=true;
    try{
      const result=await api(`/api/publications/${p.id}/${action}`,{method:'POST'});if(!current())return;
      requestPending=false;await load(true);if(!current())return;
      if(action==='reactivate')open('wizard',result,body.querySelector(`[data-id="${p.id}"]`));
      else notify('Operation recorded. Its progress will update automatically.');
    }catch(error){if(current()&&!(error instanceof SignedOut))notify(error.message);}
    finally{requestPending=false;if(current())render();}
  }
  async function copy(text){
    try{await navigator.clipboard.writeText(text);notify('Copied');}
    catch{if(current())await ask('Copy',text,'Close');}
  }
  function click(event){
    const button=event.target.closest('button');if(!button||button.disabled)return;
    if(button.hasAttribute('data-copy'))return void copy(button.dataset.copy);
    if(button.hasAttribute('data-copy-short')){const p=get(view.id),zone=$('[name=dnsZone]').value.trim().toLowerCase();if(zone&&(p.spec.domain===zone||p.spec.domain.endsWith('.'+zone)))return void copy(p.dns.name.slice(0,-zone.length-1));return;}
    if(button.hasAttribute('data-new'))return open('wizard',null,button);
    if(button.hasAttribute('data-refresh'))return void load();
    if(button.hasAttribute('data-help'))return notify('Drafts, requests and disabled reserved publications also consume quota.');
    if(button.dataset.menu)return toggleMenu(button);
    if(button.dataset.action){const p=get(button.dataset.id);if(p)return void perform(p,button.dataset.action,button);}
    if(button.hasAttribute('data-confirm-cancel'))return resolveConfirm(false);
    if(button.hasAttribute('data-confirm-ok'))return resolveConfirm(true);
    if(button.hasAttribute('data-close'))return void requestClose();
    if(button.dataset.tab){detailTab=button.dataset.tab;renderDetails(get(view.id));$(`#pub-tab-${detailTab}`).focus();return;}
    if(button.dataset.check)return void verifyStage(get(view.id),button.dataset.check);
    const action=button.dataset.modal,p=get(view?.id);
    if(action==='close')return void requestClose();if(action==='next')return void nextStep();
    if(action==='back'){captureForm();wizard.step--;renderWizard();focusModal();return;}
    if(action==='validate'||action==='submit')return open(action,p,returnFocus);
    if(action==='send')return void send(p);
  }
  body.addEventListener('click',click,{signal});overlay.addEventListener('click',click,{signal});
  overlay.addEventListener('input',event=>{
    if(event.target.closest('#publication-form')){dirty=true;captureForm();if(wizard.step===2)$('[data-domain-preview]').textContent=domainOf(wizard.data);if(wizard.step===3)connectionHints();}
    if(event.target.name==='dnsZone'){
      const p=get(view.id),zone=event.target.value.trim().toLowerCase();zones.set(p.id,zone);
      const short=zone&&(p.spec.domain===zone||p.spec.domain.endsWith('.'+zone))?p.dns.name.slice(0,-zone.length-1):'';
      $('[data-short-name]').textContent=short||t('Enter your DNS zone above');$('[data-copy-short]').disabled=!short;
    }
  },{signal});
  overlay.addEventListener('change',event=>{
    if(event.target.hasAttribute('data-submit-confirm')){$('[data-modal=send]').disabled=!event.target.checked;return;}
    if(event.target.closest('#publication-form')){dirty=true;captureForm();if(event.target.name==='kind'){wizard.data.domain='';wizard.data.includeWww=false;wizard.data.access='https';renderWizard();focusModal();}else if(wizard.step===3)connectionHints();}
  },{signal});
  overlay.addEventListener('submit',event=>{event.preventDefault();if(event.target.id==='publication-form')void nextStep();},{signal});
  modal.addEventListener('cancel',event=>{event.preventDefault();void requestClose();},{signal});confirm.addEventListener('cancel',()=>resolveConfirm(false),{signal});
  document.addEventListener('click',event=>{if(menu&&!menu.popup.contains(event.target)&&!menu.anchor.contains(event.target))closeMenu();},{signal});
  document.addEventListener('scroll',menuPositionLater,{capture:true,signal});window.addEventListener('resize',menuPositionLater,{signal});
  visualViewport?.addEventListener('resize',menuPositionLater,{signal});visualViewport?.addEventListener('scroll',menuPositionLater,{signal});
  window.addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}},{signal});
  document.addEventListener('keydown',event=>{
    if(menu){
      if(event.key==='Escape'){event.preventDefault();closeMenu(true);return;}
      if(menu.popup.contains(document.activeElement)){
        if(event.key==='Tab'){closeMenu(true);return;}
        if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){event.preventDefault();const items=[...menu.popup.querySelectorAll('button:not(:disabled)')],i=items.indexOf(document.activeElement);items[event.key==='Home'?0:event.key==='End'?items.length-1:(i+(event.key==='ArrowDown'?1:items.length-1))%items.length]?.focus();return;}
      }
    }
    if(event.target.matches('[data-tab]')&&['ArrowLeft','ArrowRight','Home','End'].includes(event.key)){
      event.preventDefault();const keys=['summary','checks','activity'],i=keys.indexOf(detailTab);detailTab=event.key==='Home'?keys[0]:event.key==='End'?keys[2]:keys[(i+(event.key==='ArrowRight'?1:2))%3];renderDetails(get(view.id));$(`#pub-tab-${detailTab}`).focus();
    }
  },{signal});
  await load();
}
