// The Budget guard on real routes (test plan 5.2 "GU"): the switch, the router, /access, and the
// route x caller sweep over every /api/budget route in the OpenAPI registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAPIHono } from '@hono/zod-openapi';
import { createApp } from '../src/app.ts';
import { requireAuth, createApiKey } from '../src/auth.ts';
import { budgetGuard } from '../src/budget/guard.ts';
import type { Env } from '../src/env.ts';
import { setupBudget, callers, callerHeaders, openSession, ADMIN } from './budget-helpers.ts';

// What the matrix says for each caller from callers(). `media` is refused before the guard: a media
// token is never a Bearer (auth.ts), so it gets 401 on any route but an image.
const EXPECT = {
  admin: 'direct', alexOwn: 'direct', samOwn: 'direct', automationAlex: 'direct',
  noOwner: 'session-required', sharedOwner: 'session-required', wall: 'session-required', wallAlexOwned: 'session-required',
  automation: 'denied', kidLeo: 'denied', everydayAlex: 'denied', widgets: 'denied', connectedApp: 'denied', mcp: 'denied',
} as const;
const OPEN_TO_ANY_SIGNED_IN = new Set(['GET /api/budget/access']); // the guard lets these through to answer
/** The routes a shared device calls before it has a session (to open one, or to end it): the guard lets
 * `session-required` callers through to them and still refuses `denied` ones. */
const OPENS_SESSION = /^\/api\/budget\/session(\/|$)/;
/** Called by Plaid, not by a family key: public on purpose (auth.ts PUBLIC_PATH, the guard lets it through) and protected by its signed
 * token instead (budget-webhook.test.ts, WH-02 and WH-06). Every caller reaches it, with no key at all, and it ignores what it can't verify. */
const PUBLIC_ROUTES = new Set(['POST /api/budget/plaid/webhook']);
/** Only a grown-up's own device may set or remove the PIN: the handler refuses a session. */
const DIRECT_ONLY = new Set(['PUT /api/budget/pin', 'DELETE /api/budget/pin']);

const url = (p: string) => p.replace(/\{[^}]+\}/g, 'x');
const send = (s: Awaited<ReturnType<typeof setupBudget>>, method: string, path: string, key: string, name?: string, extra: Record<string, string> = {}) =>
  s.raw(path, { method, headers: { 'Content-Type': 'application/json', ...(name ? callerHeaders(name) : {}), ...extra }, ...(method === 'GET' || method === 'DELETE' ? {} : { body: '{}' }) }, key);

test('GET /access answers for every signed-in key with the right access', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  for (const [name, want] of Object.entries(EXPECT)) {
    const r = await send(s, 'GET', '/api/budget/access', k[name as keyof typeof k], name);
    assert.equal(r.status, 200, name);
    const body = await r.json() as any;
    assert.equal(body.access, want, name);
    assert.equal(body.enabled, true);
    assert.equal(body.pinSet, false);
    assert.equal(body.passkeys, false);
  }
  assert.ok([401, 403].includes((await send(s, 'GET', '/api/budget/access', k.media)).status), 'a media token is not a sign-in');
});

test('GET /access reports whether a PIN and a passkey exist', async () => {
  const s = await setupBudget();
  await s.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetPinHash', 'pbkdf2$fake')").run();
  await s.db.prepare("INSERT INTO passkeys (id, credential_id, public_key, name, created_at) VALUES ('p1','c1','pk','Phone',?)").bind(new Date().toISOString()).run();
  const body = (await s.req('/api/budget/access')).json;
  assert.deepEqual([body.pinSet, body.passkeys], [true, true]);
});

test('GET /access without a key is 401', async () => {
  const s = await setupBudget();
  assert.equal((await s.raw('/api/budget/access', {}, 'kw_nope')).status, 401);
});

