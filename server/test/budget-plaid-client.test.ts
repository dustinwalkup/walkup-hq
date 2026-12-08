// Task 7.1: the Plaid client (budget/plaid.ts), test plan 5.9 PC-01 to PC-05. Plaid is faked at `fetch`
// with hand-written, recorded-shape replies, never by replacing the client's own module.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  PlaidError, budgetPageSize, createLinkToken, exchangePublicToken, getAccounts, getLinkToken, getWebhookKey, plaidConfigured, plaidEnv, plaidHost,
  removeItem, syncTransactions, webhooksOn,
} from '../src/budget/plaid.ts';
import { captureLogs, plaidFake } from './budget-helpers.ts';
import type { Env } from '../src/env.ts';

const env = (over: Record<string, unknown> = {}) => ({ PLAID_CLIENT_ID: 'plaid-client-fake', PLAID_SECRET: 'plaid-secret-fake', PLAID_ENV: 'sandbox', ...over }) as unknown as Env;
const TOKEN = 'access-sandbox-fake-0001';

test('PC-01: only the host of PLAID_ENV is ever called', async () => {
  const f = plaidFake();
  try {
    f.reply('/link/token/get', { link_sessions: [] });
    f.reply('/link/token/get', { link_sessions: [] });
    await getLinkToken(env(), 'link-sandbox-1');
    await getLinkToken(env({ PLAID_ENV: 'production' }), 'link-production-1');
    assert.deepEqual(f.calls.map((c) => c.host), ['sandbox.plaid.com', 'production.plaid.com']);
    assert.equal(plaidHost('sandbox'), 'https://sandbox.plaid.com');
    assert.equal(plaidHost('production'), 'https://production.plaid.com');
  } finally { f.restore(); }
});

test('PLAID_ENV: sandbox by default; anything else is not configured (fails closed)', () => {
  assert.equal(plaidEnv(env({ PLAID_ENV: undefined })), 'sandbox');
  assert.equal(plaidEnv(env({ PLAID_ENV: ' Production ' })), 'production');
  assert.equal(plaidEnv(env({ PLAID_ENV: 'development' })), null);
  assert.equal(plaidConfigured(env()), true);
  assert.equal(plaidConfigured(env({ PLAID_ENV: 'staging' })), false);
  assert.equal(plaidConfigured(env({ PLAID_CLIENT_ID: undefined })), false);
  assert.equal(plaidConfigured(env({ PLAID_SECRET: '' })), false);
});

test('PC-01: the credentials go in headers, never in the body, and a missing one calls nothing', async () => {
  const f = plaidFake();
  try {
    f.reply('/link/token/get', { link_sessions: [] });
    await getLinkToken(env(), 'link-sandbox-1');
    assert.deepEqual(f.calls[0].body, { link_token: 'link-sandbox-1' });
    await assert.rejects(() => getLinkToken(env({ PLAID_SECRET: undefined }), 'x'), (e: unknown) => e instanceof PlaidError && e.code === 'NOT_CONFIGURED');
    assert.equal(f.calls.length, 1);
  } finally { f.restore(); }
});

test('PC-02: a connection made in sandbox is refused in production, before any call', async () => {
  const f = plaidFake();
  try {
    const prod = env({ PLAID_ENV: 'production' });
    await assert.rejects(() => syncTransactions(prod, { accessToken: TOKEN, connectionEnv: 'sandbox', cursor: null, count: 50 }), (e: unknown) => e instanceof PlaidError && e.code === 'ENVIRONMENT_MISMATCH');
    await assert.rejects(() => getAccounts(prod, { accessToken: TOKEN, connectionEnv: 'sandbox' }), (e: unknown) => e instanceof PlaidError && e.code === 'ENVIRONMENT_MISMATCH');
    await assert.rejects(() => removeItem(prod, { accessToken: TOKEN, connectionEnv: 'sandbox' }), (e: unknown) => e instanceof PlaidError && e.code === 'ENVIRONMENT_MISMATCH');
    assert.equal(f.calls.length, 0);
  } finally { f.restore(); }
});

