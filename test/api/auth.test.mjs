// Sign-in, separate portals, sessions, 2FA (required setup, codes, replay, recovery codes)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startStack, Session, totp, ADMIN, sleep } from '../support/stack.mjs';

let stack;
before(async () => { stack = await startStack(); });
after(async () => { await stack?.stop(); });

test('optional session query is anonymous-safe, uncached and keeps protected endpoints protected', async () => {
  for (const session of [stack.customer(), stack.admin()]) {
    const result = await session.get('/api/auth/session');
    assert.equal(result.status, 200);
    assert.deepEqual(result.json, { authenticated: false });
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal((await session.get('/api/auth/me')).status, 401);
  }
  const invalid = stack.customer();
  invalid.cookies.set('panel_session', 'invalid-token');
  assert.deepEqual((await invalid.get('/api/auth/session')).json, { authenticated: false });
  assert.equal((await invalid.get('/api/vms')).status, 401);
});

test('session discovery respects portal scope, logout and deleted accounts', async () => {
  const customer = await stack.customerWith('session-check@example.com');
  const info = await customer.get('/api/auth/session');
  assert.equal(info.status, 200);
  assert.equal(info.json.authenticated, true);
  assert.equal(info.json.user.email, 'session-check@example.com');
  assert.equal(info.json.user.isAdmin, false);
  const borrowed = new Session(stack.adminUrl);
  borrowed.cookies = new Map(customer.cookies);
  assert.deepEqual((await borrowed.get('/api/auth/session')).json, { authenticated: false });
  const admin = await stack.adminSession();
  const adminInfo = (await admin.get('/api/auth/session')).json;
  assert.equal(adminInfo.authenticated, true);
  assert.equal(adminInfo.user.isAdmin, true);
  const removed = await admin.req('DELETE', `/api/admin/users/${info.json.user.id}`);
  assert.ok(removed.status >= 200 && removed.status < 300, removed.text);
  assert.deepEqual((await customer.get('/api/auth/session')).json, { authenticated: false });
  await admin.post('/api/auth/logout');
  assert.deepEqual((await admin.get('/api/auth/session')).json, { authenticated: false });
});

test('both portals and console serve fresh HTML instead of a conditional 304', async () => {
  for (const [base, paths] of [[stack.customerUrl, ['/', '/index.html', '/console.html']], [stack.adminUrl, ['/', '/index.html']]]) {
    for (const path of paths) {
      const first = await fetch(base + path);
      const second = await fetch(base + path, { headers: { 'If-None-Match': '*', 'If-Modified-Since': 'Wed, 01 Jan 2030 00:00:00 GMT' } });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(first.headers.get('cache-control'), 'no-store');
      assert.notEqual(first.headers.get('content-security-policy'), second.headers.get('content-security-policy'));
      assert.equal(first.headers.get('etag'), null);
    }
  }
});

test('wrong password is refused with a generic message; the right one signs in', async () => {
  const s = stack.admin();
  const bad = await s.post('/api/auth/login', { email: ADMIN.email, password: 'wrong-password-123' });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error, 'Email or password is incorrect');
  const ok = await s.post('/api/auth/login', ADMIN);
  assert.equal(ok.status, 200);
  assert.equal((await s.get('/api/auth/me')).json.email, ADMIN.email);
});

test('customers cannot sign in on the admin port, and sessions do not cross portals', async () => {
  const c = await stack.customerWith('portal@example.com');
  const onAdmin = await stack.admin().post('/api/auth/login', { email: 'portal@example.com', password: 'another-long-password' });
  assert.equal(onAdmin.status, 401, 'same answer as a wrong password');

  const borrowed = new Session(stack.adminUrl);
  borrowed.cookies = new Map(c.cookies);          // customer cookie sent to the admin port
  assert.equal((await borrowed.get('/api/admin/users')).status, 401);

  const a = await stack.adminSession();
  const reversed = new Session(stack.customerUrl);
  reversed.cookies = new Map(a.cookies);          // admin cookie sent to the customer port
  assert.equal((await reversed.get('/api/vms')).status, 401);
});

test('the customer port has no admin routes at all', async () => {
  const c = await stack.customerWith('noadmin@example.com');
  assert.equal((await c.get('/api/admin/users')).status, 404);
});

test('sign-out ends the session', async () => {
  const c = await stack.customerWith('logout@example.com');
  assert.equal((await c.get('/api/vms')).status, 200);
  await c.post('/api/auth/logout');
  assert.equal((await c.get('/api/vms')).status, 401);
});

test('security headers are set', async () => {
  const r = await stack.customer().get('/');
  assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('required 2FA: set up at first sign-in, then codes; replay and reused recovery codes are refused', async () => {
  const a = await stack.adminSession();
  const created = await a.post('/api/admin/users', { email: 'mfa@example.com', password: 'another-long-password', requireTotp: true });
  assert.equal(created.status, 201);

  const c = stack.customer();
  const step1 = await c.post('/api/auth/login', { email: 'mfa@example.com', password: 'another-long-password' });
  assert.deepEqual(step1.json, { twoFactor: 'setup' });
  assert.equal((await c.get('/api/vms')).status, 401, 'no access before 2FA is set up');
  assert.deepEqual((await c.get('/api/auth/session')).json, { authenticated: false });

  const setup = await c.post('/api/auth/2fa/setup');
  assert.match(setup.json.qrSvg, /<svg/);
  const key = setup.json.key;
  assert.equal((await c.post('/api/auth/2fa/activate', { code: '000000' })).status, 400);
  const activated = await c.post('/api/auth/2fa/activate', { code: totp(key) });
  assert.equal(activated.status, 200);
  assert.equal(activated.json.recoveryCodes.length, 10);
  assert.equal((await c.get('/api/vms')).status, 200);
  const [recovery] = activated.json.recoveryCodes;

  // next sign-in: code step; the code used for activation can't be replayed
  await c.post('/api/auth/logout');
  assert.deepEqual((await c.post('/api/auth/login', { email: 'mfa@example.com', password: 'another-long-password' })).json, { twoFactor: 'verify' });
  assert.equal((await c.post('/api/auth/2fa/verify', { code: totp(key) })).status, 401, 'replay refused');
  assert.equal((await c.post('/api/auth/2fa/verify', { code: totp(key, 1) })).status, 200, 'next code accepted');

  // recovery code works exactly once
  for (const expected of [200, 401]) {
    await c.post('/api/auth/logout');
    await c.post('/api/auth/login', { email: 'mfa@example.com', password: 'another-long-password' });
    assert.equal((await c.post('/api/auth/2fa/verify', { code: recovery })).status, expected);
  }

  // a user with required 2FA cannot switch it off
  await sleep(10);
  await c.post('/api/auth/login', { email: 'mfa@example.com', password: 'another-long-password' });
  await c.post('/api/auth/2fa/verify', { code: activated.json.recoveryCodes[1] });
  const off = await c.post('/api/account/2fa/disable', { code: activated.json.recoveryCodes[2] });
  assert.equal(off.status, 403);
});