test('route x caller: every /api/budget route in the registry matches the matrix', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const app = createApp();
  const routes = app.openAPIRegistry.definitions.filter((d: any) => d.type === 'route' && /^\/api\/budget(\/|$)/.test(d.route.path)).map((d: any) => ({ method: String(d.route.method).toUpperCase(), path: url(d.route.path as string) }));
  assert.ok(routes.some((r) => r.method === 'GET' && r.path === '/api/budget/access'), 'GET /access is registered');
  for (const { method, path } of routes) {
    if (PUBLIC_ROUTES.has(`${method} ${path}`)) {
      for (const name of [...Object.keys(EXPECT), 'media']) assert.equal((await send(s, method, path, k[name as keyof typeof k], name)).status, 200, `${name} ${method} ${path}: public`);
      assert.equal((await app.request(path, { method, body: '{}' }, s.env, s.ctx)).status, 200, `no key at all ${method} ${path}`);
      continue;
    }
    for (const [name, want] of Object.entries(EXPECT)) {
      const label = `${name} ${method} ${path}`;
      const res = await send(s, method, path, k[name as keyof typeof k], name);
      if (OPEN_TO_ANY_SIGNED_IN.has(`${method} ${path}`)) { assert.equal(res.status, 200, label); continue; }
      const body = await res.json().catch(() => null) as any;
      if (want === 'denied') { assert.equal(res.status, 403, label); assert.notEqual(body?.locked, true, label); }
      else if (want === 'session-required' && OPENS_SESSION.test(path)) assert.ok(![401, 403].includes(res.status), `${label}: opens a session, so it needs none (got ${res.status})`);
      else if (want === 'session-required') {
        assert.equal(res.status, 401, label); assert.equal(body?.locked, true, label);
        // A made-up session token doesn't unlock it, and a denied caller's token is never looked at.
        const bogus = await send(s, method, path, k[name as keyof typeof k], name, { 'X-Budget-Session': 'bogus' });
        assert.equal(bogus.status, 401, `${label} with a made-up session`);
      } else assert.ok(![401, 403].includes(res.status), `${label}: the handler runs (got ${res.status})`);
    }
    assert.ok([401, 403].includes((await send(s, method, path, k.media)).status), `media ${method} ${path}`);
  }
});

test('route x caller with a valid Budget session: session-required callers reach the handler, everyone else is as before', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const app = createApp();
  const routes = app.openAPIRegistry.definitions.filter((d: any) => d.type === 'route' && /^\/api\/budget(\/|$)/.test(d.route.path)).map((d: any) => ({ method: String(d.route.method).toUpperCase(), path: url(d.route.path as string) }));
  const wallToken = await openSession(s, k.wall);
  for (const { method, path } of routes) {
    for (const [name, want] of Object.entries(EXPECT)) {
      const label = `${name} ${method} ${path}`;
      const key = k[name as keyof typeof k];
      if (OPEN_TO_ANY_SIGNED_IN.has(`${method} ${path}`) || PUBLIC_ROUTES.has(`${method} ${path}`)) continue;
      if (want === 'session-required') {
        const token = await openSession(s, key); // a fresh session for this one call: DELETE /session ends it
        const res = await send(s, method, path, key, name, { 'X-Budget-Session': token });
        assert.notEqual(res.status, 401, `${label}: a valid session unlocks it`);
        if (DIRECT_ONLY.has(`${method} ${path}`)) assert.ok([400, 403].includes(res.status), `${label}: never succeeds inside a session (got ${res.status}; an empty body fails validation first)`);
        else assert.notEqual(res.status, 403, `${label}: the handler runs`);
      } else {
        // The wall's token on a caller that isn't the wall: denied stays 403 (GU-03), direct has no use for it.
        const res = await send(s, method, path, key, name, { 'X-Budget-Session': wallToken });
        if (want === 'denied') assert.equal(res.status, 403, label);
        else assert.ok(![401].includes(res.status), `${label}: a direct caller never needed a session`);
      }
    }
  }
});

test('a session opened on one device does not unlock another', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const token = await openSession(s, k.wall);
  for (const other of [k.wallAlexOwned, k.noOwner, k.sharedOwner]) assert.equal((await send(s, 'GET', '/api/budget/rev', other, undefined, { 'X-Budget-Session': token })).status, 401);
  assert.equal((await send(s, 'GET', '/api/budget/rev', k.wall, undefined, { 'X-Budget-Session': token })).status, 200);
});

test('every /api/budget route is in the OpenAPI registry (a route without a schema fails)', () => {
  const app = createApp();
  const registered = new Set(app.openAPIRegistry.definitions.filter((d: any) => d.type === 'route').map((d: any) => `${String(d.route.method).toUpperCase()} ${url(d.route.path)}`));
  const mounted = app.routes.filter((r) => /^\/api\/budget(\/|$)/.test(r.path) && r.method !== 'ALL').map((r) => `${r.method} ${r.path.replace(/:[^/]+/g, 'x')}`);
  assert.ok(mounted.length > 0, 'Budget routes are mounted');
  for (const m of mounted) assert.ok(registered.has(m), `${m} is registered with createRoute()`);
});