test('PC-03: an error answer becomes a PlaidError with the code, type and status only', async () => {
  const f = plaidFake();
  const logs = captureLogs();
  try {
    // A hostile body: the message and display text hold a sentinel and the token.
    globalThis.fetch = (async () => new Response(JSON.stringify({ error_type: 'ITEM_ERROR', error_code: 'ITEM_LOGIN_REQUIRED', error_message: `SENTINEL-BODY ${TOKEN}`, display_message: 'SENTINEL-DISPLAY', request_id: 'r1' }), { status: 400 })) as typeof fetch;
    const err = await syncTransactions(env(), { accessToken: TOKEN, connectionEnv: 'sandbox', cursor: null, count: 50 }).catch((e) => e);
    assert.ok(err instanceof PlaidError);
    assert.deepEqual([err.code, err.type, err.status], ['ITEM_LOGIN_REQUIRED', 'ITEM_ERROR', 400]);
    for (const text of [err.message, String(err), JSON.stringify(err), err.stack ?? '', logs.text()]) {
      assert.equal(/SENTINEL|access-sandbox|plaid-secret-fake|plaid-client-fake/.test(text), false, text);
    }
  } finally { logs.restore(); f.restore(); }
});

test('PC-03: an answer that is not Plaid\'s error shape, or not JSON, is an unknown error with no text kept', async () => {
  const f = plaidFake();
  try {
    globalThis.fetch = (async () => new Response('<html>SENTINEL-HTML plaid-secret-fake</html>', { status: 502 })) as typeof fetch;
    const a = await removeItem(env(), { accessToken: TOKEN, connectionEnv: 'sandbox' }).catch((e) => e);
    assert.ok(a instanceof PlaidError);
    assert.deepEqual([a.code, a.type, a.status], ['UNKNOWN', 'UNKNOWN', 502]);
    assert.equal(/SENTINEL|secret/.test(a.message + JSON.stringify(a)), false);
    globalThis.fetch = (async () => new Response('not json', { status: 200 })) as typeof fetch;
    const b = await removeItem(env(), { accessToken: TOKEN, connectionEnv: 'sandbox' }).catch((e) => e);
    assert.ok(b instanceof PlaidError);
    assert.equal(b.code, 'BAD_RESPONSE');
    // An error code that isn't a plain Plaid code (it could carry text) is not kept either.
    globalThis.fetch = (async () => new Response(JSON.stringify({ error_type: 'x y', error_code: 'has SENTINEL text' }), { status: 400 })) as typeof fetch;
    const c = await removeItem(env(), { accessToken: TOKEN, connectionEnv: 'sandbox' }).catch((e) => e);
    assert.deepEqual([c.code, c.type], ['UNKNOWN', 'UNKNOWN']);
  } finally { f.restore(); }
});

test('PC-04: a call that takes longer than 15 s times out as a temporary failure', async () => {
  const f = plaidFake();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let signal: AbortSignal | undefined;
    globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      signal = init?.signal ?? undefined;
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })) as unknown as typeof fetch;
    const pending = getLinkToken(env(), 'link-sandbox-1').catch((e) => e);
    mock.timers.tick(14_999);
    assert.equal(signal?.aborted, false);
    mock.timers.tick(1);
    const err = await pending;
    assert.ok(err instanceof PlaidError);
    assert.deepEqual([err.code, err.status], ['TIMEOUT', 0]);
  } finally { mock.timers.reset(); f.restore(); }
});

test('PC-04: a network failure is a PlaidError too, and keeps no message', async () => {
  const f = plaidFake();
  try {
    globalThis.fetch = (async () => { throw new Error('connect ECONNRESET SENTINEL-NET'); }) as typeof fetch;
    const err = await getLinkToken(env(), 'x').catch((e) => e);
    assert.ok(err instanceof PlaidError);
    assert.equal(err.code, 'NETWORK_ERROR');
    assert.equal(/SENTINEL/.test(err.message + JSON.stringify(err)), false);
  } finally { f.restore(); }
});

