import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import en from '../../web/shared/locales/en.js';
import es from '../../web/shared/locales/es.js';
import { t, getLanguage, getLocale, translateError } from '../../web/shared/i18n.js';

test('customer localization defaults to Spanish, supports English and leaves admin English', () => {
  const originalDocument = globalThis.document;
  const originalStorage = globalThis.localStorage;
  let language = null;
  globalThis.document = { documentElement: { hasAttribute: () => true } };
  globalThis.localStorage = { getItem: () => language };
  try {
    assert.equal(getLanguage(), 'es');
    assert.equal(getLocale(), 'es-PY');
    assert.equal(t('Sign in'), 'Ingresar');
    assert.equal(t('Signed in as {0}.', {0: 'david{1}@example.com'}), 'Sesión iniciada como david{1}@example.com.');
    assert.equal(translateError('This SSH key is already in your account'), 'Esta clave SSH ya está en su cuenta');
    assert.equal(translateError('Could not update authorized_keys: exit 1'), 'No se pudo actualizar authorized_keys: exit 1');
    assert.equal(translateError('EIO /dev/sda: device error'), 'EIO /dev/sda: device error');
    language = 'en';
    assert.equal(t('SSH keys'), 'SSH keys');
    language = 'unknown';
    assert.equal(getLanguage(), 'es');
    document.documentElement.hasAttribute = () => false;
    assert.equal(t('Sign in'), 'Sign in');
  } finally {
    globalThis.document = originalDocument;
    globalThis.localStorage = originalStorage;
  }
});

test('dictionaries preserve interpolation parameters and cover all explicit translation calls', () => {
  assert.deepEqual(Object.keys(es).sort(), Object.keys(en).sort());
  const parameters = value => [...new Set(value.match(/\{\d+\}/g) ?? [])].sort();
  for (const key of Object.keys(en)) {
    assert.ok(es[key].trim(), key);
    assert.deepEqual(parameters(es[key]), parameters(en[key]), key);
  }
  for (const file of ['customer/app.js', 'customer/netmap.js', 'customer/console.js', 'shared/ui.js', 'shared/twofa.js', 'shared/passkeys.js', 'shared/signin.js', 'shared/publications.js', 'shared/customer-publications.js']) {
    const source = fs.readFileSync(new URL('../../web/' + file, import.meta.url), 'utf8');
    for (const match of source.matchAll(/\b(?:tr|t|notify)\(("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g)) {
      const key = match[1][0] === '"' ? JSON.parse(match[1]) : match[1].slice(1, -1);
      assert.ok(Object.hasOwn(en, key), `${file}: ${key}`);
    }
  }
});
