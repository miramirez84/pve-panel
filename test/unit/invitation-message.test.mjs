import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInvitationMessage } from '../../src/invitation-message.js';

const base = {
  email: 'cliente@example.com', brand: 'eGeek - Cloud Panel',
  panel: 'https://panel.example.com', link: 'https://panel.example.com/#invite=example',
  expiresHours: 72, passwordLogin: true,
};

test('Spanish invitation keeps the one-time link and expiry in HTML and plain text', () => {
  const mail = createInvitationMessage(base);
  assert.equal(mail.subject, 'Tu acceso a eGeek - Cloud Panel');
  assert.match(mail.html, /<html lang="es">/);
  assert.match(mail.html, /Crear mi contraseña/);
  assert.match(mail.html, /<strong>3 días<\/strong>/);
  assert.match(mail.text, /3 días.*una vez/);
  for (const body of [mail.html, mail.text]) {
    assert.ok(body.includes(base.email));
    assert.ok(body.includes(base.link));
    assert.ok(!body.includes('EJEMPLO-SIN-VALIDEZ'));
    assert.ok(!body.includes('cliente@ejemplo.com'));
    assert.ok(!body.includes('PVE Panel Lab'));
  }
});

test('SSO-only invitation has no password instructions or personal-token warning', () => {
  const mail = createInvitationMessage({ ...base, passwordLogin: false, sso: 'Empresa', isAdmin: true });
  for (const body of [mail.html, mail.text]) {
    assert.ok(body.includes('como administrador'));
    assert.ok(body.includes('Inicia sesión con'));
    assert.ok(!body.includes(base.link));
    assert.ok(!body.includes('Crear mi contraseña'));
    assert.ok(!body.includes('3 días'));
    assert.ok(!body.includes('Este enlace es personal'));
  }
  assert.match(mail.html, /Abrir el panel/);
});

test('SSO, two-factor requirements, singular expiry and HTML escaping remain correct', () => {
  const mail = createInvitationMessage({
    ...base, brand: '<Cloud & Panel>', email: '<img src=x>@example.com',
    link: 'https://panel.example.com/#invite=x&quote="',
    sso: '<Empresa>', requireTotp: true, expiresHours: 24,
  });
  assert.match(mail.html, /&lt;Cloud &amp; Panel&gt;/);
  assert.match(mail.html, /&lt;img src=x&gt;@example.com/);
  assert.ok(!mail.html.includes('<img src=x>'));
  assert.match(mail.html, /x&amp;quote=&quot;/);
  assert.match(mail.html, /También puedes iniciar sesión/);
  assert.match(mail.html, /autenticación de dos factores/);
  assert.match(mail.text, /1 día/);
  assert.match(createInvitationMessage({ ...base, expiresHours: 1 }).text, /1 hora/);
});