test('every route answers 404 while the switch is off, for every signed-in key', async () => {
  const s = await setupBudget({ off: true });
  const k = await callers(s);
  const app = createApp();
  const routes = app.openAPIRegistry.definitions.filter((d: any) => d.type === 'route' && /^\/api\/budget(\/|$)/.test(d.route.path)).map((d: any) => ({ method: String(d.route.method).toUpperCase(), path: url(d.route.path as string) }));
  for (const { method, path } of routes) {
    if (method === 'DELETE' && path === '/api/budget') continue; // "Delete all budget data" works while Budget is off (R16.4; budget-delete.test.ts DE-03)
    for (const name of Object.keys(EXPECT)) assert.equal((await send(s, method, path, k[name as keyof typeof k], name)).status, 404, `${name} ${method} ${path}`);
  }
  assert.equal((await send(s, 'GET', '/api/budget/nothing-here', ADMIN)).status, 404);
});

test('display keys reach the guard, not the deny-by-default list (GU-05)', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const wall = await send(s, 'GET', '/api/budget/access', k.wall);
  assert.equal(wall.status, 200);
  const other = await send(s, 'GET', '/api/budget/anything', k.wall);
  assert.equal(other.status, 401, 'the guard answers locked, not "display key cannot access this route"');
  assert.equal(((await other.json()) as any).locked, true);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal((await send(s, method, '/api/budget/anything', k.wall)).status, 401, method);
  assert.equal((await send(s, 'GET', '/api/budget/anything', k.kidLeo)).status, 403);
  assert.equal((await send(s, 'GET', '/api/notes-that-do-not-exist', k.wall)).status, 403, 'other routes are still closed to display keys');
});

test('a denied caller never reaches a handler, whatever session token it sends', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  let reached = 0;
  const app = new OpenAPIHono<{ Bindings: Env }>();
  app.use('/api/*', requireAuth);
  app.use('/api/budget/*', budgetGuard);
  app.all('/api/budget/probe', (c) => { reached++; return c.json({ ok: true }); });
  const call = (key: string, name: string, headers: Record<string, string> = {}) =>
    app.request('/api/budget/probe', { headers: { Authorization: `Bearer ${key}`, ...callerHeaders(name), ...headers } }, s.env, s.ctx);
  for (const name of ['automation', 'kidLeo', 'everydayAlex', 'widgets', 'connectedApp', 'mcp']) {
    assert.equal((await call(k[name as keyof typeof k], name, { 'X-Budget-Session': 'taken-from-the-wall' })).status, 403, name);
  }
  assert.equal(reached, 0);
  assert.equal((await call(k.wall, 'wall')).status, 401);
  assert.equal(reached, 0, 'session-required without a session stops at the guard');
  assert.equal((await call(k.alexOwn, 'alexOwn')).status, 200);
  assert.equal(reached, 1);
});

test('access is decided on every request: a grown-up owner who stops being one loses direct access', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  assert.equal((await send(s, 'GET', '/api/budget/anything', k.alexOwn)).status, 404, 'direct: the handler is reached (no such route)');
  await s.db.prepare('UPDATE members SET grown_up = 0 WHERE id = ?').bind(s.alex.id).run();
  assert.equal((await send(s, 'GET', '/api/budget/anything', k.alexOwn)).status, 401);
  assert.equal((await send(s, 'GET', '/api/budget/anything', k.automationAlex)).status, 403);
  assert.equal((await s.req('/api/budget/access', 'GET', undefined, k.alexOwn)).json.access, 'session-required');
});

test("Kinwall's own app (an OAuth sign-in with a device-app grant) counts as a person's device", async () => {
  const s = await setupBudget();
  await s.db.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES ('app','Kinwall app','[]',?)").bind(new Date().toISOString()).run();
  await s.db.prepare("INSERT INTO oauth_grants (id, client_id, scope, created_at, device_app) VALUES ('g-app','app','admin',?,1)").bind(new Date().toISOString()).run();
  const mine = await createApiKey(s.db, 'Kinwall app', 'admin', { kind: 'oauth', owner: s.alex.id });
  await s.db.prepare("UPDATE api_keys SET oauth_grant_id = 'g-app' WHERE id = ?").bind(mine.id).run();
  assert.equal((await s.req('/api/budget/access', 'GET', undefined, mine.key)).json.access, 'direct');
});
