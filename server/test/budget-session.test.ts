// Grown-up sign-in on shared devices (test plan 5.3 "SE"): the Budget PIN, Budget sessions, unlocking
// with the PIN or a passkey, and what a session does not open.
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApiKey } from '../src/auth.ts';
import { __resetVerifiers, __setVerifiers } from '../src/webauthn.ts';
import { hashPin, verifyPin } from '../src/routes/quiet-pin.ts';
import { setupBudget, callers, callerHeaders, openSession, addPasskey, passkeyAssertion, rawRows, TEST_PIN, ALEX_CREDENTIAL, ADMIN, type BudgetSetup } from './budget-helpers.ts';

/** Every console line written while `fn` runs. */
async function captureLogs(fn: () => Promise<unknown>) {
  const lines: string[] = [];
  const names = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const saved = names.map((n) => console[n]);
  for (const n of names) console[n] = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try { await fn(); } finally { names.forEach((n, i) => { console[n] = saved[i]; }); }
  return { lines };
}

afterEach(() => { mock.timers.reset(); __resetVerifiers(); });

const events = async (s: BudgetSetup, kind?: string): Promise<any[]> =>
  (await rawRows(s, 'security_events')).filter((e) => !kind || e.kind === kind).map((e) => ({ ...e, detail: e.detail ? JSON.parse(e.detail as string) : null }));
const unlock = (s: BudgetSetup, key: string, pin: string) => s.req('/api/budget/session/pin', 'POST', { pin }, key);
const withToken = (s: BudgetSetup, path: string, key: string, token: string | null, method = 'GET') =>
  s.raw(path, { method, headers: token ? { 'X-Budget-Session': token } : {} }, key);
const wallFamily = async (s: BudgetSetup, n: number) => {
  const keys: string[] = [];
  for (let i = 0; i < n; i++) keys.push((await createApiKey(s.db, `Wall ${i}`, 'display', { owner: 'shared', deviceKind: 'wall' })).key);
  return keys;
};

// --- 2.1 the PIN -------------------------------------------------------------------------------

test('verifyPin checks a PIN against a quiet-pin hash', async () => {
  const hash = await hashPin('135790');
  assert.equal(await verifyPin('135790', hash), true);
  assert.equal(await verifyPin('135791', hash), false);
});

test('SE-01 a grown-up sets, changes and removes the PIN from their own device: a hash, an event, never returned', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  assert.equal((await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, k.alexOwn)).status, 204);
  const stored = (await rawRows(s, 'settings')).find((r) => r.key === 'budgetPinHash')!.value as string;
  assert.match(stored, /^pbkdf2-sha256\$\d+\$[0-9a-f]+\$[0-9a-f]+$/);
  assert.ok(!stored.includes(TEST_PIN));
  assert.equal(((await events(s, 'budget.pin_set')).length), 1);
  assert.equal((await s.req('/api/budget/access', 'GET', undefined, k.alexOwn)).json.pinSet, true);
  assert.equal((await s.req('/api/budget/pin', 'PUT', { pin: '97531246' }, k.samOwn)).status, 204);
  assert.equal((await events(s, 'budget.pin_set')).length, 2);
  assert.equal((await unlock(s, k.wall, TEST_PIN)).status, 400, 'the old PIN no longer opens Budget');
  assert.equal((await unlock(s, k.wall, '97531246')).status, 200);
  assert.equal((await s.req('/api/budget/pin', 'DELETE', undefined, k.alexOwn)).status, 204);
  assert.equal((await events(s, 'budget.pin_removed')).length, 1);
  assert.equal((await s.req('/api/budget/access', 'GET', undefined, k.alexOwn)).json.pinSet, false);
  assert.equal((await rawRows(s, 'settings')).some((r) => r.key === 'budgetPinHash'), false);
  assert.equal((await s.req('/api/budget/pin', 'DELETE', undefined, k.alexOwn)).status, 204, 'removing twice is fine');
  assert.equal((await events(s, 'budget.pin_removed')).length, 1, 'and records nothing the second time');
});

