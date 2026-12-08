// Task 9.6 (test plan WH-01 to WH-07): Plaid's webhook. JWTs are signed with a test P-256 key; Plaid's key endpoint is faked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { captureLogs, plaidFake } from './budget-helpers.ts';
import { NOW, addConnection, connRow, importSetup, syncPage } from './budget-import-helpers.ts';
import { runBudgetSync } from '../src/budget/sync.ts';
import { verifyWebhook } from '../src/budget/webhook-verify.ts';

const b64 = (b: ArrayBuffer | Uint8Array | string) => Buffer.from(typeof b === 'string' ? b : new Uint8Array(b as ArrayBuffer)).toString('base64url');
const sha256 = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
const pair = async () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwkOf = async (k: CryptoKeyPair, kid: string, extra: Record<string, unknown> = {}) => ({ ...(await crypto.subtle.exportKey('jwk', k.publicKey)), kid, alg: 'ES256', use: 'sig', created_at: 1, expired_at: null, ...extra });

type SignOpts = { kid?: string; iat?: number; alg?: string; hash?: string; key?: CryptoKeyPair; signature?: string };
/** A Plaid-Verification token for `body`, signed the way Plaid does (ES256, request_body_sha256, iat). */
async function token(body: string, key: CryptoKeyPair, o: SignOpts = {}): Promise<string> {
  const head = b64(JSON.stringify({ alg: o.alg ?? 'ES256', kid: o.kid ?? 'kid-1', typ: 'JWT' }));
  const claims = b64(JSON.stringify({ iat: o.iat ?? Math.floor(NOW.getTime() / 1000), request_body_sha256: o.hash ?? (await sha256(body)) }));
  const sig = o.signature ?? b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, (o.key ?? key).privateKey, new TextEncoder().encode(`${head}.${claims}`)));
  return `${head}.${claims}.${sig}`;
}

async function setup() {
  const r = await importSetup();
  const key = await pair();
  const app = createApp();
  const f = plaidFake();
  const send = async (body: string, jwt: string | null) => {
    const res = await app.request('/api/budget/plaid/webhook', { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...(jwt ? { 'Plaid-Verification': jwt } : {}) } }, r.s.env, r.s.ctx);
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  };
  const hook = (code: string, extra: Record<string, unknown> = {}, type = 'TRANSACTIONS', item = 'item-conn-1') => JSON.stringify({ webhook_type: type, webhook_code: code, item_id: item, environment: 'sandbox', ...extra });
  // verifyWebhook reads the clock: NOW is in the past, so the fake clock is passed through `now` only in the pure tests; here iat is real time.
  const real = Math.floor(Date.now() / 1000);
  return { ...r, key, f, send, hook, real };
}
const signedNow = (t: { real: number }) => ({ iat: t.real });

test('WH-01: a valid SYNC_UPDATES_AVAILABLE makes that connection due; the next run picks it up', async () => {
  const t = await setup();
  await addConnection(t.s, { nextSyncAt: '2027-06-01T00:00:00.000Z', firstImportDone: true });
  try {
    t.f.reply('/webhook_verification_key/get', { key: await jwkOf(t.key, 'kid-1') });
    const body = t.hook('SYNC_UPDATES_AVAILABLE');
    const r = await t.send(body, await token(body, t.key, signedNow(t)));
    assert.deepEqual([r.status, r.json], [200, { received: true }]);
    const due = (await connRow(t.s)).next_sync_at as string;
    assert.ok(due <= new Date().toISOString(), 'due now');
    t.f.reply('/transactions/sync', syncPage({ next: 'c1' }));
    assert.equal((await runBudgetSync(t.s.env, new Date()))?.outcome, 'applied');
  } finally { t.f.restore(); }
});

test('WH-02: a wrong signature, wrong body hash, old iat, HS256, none, a malformed token and an unknown kid are all ignored (200, nothing changes, nothing from the body logged)', async () => {
  const t = await setup();
  await addConnection(t.s, { nextSyncAt: '2027-06-01T00:00:00.000Z', firstImportDone: true });
  const logs = captureLogs();
  try {
    const other = await pair();
    const body = t.hook('SYNC_UPDATES_AVAILABLE', { note: 'SENTINEL-BODY' });
    const good = (o: SignOpts = {}) => token(body, t.key, { ...signedNow(t), ...o });
    const cases: [string, string][] = [
      ['signed by another key', await good({ key: other })],
      ['the hash of another body', await good({ hash: await sha256('{}') })],
      ['6 minutes old', await good({ iat: t.real - 6 * 60 })],
      ['from the future', await good({ iat: t.real + 600 })],
      ['HS256', await good({ alg: 'HS256' })],
      ['none', (await good({ alg: 'none' })).split('.').slice(0, 2).join('.') + '.'],
      ['not a token', 'abc'],
      ['a short signature', await good({ signature: b64('short') })],
    ];
    t.f.reply('/webhook_verification_key/get', { key: await jwkOf(t.key, 'kid-1') });
    for (const [label, jwt] of cases) {
      const r = await t.send(body, jwt);
      assert.equal(r.status, 200, label);
      assert.equal((await connRow(t.s)).next_sync_at, '2027-06-01T00:00:00.000Z', `${label}: nothing changed`);
    }
    assert.equal((await t.send(body, null)).status, 200, 'no token at all');
    // An unknown kid: Plaid doesn't know it.
    t.f.error('/webhook_verification_key/get', 'INVALID_FIELD', 'INVALID_REQUEST');
    assert.equal((await t.send(body, await good({ kid: 'kid-unknown' }))).status, 200);
    assert.equal((await connRow(t.s)).next_sync_at, '2027-06-01T00:00:00.000Z');
    assert.ok(!logs.text().includes('SENTINEL-BODY'), 'the body is never logged');
  } finally { t.f.restore(); logs.restore(); }
});

