/**
 * Reverse-proxy (Traefik forwardAuth) single sign-on: identity headers from a trusted proxy,
 * user provisioning and linking, admin group sync, SSO-only mode, and the /auth/verify endpoint.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { testApp, signup } from './helpers.js';

const PROXY = '10.0.0.10'; // Traefik's address as seen by Tracker
const STRANGER = '203.0.113.5';

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
after(async () => {
  for (const a of apps) await a.cleanup();
});

async function proxyApp(overrides: Record<string, unknown> = {}) {
  const app = await testApp({
    authProxy: {
      enabled: true,
      trustedProxies: ['10.0.0.0/24', '::1/128'],
      userHeader: 'remote-user',
      emailHeader: 'remote-email',
      nameHeader: 'remote-name',
      groupsHeader: 'remote-groups',
      groupsSeparator: ',',
      autoCreate: true,
      adminGroups: ['tracker-admins'],
      logoutUrl: 'https://auth.example.com/logout',
    },
    ...overrides,
  } as any);
  apps.push(app);
  return app;
}

const ident = (user: string, extra: Record<string, string> = {}) => ({
  'remote-user': user,
  'remote-email': `${user}@corp.example`,
  'remote-name': user.replace(/^\w/, (c) => c.toUpperCase()) + ' Person',
  ...extra,
});

async function me(app: any, headers: Record<string, string>, remoteAddress = PROXY) {
  const res = await app.inject({ method: 'GET', url: '/api/v1/me', headers, remoteAddress });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

test('identity headers are ignored unless proxy auth is enabled', async () => {
  const app = await testApp();
  apps.push(app);
  assert.equal((await me(app, ident('alice'))).status, 401);
});

test('identity headers are ignored when they do not come from a trusted proxy (spoofing)', async () => {
  const app = await proxyApp();
  assert.equal((await me(app, ident('mallory'), STRANGER)).status, 401);
  // X-Forwarded-For cannot launder an untrusted peer.
  assert.equal((await me(app, { ...ident('mallory'), 'x-forwarded-for': PROXY }, STRANGER)).status, 401);
});

test('first request provisions the user; later requests resolve the same account', async () => {
  const app = await proxyApp();
  const first = await me(app, ident('alice'));
  assert.equal(first.status, 200);
  assert.equal(first.body.email, 'alice@corp.example');
  assert.equal(first.body.name, 'Alice Person');
  assert.equal(first.body.is_admin, false);
  const again = await me(app, ident('alice', { 'remote-name': 'Alice Renamed' }));
  assert.equal(again.body.id, first.body.id);
  assert.equal(again.body.name, 'Alice Renamed', 'profile details follow the identity provider');
});

test('an existing local account is linked by email', async () => {
  const app = await proxyApp();
  const local = await signup(app, 'Bob Local');
  const res = await me(app, { 'remote-user': 'bob.sso', 'remote-email': local.user.email.toUpperCase() });
  assert.equal(res.status, 200);
  assert.equal(res.body.id, local.user.id);
});

test('admin rights follow the configured groups', async () => {
  const app = await proxyApp();
  await signup(app, 'First Local Admin'); // first account on the instance is admin
  assert.equal((await me(app, ident('carol', { 'remote-groups': 'staff, tracker-admins' }))).body.is_admin, true);
  assert.equal((await me(app, ident('carol', { 'remote-groups': 'staff' }))).body.is_admin, false, 'revoked when no longer in the group');
});

test('auto-creation can be disabled; deactivated users are refused', async () => {
  const strict = await proxyApp();
  strict.ctx.config.authProxy.autoCreate = false;
  const r = await me(strict, ident('dave'));
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'account_not_provisioned');

  const app = await proxyApp();
  const erin = await me(app, ident('erin'));
  app.ctx.db.run('UPDATE users SET is_active = 0 WHERE id = ?', [erin.body.id]);
  assert.equal((await me(app, ident('erin'))).status, 403);
});

test('proxy-authenticated mutations are subject to the CSRF origin check', async () => {
  const app = await proxyApp();
  const post = (headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/v1/projects', remoteAddress: PROXY, headers: { ...ident('frank'), ...headers }, payload: { name: 'P' } });
  assert.equal((await post({ origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await post({ origin: 'http://tracker.test' })).statusCode, 201);
});

test('instance info advertises the sign-in mode; SSO-only mode disables passwords', async () => {
  const app = await proxyApp();
  app.ctx.config.localLogin = false;
  const info = JSON.parse((await app.inject({ method: 'GET', url: '/api/v1/instance' })).body);
  assert.deepEqual(info.auth, { local_login: false, proxy: true, logout_url: 'https://auth.example.com/logout' });
  for (const [url, payload] of [
    ['/api/v1/auth/login', { email: 'x@y.z', password: 'password123' }],
    ['/api/v1/auth/signup', { name: 'X', email: 'x@y.z', password: 'password123' }],
    ['/api/v1/auth/password_reset', { email: 'x@y.z' }],
  ] as const) {
    const res = await app.inject({ method: 'POST', url, payload });
    assert.equal(res.statusCode, 403, url);
    assert.equal(JSON.parse(res.body).code, 'local_login_disabled');
  }
  // API tokens keep working for integrations.
  const user = await me(app, ident('gina'));
  const tok = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { 'x-trackertoken': user.body.api_token }, remoteAddress: STRANGER });
  assert.equal(tok.statusCode, 200);
});

test('GET /auth/verify works as a Traefik forwardAuth target', async () => {
  const app = await testApp();
  apps.push(app);
  const admin = await signup(app, 'Verify Admin');
  const user = await signup(app, 'Verify User');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/verify' })).statusCode, 401);
  const ok = await app.inject({ method: 'GET', url: '/api/v1/auth/verify', headers: { 'x-trackertoken': user.token } });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['x-tracker-user'], user.user.username);
  assert.equal(ok.headers['x-tracker-email'], user.user.email);
  assert.equal(ok.headers['x-tracker-admin'], 'false');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/verify?admin=true', headers: { 'x-trackertoken': user.token } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/verify?admin=true', headers: { 'x-trackertoken': admin.token } })).statusCode, 200);
});

test('proxy configuration is validated at startup', async () => {
  const { loadConfig } = await import('../src/config.js');
  assert.throws(() => loadConfig({ authProxy: { enabled: true, trustedProxies: [] } as any }), /AUTH_PROXY_TRUSTED_PROXIES/);
  assert.throws(() => loadConfig({ authProxy: { enabled: true, trustedProxies: ['not-an-ip'] } as any }), /not-an-ip/);
  assert.throws(() => loadConfig({ localLogin: false }), /AUTH_LOCAL_LOGIN/);
});