test('SE-02 the PIN is set only from a direct caller: not from a wall with a session, an unowned sign-in or a kid', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const token = await openSession(s, k.wall);
  const asWall = (method: string, body?: unknown) => s.raw('/api/budget/pin', { method, headers: { 'X-Budget-Session': token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }, k.wall);
  assert.equal((await asWall('PUT', { pin: '111222' })).status, 403);
  assert.equal((await asWall('DELETE')).status, 403);
  assert.equal((await s.req('/api/budget/pin', 'PUT', { pin: '111222' }, k.noOwner)).status, 401, 'an unowned sign-in is locked without a session');
  const noOwnerToken = await openSession(s, k.noOwner);
  assert.equal((await s.raw('/api/budget/pin', { method: 'PUT', headers: { 'X-Budget-Session': noOwnerToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: '111222' }) }, k.noOwner)).status, 403, 'not even inside a session');
  for (const name of ['kidLeo', 'automation', 'connectedApp', 'everydayAlex'] as const) assert.equal((await s.req('/api/budget/pin', 'PUT', { pin: '111222' }, k[name])).status, 403, name);
  assert.equal((await verifyPin(TEST_PIN, ((await rawRows(s, 'settings')).find((r) => r.key === 'budgetPinHash')!.value) as string)), true, 'the PIN is unchanged');
});

test('SE-03 a PIN is 6 to 12 digits, with a plain message', async () => {
  const s = await setupBudget();
  for (const pin of ['12345', 'abcdef', '1234567890123', '12 456', '']) {
    const r = await s.req('/api/budget/pin', 'PUT', { pin });
    assert.equal(r.status, 400, pin);
    assert.ok(typeof r.json.error === 'string' && r.json.error.length > 0);
  }
  assert.equal((await s.req('/api/budget/pin', 'PUT', {})).status, 400);
  assert.equal((await s.req('/api/budget/pin', 'PUT', { pin: '123456' })).status, 204);
  assert.equal((await s.req('/api/budget/pin', 'PUT', { pin: '123456789012' })).status, 204);
  assert.match((await s.req('/api/budget/pin', 'PUT', { pin: '12345' })).json.error, /6 to 12 digits/);
});

test('SE-04 the PIN is never in an answer, the export or the logs', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const { lines } = await captureLogs(async () => {
    await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, k.alexOwn);
    await unlock(s, k.wall, '999888');
    await unlock(s, k.wall, TEST_PIN);
  });
  const hash = ((await rawRows(s, 'settings')).find((r) => r.key === 'budgetPinHash')!.value) as string;
  const everything = JSON.stringify([
    (await s.req('/api/budget/access', 'GET', undefined, k.wall)).json,
    (await s.req('/api/settings', 'GET', undefined, k.alexOwn)).json,
    (await s.req('/api/export', 'GET', undefined, k.alexOwn)).json,
    (await s.req('/api/security-events', 'GET', undefined, k.alexOwn)).json,
    await rawRows(s, 'security_events'),
    lines,
  ]);
  for (const secret of [TEST_PIN, '999888', hash, hash.split('$')[3]]) assert.ok(!everything.includes(secret), `${secret} must not appear`);
});

// --- 2.2 sessions ------------------------------------------------------------------------------

test('SE-05 the right PIN opens a session: a token, a budget.opened event naming the wall, only the hash stored', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  assert.equal((await s.req('/api/budget/rev', 'GET', undefined, k.wall)).status, 401, 'locked before');
  const token = await openSession(s, k.wall);
  const r = await withToken(s, '/api/budget/rev', k.wall, token);
  assert.equal(r.status, 200);
  const opened = await events(s, 'budget.opened');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].device, 'Kitchen wall');
  assert.deepEqual(opened[0].detail, { method: 'pin' });
  const rows = await rawRows(s, 'budget_sessions');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].method, 'pin');
  assert.equal(rows[0].member_id, null);
  assert.ok(!JSON.stringify(rows).includes(token), 'only the hash is stored (SE-14)');
  const answer = (await unlock(s, k.noOwner, TEST_PIN)).json;
  assert.deepEqual([answer.idleSeconds, answer.maxSeconds], [300, 1800]);
  assert.ok(answer.token.length >= 32);
});

test('a reload (no token) is locked, and a made-up token is locked', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await openSession(s, k.wall);
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, null)).status, 401);
  const r = await withToken(s, '/api/budget/rev', k.wall, 'made-up');
  assert.equal(r.status, 401);
  assert.equal(((await r.json()) as any).locked, true);
});

