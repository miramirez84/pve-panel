import en from './locales/en.js?v=20261228-restore-overview-1';
import es from './locales/es.js?v=20261228-restore-overview-1';

const dictionaries = { en, es };
const storageKey = 'pve-panel-language';

// Shared components also serve the admin portal, whose language remains English.
export function getLanguage() {
  if (typeof document === 'undefined' || !document.documentElement.hasAttribute('data-customer-portal')) return 'en';
  try { return localStorage.getItem(storageKey) === 'en' ? 'en' : 'es'; }
  catch { return 'es'; }
}

export function getLocale() { return getLanguage() === 'es' ? 'es-PY' : 'en-US'; }

// Values are substituted once, so braces in user-provided names remain literal.
// HTML callers must escape interpolated values with esc(), as before localization.
export function t(key, values = {}) {
  const dictionary = dictionaries[getLanguage()];
  const message = Object.hasOwn(dictionary, key) ? dictionary[key] : Object.hasOwn(en, key) ? en[key] : key;
  return String(message).replace(/\{(\d+)\}/g, (token, index) => Object.hasOwn(values, index) ? String(values[index]) : token);
}

export function translateError(message) {
  if (!message) return message;
  if (Object.hasOwn(en, message)) return t(message);
  for (const key of ['Could not update authorized_keys: {0}', 'Could not change SSH password access: {0}', 'Your plan allows {0} snapshots. Delete one to create another.']) {
    const [prefix, suffix] = key.split('{0}');
    if (message.startsWith(prefix) && message.endsWith(suffix)) {
      return t(key, { 0: message.slice(prefix.length, suffix ? -suffix.length : undefined) });
    }
  }
  return message; // Preserve unknown technical diagnostics rather than guessing.
}

export function initLanguageControls() {
  document.documentElement.lang = getLanguage();
  for (const element of document.querySelectorAll('[data-i18n]')) {
    const key = element.dataset.i18n;
    // Translate only authored text; labels may also contain inputs or counters.
    for (const node of element.childNodes) {
      if (node.nodeType === 3 && node.textContent.trim() === key) {
        node.textContent = node.textContent.replace(key, t(key));
        break;
      }
    }
  }
  for (const attribute of ['title', 'placeholder', 'aria-label']) {
    for (const element of document.querySelectorAll(`[data-i18n-${attribute}]`)) {
      element.setAttribute(attribute, t(element.getAttribute(`data-i18n-${attribute}`)));
    }
  }
  for (const select of document.querySelectorAll('[data-language-select]')) {
    select.value = getLanguage();
    select.setAttribute('aria-label', t('Language'));
    select.addEventListener('change', () => {
      if (!Object.hasOwn(dictionaries, select.value)) return;
      try { localStorage.setItem(storageKey, select.value); }
      catch { select.value = getLanguage(); return; }
      // Rebuild all views and shared components consistently, preserving hash/session.
      location.reload();
    });
  }
}
