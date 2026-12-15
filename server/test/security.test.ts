/** Security regression tests. Each test pins down a specific vulnerability class. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { testApp, signup, type Client } from './helpers.js';
import { isPrivateAddress } from '../src/lib/net.js';
import { redactUrl } from '../src/app.js';

let app: Awaited<ReturnType<typeof testApp>>;
let owner: Client;
let pid: number;

before(async () => {
  // Production-like: private webhook targets blocked.
  app = await testApp({ webhookAllowPrivate: false });
  owner = await signup(app, 'Sec Owner');
  pid = (await owner.post('/projects', { name: 'Sec' })).id;
});
after(async () => app.cleanup());

async function login(email: string, password = 'password123') {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password } });
  return res.cookies.find((c) => c.name === 'tracker_session')!.value;
}

// ---------------------------------------------------------------------------------------- mass assignment

test('unknown body fields cannot write arbitrary columns (mass assignment)', async () => {
  const before = await owner.get(`/projects/${pid}`);
  const r = await owner.req('PUT', `/projects/${pid}`, { name: 'Renamed', version: 99999, created_at: 'hacked', id: 777 });
  assert.equal(r.status, 200);
  assert.equal(r.body.name, 'Renamed');
  assert.notEqual(r.body.version, 99999 + 1);
  assert.equal(r.body.created_at, before.created_at);
  assert.equal(r.body.id, pid);
});

test('body keys can never reach SQL as identifiers', async () => {
  const r = await owner.req('PUT', `/projects/${pid}`, { "name = 'pwned' WHERE 1=1; --": 1 });
  assert.ok(r.status < 500, `got ${r.status}`);
  assert.notEqual((await owner.get(`/projects/${pid}`)).name, 'pwned');
});

test('database helpers reject unsafe identifiers', () => {
  assert.throws(() => app.ctx.db.update('projects', pid, { 'name = 1; --': 'x' } as any), /identifier/);
  assert.throws(() => app.ctx.db.insert('projects; DROP TABLE users', { name: 'x' }), /identifier/);
});

// ---------------------------------------------------------------------------------------- CSRF

test('cookie-authenticated mutations require a same-origin Origin header (CSRF)', async () => {
  const cookie = await login(owner.user.email);
  const attempt = (headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: `/api/v1/projects/${pid}/stories`, cookies: { tracker_session: cookie }, headers, payload: { name: 'csrf' } });
  assert.equal((await attempt({ origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await attempt({})).statusCode, 403, 'missing Origin and Referer is rejected');
  assert.equal((await attempt({ referer: 'https://evil.example/page' })).statusCode, 403);
  assert.equal((await attempt({ origin: 'http://tracker.test' })).statusCode, 201);
  // Safe methods and token-authenticated API clients are unaffected.
  const get = await app.inject({ method: 'GET', url: '/api/v1/me', cookies: { tracker_session: cookie } });
  assert.equal(get.statusCode, 200);
  assert.equal((await owner.req('POST', `/projects/${pid}/stories`, { name: 'token client' }, { origin: 'https://evil.example' })).status, 201);
});

// ---------------------------------------------------------------------------------------- SSRF

test('webhooks cannot target private, loopback or link-local addresses (SSRF)', async () => {
  for (const url of [
    'http://127.0.0.1:8080/x',
    'http://localhost/x',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://0.0.0.0/',
    'http://2130706433/', // 127.0.0.1 as an integer
  ]) {
    const r = await owner.req('POST', `/projects/${pid}/webhooks`, { url });
    assert.equal(r.status, 400, `${url} should be rejected, got ${r.status}`);
  }
  assert.equal((await owner.req('POST', `/projects/${pid}/webhooks`, { url: 'https://93.184.215.14/hook', enabled: false })).status, 201);
});

test('private address classifier', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '224.0.0.1']) {
    assert.ok(isPrivateAddress(ip), ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.215.14', '2606:4700::1111']) assert.ok(!isPrivateAddress(ip), ip);
});

// ---------------------------------------------------------------------------------------- headers & logs

test('responses carry hardening headers', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/v1/instance' });
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers['referrer-policy'], 'strict-origin-when-cross-origin');
});

test('API tokens in query strings are redacted from logs', () => {
  assert.equal(redactUrl('/api/v1/events?project_ids=1&token=secret123'), '/api/v1/events?project_ids=1&token=[REDACTED]');
  assert.equal(redactUrl('/api/v1/integrations/vcs?token=abc'), '/api/v1/integrations/vcs?token=[REDACTED]');
  assert.equal(redactUrl('/api/v1/projects'), '/api/v1/projects');
});

// ---------------------------------------------------------------------------------------- sessions

test('changing your password signs out your other sessions', async () => {
  const u = await signup(app, 'Session User');
  const other = await login(u.user.email);
  const current = await login(u.user.email);
  const res = await app.inject({
    method: 'PUT',
    url: '/api/v1/me',
    cookies: { tracker_session: current },
    headers: { origin: 'http://tracker.test' },
    payload: { current_password: 'password123', new_password: 'new-password-456' },
  });
  assert.equal(res.statusCode, 200);
  const stillIn = await app.inject({ method: 'GET', url: '/api/v1/me', cookies: { tracker_session: current } });
  assert.equal(stillIn.statusCode, 200, 'the session that changed the password stays signed in');
  const kicked = await app.inject({ method: 'GET', url: '/api/v1/me', cookies: { tracker_session: other } });
  assert.equal(kicked.statusCode, 401, 'other sessions are revoked');
});

test('repeated failed logins are throttled', async () => {
  const u = await signup(app, 'Throttle User');
  let last = 0;
  for (let i = 0; i < 12; i++) {
    last = (await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: u.user.email, password: 'wrong-password' } })).statusCode;
  }
  assert.equal(last, 429);
});

test('viewers cannot modify other members (role or color)', async () => {
  const v = await signup(app, 'Viewer Color');
  await owner.post(`/projects/${pid}/memberships`, { email: v.user.email, role: 'viewer' });
  const ms = await owner.get(`/projects/${pid}/memberships`);
  const ownerM = ms.find((m: any) => m.person.id === owner.user.id);
  const mine = ms.find((m: any) => m.person.id === v.user.id);
  assert.equal((await v.req('PUT', `/projects/${pid}/memberships/${ownerM.id}`, { project_color: '#000000' })).status, 403);
  assert.equal((await v.req('PUT', `/projects/${pid}/memberships/${mine.id}`, { project_color: '#000000' })).status, 200);
  assert.equal((await v.req('PUT', `/projects/${pid}/memberships/${mine.id}`, { role: 'owner' })).status, 403);
});

test('live event streams are capped per user', async () => {
  const u = await signup(app, 'Stream User');
  const cap = app.ctx.config.maxStreamsPerUser;
  // Simulate the cap being reached (opening real streams would hold sockets open).
  for (let i = 0; i < cap; i++) app.ctx.streams.open(u.user.id, () => {});
  const r = await u.req('GET', '/events');
  assert.equal(r.status, 429);
});

// ---------------------------------------------------------------------------------------- round 2

test('public projects do not expose member email addresses to non-members', async () => {
  const pub = await owner.post('/projects', { name: 'Public One', public: true });
  await owner.post(`/projects/${pub.id}/stories`, { name: 'visible story' });
  const outsider = await signup(app, 'Public Outsider');
  for (const client of [null, outsider]) {
    const get = async (u: string) => {
      const res = await app.inject({ method: 'GET', url: `/api/v1${u}`, headers: client ? { 'x-trackertoken': client.token } : {} });
      assert.equal(res.statusCode, 200, u);
      return res.body;
    };
    for (const u of [`/projects/${pub.id}/memberships`, `/projects/${pub.id}/activity`]) {
      assert.ok(!(await get(u)).includes(owner.user.email), `${u} leaks email to ${client ? 'non-member' : 'anonymous'}`);
    }
  }
  // Members still see their teammates' emails.
  const ms = await owner.get(`/projects/${pub.id}/memberships`);
  assert.equal(ms[0].person.email, owner.user.email);
});

test('password reset requests are rate limited (mailbox flooding)', async () => {
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    statuses.push((await app.inject({ method: 'POST', url: '/api/v1/auth/password_reset', payload: { email: 'victim@example.com' }, remoteAddress: '10.9.9.1' })).statusCode);
  }
  assert.ok(statuses.slice(0, 5).every((s) => s === 200));
  assert.equal(statuses.at(-1), 429);
});

test('sign-ups are rate limited per address', async () => {
  let last = 0;
  for (let i = 0; i < 25; i++) {
    last = (await app.inject({ method: 'POST', url: '/api/v1/auth/signup', payload: { name: `Bulk ${i}`, email: `bulk${i}@example.com`, password: 'password123' }, remoteAddress: '10.9.9.2' })).statusCode;
  }
  assert.equal(last, 429);
});

test('invitation tokens cannot be brute-forced quickly', async () => {
  let last = 0;
  for (let i = 0; i < 40; i++) last = (await app.inject({ method: 'GET', url: `/api/v1/auth/invitation/guess${i}`, remoteAddress: '10.9.9.3' })).statusCode;
  assert.equal(last, 429);
});

test('unattached uploads per user are capped (disk exhaustion)', async () => {
  const cap = app.ctx.config.maxPendingUploads;
  const boundary = 'cap';
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhi\r\n--${boundary}--\r\n`;
  let last = 0;
  for (let i = 0; i <= cap; i++) {
    last = (
      await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${pid}/uploads`,
        headers: { 'x-trackertoken': owner.token, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: body,
      })
    ).statusCode;
  }
  assert.equal(last, 429);
});

test('HTTPS deployments send HSTS and a restrictive Permissions-Policy', async () => {
  const https = await (await import('./helpers.js')).testApp({ baseUrl: 'https://tracker.example.com' });
  try {
    const res = await https.inject({ method: 'GET', url: '/api/v1/instance' });
    assert.match(String(res.headers['strict-transport-security']), /max-age=\d+/);
    assert.match(String(res.headers['permissions-policy']), /camera=\(\)/);
  } finally {
    await https.cleanup();
  }
  const res = await app.inject({ method: 'GET', url: '/api/v1/instance' });
  assert.equal(res.headers['strict-transport-security'], undefined, 'no HSTS on plain-HTTP deployments');
});

test('post-login redirect only allows same-site paths', async () => {
  const { safeNextPath } = await import('../../web/src/util.js');
  for (const bad of ['//evil.example', '/\\evil.example', '/\\/evil.example', 'https://evil.example', 'javascript:alert(1)', '/%0d%0aSet-Cookie', '', null]) {
    assert.equal(safeNextPath(bad as any), '/', String(bad));
  }
  assert.equal(safeNextPath('/projects/1/stories/2?x=1'), '/projects/1/stories/2?x=1');
});