test('SE-09 a session is refused on any other key (bound to the device)', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const token = await openSession(s, k.wall);
  assert.equal((await withToken(s, '/api/budget/rev', k.wallAlexOwned, token)).status, 401);
  assert.equal((await withToken(s, '/api/budget/rev', k.noOwner, token)).status, 401);
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 200, 'still open on its own device');
  assert.equal((await withToken(s, '/api/budget/rev', k.kidLeo, token)).status, 403, 'and a kid is refused whatever it holds');
});

test('SE-10/11 idle for 4:59 is fine and refreshes; 5:01 is locked', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const token = await openSession(s, k.wall);
  mock.timers.tick(4 * 60_000 + 59_000);
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 200);
  assert.equal((await rawRows(s, 'budget_sessions'))[0].last_used_at, new Date().toISOString(), 'last_used_at is refreshed');
  mock.timers.tick(4 * 60_000 + 59_000);
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 200, 'the 5 minutes count from the last use');
  mock.timers.tick(5 * 60_000 + 1_000);
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 401);
});

test('SE-12 used every minute, it still ends 30 minutes after it opened', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const token = await openSession(s, k.wall);
  for (let i = 0; i < 29; i++) {
    mock.timers.tick(60_000);
    assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 200, `minute ${i + 1}`);
  }
  mock.timers.tick(61_000);
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 401);
});

test('last_used_at is refreshed at most every 30 seconds', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const token = await openSession(s, k.wall);
  const opened = (await rawRows(s, 'budget_sessions'))[0].last_used_at;
  mock.timers.tick(29_000);
  await withToken(s, '/api/budget/rev', k.wall, token);
  assert.equal((await rawRows(s, 'budget_sessions'))[0].last_used_at, opened, 'not yet');
  mock.timers.tick(2_000);
  await withToken(s, '/api/budget/rev', k.wall, token);
  assert.equal((await rawRows(s, 'budget_sessions'))[0].last_used_at, new Date().toISOString(), 'after 30 seconds');
});

test('SE-13 DELETE /session ends it at once; ending is safe without one or on another key', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const token = await openSession(s, k.wall);
  assert.equal((await withToken(s, '/api/budget/session', k.wallAlexOwned, token, 'DELETE')).status, 204, "another key can't end it, but isn't an error");
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 200);
  assert.equal((await withToken(s, '/api/budget/session', k.wall, token, 'DELETE')).status, 204);
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 401);
  assert.equal((await rawRows(s, 'budget_sessions'))[0].ended_at !== null, true);
  assert.equal((await withToken(s, '/api/budget/session', k.wall, null, 'DELETE')).status, 204);
  assert.equal((await withToken(s, '/api/budget/session', k.alexOwn, null, 'DELETE')).status, 204, 'a direct caller has nothing to end');
  assert.equal((await withToken(s, '/api/budget/session', k.kidLeo, null, 'DELETE')).status, 403);
});

test('SE-14 rows older than a day are purged when the next session opens', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const old = new Date(Date.now() - 25 * 3600_000).toISOString();
  await s.db.prepare("INSERT INTO budget_sessions (id, token_hash, key_id, member_id, method, created_at, last_used_at) VALUES ('old','h','k',NULL,'pin',?,?)").bind(old, old).run();
  await openSession(s, k.wall);
  assert.deepEqual((await rawRows(s, 'budget_sessions')).map((r) => r.id).includes('old'), false);
  assert.equal((await rawRows(s, 'budget_sessions')).length, 1);
});

// --- 2.3 unlocking with the PIN ----------------------------------------------------------------

test('SE-19 without a PIN set, the PIN unlock says so and counts nothing', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const r = await unlock(s, k.wall, '123456');
  assert.equal(r.status, 400);
  assert.match(r.json.error, /PIN/);
  assert.equal((await rawRows(s, 'rate_limits')).length, 0);
});

test('a wrong PIN is refused plainly, a direct caller has nothing to unlock', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, k.alexOwn);
  const bad = await unlock(s, k.wall, '000000');
  assert.equal(bad.status, 400);
  assert.notEqual(bad.json.locked, true, 'a wrong PIN is not "locked": the screen stays on the PIN pad');
  assert.equal((await unlock(s, k.alexOwn, TEST_PIN)).status, 400, 'direct: no session needed');
  assert.equal((await unlock(s, ADMIN, TEST_PIN)).status, 400);
  assert.equal((await events(s, 'budget.opened')).length, 0);
});