test('WH-02: the cheap checks come first, so junk never costs a call to Plaid for a key', async () => {
  const t = await setup();
  try {
    const body = t.hook('SYNC_UPDATES_AVAILABLE');
    for (const jwt of [await token(body, t.key, { alg: 'HS256', iat: t.real }), await token(body, t.key, { iat: t.real - 3600 }), await token(body, t.key, { iat: t.real, hash: 'f'.repeat(64) })]) await t.send(body, jwt);
    assert.equal(t.f.callsTo('/webhook_verification_key/get').length, 0);
  } finally { t.f.restore(); }
});

test('verifyWebhook gives the reason, for the log and the tests', async () => {
  const t = await setup();
  try {
    const body = t.hook('X');
    const now = new Date();
    assert.deepEqual(await verifyWebhook(t.s.env, await token(body, t.key, { alg: 'HS256', iat: t.real }), body, now), { ok: false, reason: 'algorithm' });
    assert.deepEqual(await verifyWebhook(t.s.env, await token(body, t.key, { iat: t.real - 400 }), body, now), { ok: false, reason: 'age' });
    assert.deepEqual(await verifyWebhook(t.s.env, await token(body, t.key, { iat: t.real, hash: 'a'.repeat(64) }), body, now), { ok: false, reason: 'hash' });
    assert.deepEqual(await verifyWebhook(t.s.env, 'nope', body, now), { ok: false, reason: 'format' });
    t.f.reply('/webhook_verification_key/get', { key: await jwkOf(t.key, 'kid-1', { expired_at: 123 }) });
    assert.deepEqual(await verifyWebhook(t.s.env, await token(body, t.key, { iat: t.real }), body, now), { ok: false, reason: 'key' }, 'a rotated key');
  } finally { t.f.restore(); }
});

test('WH-03: a valid webhook carrying transaction data never uses it; only "due" is set', async () => {
  const t = await setup();
  await addConnection(t.s, { nextSyncAt: '2027-06-01T00:00:00.000Z', firstImportDone: true });
  try {
    t.f.reply('/webhook_verification_key/get', { key: await jwkOf(t.key, 'kid-1') });
    const body = t.hook('SYNC_UPDATES_AVAILABLE', { added: [{ transaction_id: 'evil', account_id: 'pa-checking', amount: 1, date: '2026-12-10' }], new_transactions: 5, initial_update_complete: true });
    assert.equal((await t.send(body, await token(body, t.key, signedNow(t)))).status, 200);
    assert.equal((await t.s.db.prepare('SELECT COUNT(*) AS n FROM budget_transactions').first<{ n: number }>())?.n, 0);
    assert.ok((await connRow(t.s)).next_sync_at <= new Date().toISOString());
  } finally { t.f.restore(); }
});

test('WH-04: the key is fetched once per kid, then cached', async () => {
  const t = await setup();
  await addConnection(t.s, { nextSyncAt: '2027-06-01T00:00:00.000Z', firstImportDone: true });
  try {
    t.f.reply('/webhook_verification_key/get', { key: await jwkOf(t.key, 'kid-1') });
    const body = t.hook('SYNC_UPDATES_AVAILABLE');
    for (let i = 0; i < 3; i++) assert.equal((await t.send(body, await token(body, t.key, signedNow(t)))).status, 200);
    assert.equal(t.f.callsTo('/webhook_verification_key/get').length, 1);
    assert.equal((await t.s.db.prepare('SELECT COUNT(*) AS n FROM budget_plaid_keys').first<{ n: number }>())?.n, 1);
    assert.equal(t.f.callsTo('/webhook_verification_key/get')[0].body.key_id, 'kid-1');
  } finally { t.f.restore(); }
});