test('the calls: the paths, the bodies, and the reply shapes Budget reads', async () => {
  const f = plaidFake();
  try {
    f.reply('/link/token/create', { link_token: 'link-sandbox-1', hosted_link_url: 'https://hosted.plaid.com/link/abc', expiration: '2026-12-08T00:00:00Z' });
    f.reply('/link/token/get', { link_sessions: [{ finished_at: '2026-12-07T00:00:00Z', results: { item_add_results: [{ public_token: 'public-sandbox-1', institution: { name: 'Fake Bank', institution_id: 'ins_1' } }] } }] });
    f.reply('/item/public_token/exchange', { access_token: TOKEN, item_id: 'item-sandbox-1', request_id: 'r' });
    f.reply('/accounts/get', { accounts: [{ account_id: 'acc-chk-1', name: 'Checking', mask: '0001', type: 'depository', subtype: 'checking', balances: { current: 110.5, available: 100 } }] });
    f.reply('/transactions/sync', { added: [], modified: [], removed: [], next_cursor: 'c1', has_more: false });
    f.reply('/item/remove', { request_id: 'r' });
    f.reply('/webhook_verification_key/get', { key: { kid: 'k1', alg: 'ES256', kty: 'EC', crv: 'P-256', x: 'x', y: 'y', use: 'sig', created_at: 1, expired_at: null } });

    const link = await createLinkToken(env(), { clientUserId: 'user-1', daysRequested: 30, webhook: 'https://kin.example/api/budget/plaid/webhook' });
    assert.deepEqual(link, { linkToken: 'link-sandbox-1', hostedLinkUrl: 'https://hosted.plaid.com/link/abc' });
    const got = await getLinkToken(env(), 'link-sandbox-1');
    assert.equal(got.sessions[0].results?.item_add_results?.[0].public_token, 'public-sandbox-1');
    assert.deepEqual(await exchangePublicToken(env(), 'public-sandbox-1'), { accessToken: TOKEN, itemId: 'item-sandbox-1' });
    const accounts = await getAccounts(env(), { accessToken: TOKEN, connectionEnv: 'sandbox' });
    assert.equal(accounts[0].account_id, 'acc-chk-1');
    const page = await syncTransactions(env(), { accessToken: TOKEN, connectionEnv: 'sandbox', cursor: 'c0', count: 50 });
    assert.equal(page.next_cursor, 'c1');
    await removeItem(env(), { accessToken: TOKEN, connectionEnv: 'sandbox' });
    assert.equal((await getWebhookKey(env(), 'k1')).kid, 'k1');

    assert.deepEqual(f.calls.map((c) => c.path), ['/link/token/create', '/link/token/get', '/item/public_token/exchange', '/accounts/get', '/transactions/sync', '/item/remove', '/webhook_verification_key/get']);
    assert.deepEqual(f.calls[0].body, {
      client_name: 'Kinwall', language: 'en', country_codes: ['US'], user: { client_user_id: 'user-1' }, products: ['transactions'],
      transactions: { days_requested: 30 }, hosted_link: {}, webhook: 'https://kin.example/api/budget/plaid/webhook',
    });
    assert.deepEqual(f.calls[4].body, { access_token: TOKEN, cursor: 'c0', count: 50 });
    assert.deepEqual(f.calls[6].body, { key_id: 'k1' });
  } finally { f.restore(); }
});

test('update mode asks with the access token and no products or history', async () => {
  const f = plaidFake();
  try {
    f.reply('/link/token/create', { link_token: 'link-sandbox-2', hosted_link_url: 'https://hosted.plaid.com/link/def' });
    await createLinkToken(env(), { clientUserId: 'user-1', update: { accessToken: TOKEN, connectionEnv: 'sandbox' } });
    assert.deepEqual(f.calls[0].body, { client_name: 'Kinwall', language: 'en', country_codes: ['US'], user: { client_user_id: 'user-1' }, access_token: TOKEN, hosted_link: {} });
  } finally { f.restore(); }
});

test('a link token answer without its hosted URL is an error, not a half answer', async () => {
  const f = plaidFake();
  try {
    f.reply('/link/token/create', { link_token: 'link-sandbox-1' });
    await assert.rejects(() => createLinkToken(env(), { clientUserId: 'u', daysRequested: 30 }), (e: unknown) => e instanceof PlaidError && e.code === 'BAD_RESPONSE');
  } finally { f.restore(); }
});

test('settings: webhooks on for a public https address, the page size, with overrides', () => {
  assert.equal(webhooksOn(env({ PUBLIC_URL: 'https://walkup.example' })), true);
  assert.equal(webhooksOn(env({ PUBLIC_URL: 'http://walkup.example' })), false);
  assert.equal(webhooksOn(env({ PUBLIC_URL: 'https://localhost:8443' })), false);
  assert.equal(webhooksOn(env({ PUBLIC_URL: 'https://127.0.0.1' })), false);
  assert.equal(webhooksOn(env({ PUBLIC_URL: undefined })), false);
  assert.equal(webhooksOn(env({ PUBLIC_URL: 'http://walkup.example', BUDGET_WEBHOOKS: '1' })), true);
  assert.equal(webhooksOn(env({ PUBLIC_URL: 'https://walkup.example', BUDGET_WEBHOOKS: '0' })), false);
  assert.equal(budgetPageSize(env()), 50);
  assert.equal(budgetPageSize(env({ BUDGET_SYNC_PAGE_SIZE: '250' })), 250);
  assert.equal(budgetPageSize(env({ BUDGET_SYNC_PAGE_SIZE: '9000' })), 500);
  assert.equal(budgetPageSize(env({ BUDGET_SYNC_PAGE_SIZE: 'abc' })), 50);
  assert.equal(budgetPageSize(env({ BUDGET_SYNC_PAGE_SIZE: '0' })), 50);
});