test('SE-06 the 6th try within 15 minutes is a 429 with the wait, even with the right PIN; one pin_failed event per run, without the PIN', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, k.alexOwn);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (let i = 0; i < 5; i++) assert.equal((await unlock(s, k.wall, `11111${i}`)).status, 400);
  mock.timers.tick(60_000);
  const sixth = await s.raw('/api/budget/session/pin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: TEST_PIN }) }, k.wall);
  assert.equal(sixth.status, 429);
  const body = (await sixth.json()) as any;
  assert.equal(body.waitMinutes, 14);
  assert.equal(body.retryAfterSeconds, 14 * 60);
  assert.equal(sixth.headers.get('Retry-After'), String(14 * 60));
  const failed = await events(s, 'budget.pin_failed');
  assert.equal(failed.length, 1, 'one event for the run');
  assert.equal(failed[0].device, 'Kitchen wall');
  assert.ok(!JSON.stringify(await rawRows(s, 'security_events')).includes('11111'));
  mock.timers.tick(15 * 60_000);
  assert.equal((await unlock(s, k.wall, TEST_PIN)).status, 200, 'the window has passed');
  assert.equal((await unlock(s, k.wall, '222222')).status, 400);
  assert.equal((await events(s, 'budget.pin_failed')).length, 2, 'a new run after a success is a new event');
});

test('SE-07 20 wrong tries spread over 4 shared devices, then the 21st anywhere is refused family-wide', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, k.alexOwn);
  const walls = await wallFamily(s, 5);
  for (const wall of walls.slice(0, 4)) for (let i = 0; i < 5; i++) assert.equal((await unlock(s, wall, '333333')).status, 400);
  assert.equal((await unlock(s, walls[4], TEST_PIN)).status, 429, 'a fresh device with the right PIN');
  assert.equal((await unlock(s, k.noOwner, TEST_PIN)).status, 429);
});

test('a right try gives the family count back and starts the device over', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, k.alexOwn);
  for (let i = 0; i < 4; i++) await unlock(s, k.wall, '444444');
  assert.equal((await unlock(s, k.wall, TEST_PIN)).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await unlock(s, k.wall, '444444')).status, 400, `try ${i + 1} after a success`);
  const left = (await rawRows(s, 'rate_limits')).find((r) => r.key === 'budget-pin');
  assert.equal(left?.count, 9, 'the 4 + 5 wrong tries count against the family; the right one was given back');
});

test("setting a new PIN ends everyone's wait", async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, k.alexOwn);
  for (let i = 0; i < 5; i++) await unlock(s, k.wall, '555555');
  assert.equal((await unlock(s, k.wall, TEST_PIN)).status, 429);
  await s.req('/api/budget/pin', 'PUT', { pin: '97531246' }, k.alexOwn);
  assert.equal((await unlock(s, k.wall, '97531246')).status, 200);
});

test('SE-08 a denied caller (a kid, an everyday device, an automation key) is refused even with the right PIN', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, k.alexOwn);
  for (const name of ['kidLeo', 'everydayAlex', 'automation', 'widgets', 'connectedApp', 'mcp'] as const) {
    const post = (path: string, body: unknown) => s.raw(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...callerHeaders(name) }, body: JSON.stringify(body) }, k[name]);
    assert.equal((await post('/api/budget/session/pin', { pin: TEST_PIN })).status, 403, name);
    assert.equal((await post('/api/budget/session/passkey/options', {})).status, 403, name);
  }
  assert.equal((await rawRows(s, 'budget_sessions')).length, 0);
  assert.equal((await events(s, 'budget.opened')).length, 0);
  assert.equal((await rawRows(s, 'rate_limits')).length, 0, 'and it never counts against the shared limits');
});

test('the Budget switch off answers 404 on the sign-in routes', async () => {
  const s = await setupBudget({ off: true });
  const k = await callers(s);
  assert.equal((await unlock(s, k.wall, TEST_PIN)).status, 404);
  assert.equal((await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN })).status, 404);
});

// --- 2.4 unlocking with a passkey --------------------------------------------------------------