test('WH-05: 100 webhooks in a minute are rate-limited', async () => {
  const t = await setup();
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 100; i++) statuses.push((await t.send('{}', null)).status);
    assert.equal(statuses.filter((x) => x === 200).length, 60);
    assert.ok(statuses.slice(60).every((x) => x === 429));
  } finally { t.f.restore(); }
});

test('WH-06: the webhook is reachable with no sign-in at all, and nothing else under /api/budget is', async () => {
  const t = await setup();
  const app = createApp();
  try {
    assert.equal((await app.request('/api/budget/plaid/webhook', { method: 'POST', body: '{}' }, t.s.env, t.s.ctx)).status, 200);
    for (const [method, path] of [['GET', '/api/budget/rev'], ['GET', '/api/budget/connections'], ['POST', '/api/budget/connect'], ['POST', '/api/budget/connections/x/refresh'], ['DELETE', '/api/budget/connections/x'], ['POST', '/api/budget/transactions/x/unlink'], ['GET', '/api/budget/plaid/webhook']]) {
      assert.ok([401, 403, 404, 405].includes((await app.request(path, { method }, t.s.env, t.s.ctx)).status), `${method} ${path} needs a sign-in`);
    }
    const unsigned = await app.request('/api/budget/rev', {}, t.s.env, t.s.ctx);
    assert.equal(unsigned.status, 401);
  } finally { t.f.restore(); }
});

test('WH-06: while Budget is off the webhook is not found, like every other Budget route', async () => {
  const r = await importSetup({ off: true });
  const res = await createApp().request('/api/budget/plaid/webhook', { method: 'POST', body: '{}' }, r.s.env, r.s.ctx);
  assert.equal(res.status, 404);
});

test('WH-07: status webhooks follow the diagram; PENDING_DISCONNECT only shows Reconnect; other banks and unknown items are untouched', async () => {
  const t = await setup();
  await addConnection(t.s, { id: 'conn-1', firstImportDone: true });
  await addConnection(t.s, { id: 'conn-2', firstImportDone: true });
  try {
    t.f.reply('/webhook_verification_key/get', { key: await jwkOf(t.key, 'kid-1') });
    const fire = async (code: string, extra: Record<string, unknown> = {}, item = 'item-conn-1') => {
      const body = t.hook(code, extra, 'ITEM', item);
      assert.equal((await t.send(body, await token(body, t.key, signedNow(t)))).status, 200);
    };
    await fire('PENDING_DISCONNECT');
    let row = await connRow(t.s);
    assert.deepEqual([row.status, row.expires_soon], ['importing', 1], 'the status is unchanged');
    await fire('ERROR', { error: { error_code: 'ITEM_LOGIN_REQUIRED', error_type: 'ITEM_ERROR' } });
    row = await connRow(t.s);
    assert.deepEqual([row.status, row.status_code, row.next_sync_at], ['needs_login', 'ITEM_LOGIN_REQUIRED', null]);
    await fire('LOGIN_REPAIRED');
    row = await connRow(t.s);
    assert.deepEqual([row.status, row.status_code, row.failures, row.expires_soon], ['ok', null, 0, 0]); // repaired: Reconnect is no longer needed
    assert.ok(row.next_sync_at <= new Date().toISOString());
    await fire('USER_PERMISSION_REVOKED');
    assert.equal((await connRow(t.s)).status, 'revoked');
    await fire('ERROR', { error: { error_code: 'SOMETHING_ELSE' } });
    assert.equal((await connRow(t.s)).status, 'revoked', 'an error code we don\'t know changes nothing');
    assert.equal((await connRow(t.s, 'conn-2')).status, 'importing', 'only the named item');
    await fire('LOGIN_REPAIRED', {}, 'item-unknown');
    await fire('WEBHOOK_UPDATE_ACKNOWLEDGED');
  } finally { t.f.restore(); }
});

test('a webhook never wakes a connection that waits for account matching or for a person, and never a disconnected one', async () => {
  const t = await setup();
  await addConnection(t.s, { id: 'conn-1', nextSyncAt: null });
  await addConnection(t.s, { id: 'conn-2', status: 'disconnected', nextSyncAt: null });
  try {
    t.f.reply('/webhook_verification_key/get', { key: await jwkOf(t.key, 'kid-1') });
    for (const item of ['item-conn-1', 'item-conn-2']) {
      const body = t.hook('SYNC_UPDATES_AVAILABLE', {}, 'TRANSACTIONS', item);
      await t.send(body, await token(body, t.key, signedNow(t)));
    }
    assert.equal((await connRow(t.s, 'conn-1')).next_sync_at, null);
    assert.equal((await connRow(t.s, 'conn-2')).next_sync_at, null);
    const body = t.hook('LOGIN_REPAIRED', {}, 'ITEM', 'item-conn-2');
    await t.send(body, await token(body, t.key, signedNow(t)));
    assert.equal((await connRow(t.s, 'conn-2')).status, 'disconnected');
  } finally { t.f.restore(); }
});