test('SE-16 the options offer only grown-ups passkeys (and passkeys with no owner)', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await addPasskey(s, 'cred-alex', s.alex.id);
  await addPasskey(s, 'cred-nobody', null);
  await addPasskey(s, 'cred-leo', s.leo.id);
  await addPasskey(s, 'cred-gone', 'removed-member');
  const r = await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.allowCredentials.map((c: any) => c.id).sort(), ['cred-alex', 'cred-nobody']);
  assert.ok(r.json.challenge);
  assert.equal((await rawRows(s, 'webauthn_challenges'))[0].kind, 'budget_challenge');
});

test('without an eligible passkey the options say so', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await addPasskey(s, 'cred-leo', s.leo.id);
  assert.equal((await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall)).status, 400);
  assert.equal((await s.req('/api/budget/session/passkey/options', 'POST', {}, k.alexOwn)).status, 400, 'a direct caller has nothing to unlock');
});

test('SE-15 Alex unlocks with a passkey: a session for Alex, the counter updated, no api_keys row, an event naming Alex', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const keysBefore = (await rawRows(s, 'api_keys')).length;
  const token = await openSession(s, k.wall, 'passkey');
  assert.equal((await withToken(s, '/api/budget/rev', k.wall, token)).status, 200);
  assert.equal((await rawRows(s, 'api_keys')).length, keysBefore, 'no sign-in is created');
  const passkey = (await rawRows(s, 'passkeys'))[0];
  assert.equal(passkey.counter, 7);
  assert.ok(passkey.last_used_at);
  const session = (await rawRows(s, 'budget_sessions'))[0];
  assert.deepEqual([session.method, session.member_id, session.key_id === undefined], ['passkey', s.alex.id, false]);
  const opened = (await events(s, 'budget.opened'))[0];
  assert.deepEqual([opened.actor_member_id, opened.device, opened.detail], [s.alex.id, 'Kitchen wall', { method: 'passkey' }]);
  assert.equal((await events(s, 'signin.passkey')).length, 0, 'it is not a Kinwall sign-in');
});

test('SE-16 a kid\'s passkey is refused at verify, and nothing is opened', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await addPasskey(s, ALEX_CREDENTIAL, s.alex.id);
  await addPasskey(s, 'cred-leo', s.leo.id);
  __setVerifiers({ authentication: (async () => ({ verified: true, authenticationInfo: { newCounter: 9 } })) as never });
  const options = await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall);
  const r = await s.req('/api/budget/session/passkey/verify', 'POST', passkeyAssertion(options.json.challenge, 'cred-leo'), k.wall);
  assert.equal(r.status, 403);
  assert.equal((await rawRows(s, 'budget_sessions')).length, 0);
  assert.equal((await rawRows(s, 'passkeys')).find((p) => p.credential_id === 'cred-leo')!.counter, 0);
});

test('SE-17 a passkey challenge works once; an unknown, expired or other-device challenge is refused', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await addPasskey(s, ALEX_CREDENTIAL, s.alex.id);
  __setVerifiers({ authentication: (async () => ({ verified: true, authenticationInfo: { newCounter: 3 } })) as never });
  const verify = (challenge: string, key: string, credential = ALEX_CREDENTIAL) => s.req('/api/budget/session/passkey/verify', 'POST', passkeyAssertion(challenge, credential), key);
  const first = (await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall)).json.challenge;
  assert.equal((await verify(first, k.wall)).status, 200);
  assert.equal((await verify(first, k.wall)).status, 400, 'replayed');
  assert.equal((await verify('never-issued', k.wall)).status, 400);
  const other = (await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall)).json.challenge;
  assert.equal((await verify(other, k.noOwner)).status, 400, "a challenge issued to another device isn't accepted");
  const stale = (await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall)).json.challenge;
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  mock.timers.tick(6 * 60_000);
  assert.equal((await verify(stale, k.wall)).status, 400, 'expired');
  assert.equal((await s.req('/api/budget/session/passkey/verify', 'POST', { response: { id: 'x', response: {} } }, k.wall)).status, 400, 'malformed');
});

test('an unknown passkey or a failed check is refused plainly, and counts for nothing', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await addPasskey(s, ALEX_CREDENTIAL, s.alex.id);
  __setVerifiers({ authentication: (async () => ({ verified: true, authenticationInfo: { newCounter: 3 } })) as never });
  const c1 = (await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall)).json.challenge;
  assert.equal((await s.req('/api/budget/session/passkey/verify', 'POST', passkeyAssertion(c1, 'cred-unknown'), k.wall)).status, 400);
  __setVerifiers({ authentication: (async () => ({ verified: false })) as never });
  const c2 = (await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall)).json.challenge;
  const { lines } = await captureLogs(async () => { assert.equal((await s.req('/api/budget/session/passkey/verify', 'POST', passkeyAssertion(c2), k.wall)).status, 400); });
  assert.equal((await rawRows(s, 'budget_sessions')).length, 0);
  assert.ok(!lines.join('\n').includes(c2), 'the ceremony is not logged');
  __setVerifiers({ authentication: (async () => { throw new Error('bad signature'); }) as never });
  const c3 = (await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall)).json.challenge;
  assert.equal((await s.req('/api/budget/session/passkey/verify', 'POST', passkeyAssertion(c3), k.wall)).status, 400);
});

test('a passkey with no owner opens a session without naming a grown-up', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  await addPasskey(s, 'cred-nobody', null);
  __setVerifiers({ authentication: (async () => ({ verified: true, authenticationInfo: { newCounter: 1 } })) as never });
  const options = (await s.req('/api/budget/session/passkey/options', 'POST', {}, k.wall)).json;
  const r = await s.req('/api/budget/session/passkey/verify', 'POST', passkeyAssertion(options.challenge, 'cred-nobody'), k.wall);
  assert.equal(r.status, 200);
  assert.equal((await rawRows(s, 'budget_sessions'))[0].member_id, null);
});

test('a direct caller cannot verify a passkey for a session either', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  assert.equal((await s.req('/api/budget/session/passkey/verify', 'POST', passkeyAssertion('x'), k.alexOwn)).status, 400);
});

// --- 2.5 a Budget session opens nothing else ---------------------------------------------------

test('SE-18 a wall screen with an open Budget session is still refused a parent-only setting', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const token = await openSession(s, k.wall);
  for (const [method, path, body] of [['PUT', '/api/settings', { timezone: 'UTC' }], ['GET', '/api/keys'], ['POST', '/api/keys', { name: 'x', scope: 'admin' }], ['PUT', '/api/quiet-pin', { pin: '1234' }], ['GET', '/api/security-events']] as const) {
    const withSession = await s.raw(path, { method, headers: { 'X-Budget-Session': token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }, k.wall);
    const without = await s.raw(path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }, k.wall);
    assert.equal(withSession.status, without.status, `${method} ${path} answers as before`);
    assert.ok([401, 403].includes(withSession.status), `${method} ${path} is refused`);
  }
});

test("the wall's own sign-in can't reach budget data, and a kid's tablet is refused whatever happens elsewhere", async () => {
  const s = await setupBudget();
  const k = await callers(s);
  assert.equal((await s.req('/api/budget/rev', 'GET', undefined, k.wall)).status, 401);
  assert.equal((await s.req('/api/budget/settings', 'GET', undefined, k.wall)).status, 401);
  const wallToken = await openSession(s, k.wall);
  // Leo's tablet is refused with the wall's token, with the right PIN, and after the wall unlocks.
  assert.equal((await withToken(s, '/api/budget/rev', k.kidLeo, wallToken)).status, 403);
  assert.equal((await unlock(s, k.kidLeo, TEST_PIN)).status, 403);
  assert.equal((await withToken(s, '/api/budget/rev', k.kidLeo, null)).status, 403);
  // A session opens Budget on its own device only: the wall's token does nothing on another screen.
  assert.equal((await withToken(s, '/api/budget/rev', k.sharedOwner, wallToken)).status, 401);
});

test('a session is not a sign-in: the wall token alone, or in place of a key, opens nothing', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  const token = await openSession(s, k.wall);
  assert.equal((await s.raw('/api/budget/rev', { headers: { 'X-Budget-Session': token } }, 'kw_nope')).status, 401);
  assert.equal((await s.raw('/api/budget/rev', { headers: { Authorization: `Bearer ${token}` } }, token)).status, 401);
  assert.equal((await s.raw('/api/keys', { headers: { 'X-Budget-Session': token } }, k.wall)).status, 403);
});
