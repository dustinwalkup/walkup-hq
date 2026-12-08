// Tasks 8.1 to 8.7: connecting banks with Hosted Link (test plan 5.10 CN-01 to CN-18). Plaid is faked at
// `fetch` (plaidFake) with hand-written, recorded-shape replies; nothing here calls Plaid for real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysRequested, isDuplicate, matchAccounts } from '../src/budget/connect.ts';
import { budgetAad, openText } from '../src/budget/seal.ts';
import { __resetVerifiers } from '../src/webauthn.ts';
import { captureLogs, callers, openSession, plaidFake, rawRows, setupBudget } from './budget-helpers.ts';

const TOKEN = 'access-sandbox-fake-0001';
const TOKEN_2 = 'access-sandbox-fake-0002';
const BANK = { name: 'Fake Bank', institution_id: 'ins_fake_1' };
const acct = (id: string, name: string, mask: string, type: string, subtype: string, current: number | null = 100.25) =>
  ({ account_id: id, name, mask, type, subtype, balances: { current, available: current, iso_currency_code: 'USD' } });
const CHK = acct('acc-chk-1', 'Everyday checking', '0001', 'depository', 'checking', 1234.56);
const SAV = acct('acc-sav-1', 'Rainy day savings', '0002', 'depository', 'savings', 500);
const CRD = acct('acc-crd-1', 'Travel card', '0003', 'credit', 'credit card', 87.1);
const LOAN = acct('acc-loan-1', 'Car loan', '0004', 'loan', 'auto');
const INV = acct('acc-inv-1', 'Brokerage', '0005', 'investment', 'brokerage');

async function ready(opts: Parameters<typeof setupBudget>[0] = {}) {
  const s = await setupBudget({ plaid: true, ...opts });
  const k = await callers(s);
  const f = plaidFake();
  const alex = (path: string, method = 'GET', body?: unknown) => s.req(path, method, body, k.alexOwn);
  const count = async (table: string) => Number((await s.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n);
  const setting = async (key: string) => (await s.db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;
  return { s, k, f, alex, count, setting };
}
type Ready = Awaited<ReturnType<typeof ready>>;

/** Starts a connection as Alex with the link scripted; returns the answer. */
async function start(r: Ready, o: { connectionId?: string; key?: string; token?: string } = {}) {
  r.f.reply('/link/token/create', { link_token: o.token ?? 'link-sandbox-1', hosted_link_url: 'https://hosted.plaid.com/link/abc123', expiration: '2026-12-08T00:00:00Z' });
  return r.s.req('/api/budget/connect', 'POST', o.connectionId ? { connectionId: o.connectionId } : {}, o.key ?? r.k.alexOwn);
}
/** Scripts Plaid's side of a finished sign-in: the Hosted Link result, the exchange and the accounts. */
function scriptSuccess(r: Ready, o: { accounts?: unknown[]; token?: string; item?: string; bank?: typeof BANK } = {}) {
  r.f.reply('/link/token/get', { link_sessions: [{ finished_at: '2026-12-07T10:00:00Z', results: { item_add_results: [{ public_token: 'public-sandbox-1', institution: o.bank ?? BANK }] } }] });
  r.f.reply('/item/public_token/exchange', { access_token: o.token ?? TOKEN, item_id: o.item ?? 'item-sandbox-1' });
  r.f.reply('/accounts/get', { accounts: o.accounts ?? [CHK, SAV, CRD, LOAN, INV] });
}
/** The whole happy path: start, then a check that finishes. */
async function connect(r: Ready, o: Parameters<typeof scriptSuccess>[1] & { token?: string; link?: string } = {}) {
  const started = await start(r, { token: o.link });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  scriptSuccess(r, o);
  const checked = await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST');
  return { linkId: started.json.linkId as string, checked };
}
const conns = async (r: Ready) => (await r.s.db.prepare('SELECT * FROM budget_connections ORDER BY created_at, id').all<any>()).results;
const accounts = async (r: Ready) => (await r.s.db.prepare('SELECT * FROM budget_accounts ORDER BY sort, id').all<any>()).results;

/** A disconnected account from an earlier connection (or a restored export). */
async function oldAccount(r: Ready, o: { id: string; name?: string; mask?: string | null; type?: string; subtype?: string; bank?: string }) {
  const now = '2026-11-01T00:00:00.000Z';
  await r.s.db.prepare('INSERT INTO budget_accounts (id, connection_id, plaid_account_id, institution_name, name, mask, type, subtype, in_budget, sort, created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)')
    .bind(o.id, `old-plaid-${o.id}`, o.bank ?? 'Fake Bank', o.name ?? 'Old checking', o.mask === undefined ? '0001' : o.mask, o.type ?? 'depository', o.subtype ?? 'checking', now, now).run();
}

// --- Pure rules ------------------------------------------------------------------------------------

test('CN-02: days requested is the days since the later of the start month and last month, at least 30', () => {
  assert.equal(daysRequested('2026-12', '2026-12-07'), 30, 'a start month of this month: 6 days, so the floor');
  assert.equal(daysRequested('2026-11', '2026-12-31'), 60, 'last month began 60 days before the 31st');
  assert.equal(daysRequested('2026-06', '2026-12-07'), 36, 'a bank added months after the start month asks only since last month');
  assert.equal(daysRequested('2026-12', '2026-12-31'), 30, 'the first of this month is 30 days before the 31st');
  assert.equal(daysRequested('2026-12', '2027-01-31'), 61, 'the first of last month is December 1st');
  assert.equal(daysRequested('2020-01', '2026-12-07'), 36, 'never more than Plaid needs for last month');
  assert.ok(daysRequested('2026-01', '2026-12-07') <= 730);
});

test('matchAccounts: one exact match is attached; several or near misses ask; nothing to match is new', () => {
  const n = (plaidAccountId: string, mask: string | null, subtype = 'checking', type = 'depository') => ({ plaidAccountId, mask, type, subtype, institution: 'Fake Bank' });
  const d = (id: string, mask: string | null, subtype = 'checking', type = 'depository', bank = 'Fake Bank') => ({ id, institution: bank, mask, type, subtype, name: id });
  const one = matchAccounts([n('p1', '0001')], [d('a1', '0001'), d('a2', '0002')]);
  assert.deepEqual([one.auto, one.asks, one.fresh], [[{ plaidAccountId: 'p1', accountId: 'a1' }], [], []]);
  const two = matchAccounts([n('p1', '0001')], [d('a1', '0001'), d('a2', '0001')]);
  assert.deepEqual(two.asks.map((a) => [a.plaidAccountId, a.candidates.map((c) => c.id)]), [['p1', ['a1', 'a2']]]);
  const near = matchAccounts([n('p1', '0009')], [d('a1', '0001')]);
  assert.deepEqual(near.asks.map((a) => a.candidates.map((c) => c.id)), [['a1']], 'same bank and type, other digits: ask');
  const other = matchAccounts([n('p1', '0001')], [d('a1', '0001', 'checking', 'depository', 'Other Bank'), d('a2', '0001', 'credit card', 'credit')]);
  assert.deepEqual([other.auto, other.asks, other.fresh], [[], [], ['p1']], 'another bank, or another type: nothing to match');
  const noMask = matchAccounts([n('p1', null)], [d('a1', null)]);
  assert.equal(noMask.auto.length, 0, 'without digits an exact match is not possible');
  const twice = matchAccounts([n('p1', '0001'), n('p2', '0001')], [d('a1', '0001')]);
  assert.deepEqual([twice.auto.length, twice.fresh], [1, ['p2']], 'one old account is attached to one new one');
});

test('isDuplicate: the same bank with the same account types and last 4 digits, or fewer', () => {
  const n = (mask: string | null, subtype = 'checking') => ({ mask, type: 'depository', subtype });
  const e = (mask: string | null, subtype = 'checking') => ({ mask, type: 'depository', subtype });
  assert.equal(isDuplicate([n('0001'), n('0003', 'credit card')], [e('0003', 'credit card'), e('0001')]), true);
  assert.equal(isDuplicate([n('0001')], [e('0001'), e('0002')]), true, 'a subset of what is already connected');
  assert.equal(isDuplicate([n('0001'), n('0002')], [e('0001')]), false, 'a new account makes it a different connection');
  assert.equal(isDuplicate([n('0001')], [e('0001', 'savings')]), false, 'another type');
  assert.equal(isDuplicate([n(null)], [e(null)]), false, 'no digits: never decided to be a duplicate');
  assert.equal(isDuplicate([], [e('0001')]), false);
});

// --- 8.1 Start a connection ------------------------------------------------------------------------

test('CN-01: POST /connect asks for read-only transactions with Hosted Link, and answers with the URL only', async () => {
  const r = await ready();
  try {
    const res = await start(r);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(Object.keys(res.json).sort(), ['linkId', 'slotsLeft', 'url']);
    assert.equal(res.json.url, 'https://hosted.plaid.com/link/abc123');
    assert.equal(res.json.slotsLeft, null);
    assert.equal(JSON.stringify(res.json).includes('link-sandbox-1'), false, 'the link token never leaves the server');
    const body = r.f.callsTo('/link/token/create')[0].body;
    assert.deepEqual(body.products, ['transactions']);
    assert.deepEqual(body.hosted_link, {});
    assert.equal(body.webhook, undefined, 'no webhook address while BUDGET_WEBHOOKS is off');
    assert.equal(body.access_token, undefined);
    assert.ok(body.transactions.days_requested >= 30);
    assert.equal(body.user.client_user_id, await r.setting('budgetPlaidUserId'));
    assert.ok(![r.s.alex.id, r.s.sam.id, r.s.maya.id, r.s.leo.id].includes(body.user.client_user_id), 'never a member id');
    const row = (await rawRows(r.s, 'budget_link_sessions'))[0];
    assert.deepEqual([row.id, row.status, row.purpose, row.member_id], [res.json.linkId, 'waiting', 'new', r.s.alex.id]);
    assert.match(String(row.link_token), /^enc:v1:/, 'the link token is sealed at rest');
    assert.equal(await openText(r.s.env, String(row.link_token), budgetAad('budget_link_sessions', String(row.id), 'link_token')), 'link-sandbox-1');
    assert.equal(r.f.unused(), 0);
  } finally { r.f.restore(); }
});

test('CN-01: days_requested follows the start month (D20)', async () => {
  const r = await ready();
  try {
    await r.alex('/api/budget/settings'); // sets the start month to this month
    await start(r);
    assert.equal(r.f.callsTo('/link/token/create')[0].body.transactions.days_requested, 30);
    await r.s.db.prepare("UPDATE settings SET value = '2000-01' WHERE key = 'budgetStartMonth'").run();
    await start(r);
    const today = new Date().toISOString().slice(0, 10);
    const first = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 10);
    const want = Math.max(30, Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${first}T12:00:00Z`)) / 86400000));
    assert.equal(r.f.callsTo('/link/token/create')[1].body.transactions.days_requested, want, 'since the first of last month');
  } finally { r.f.restore(); }
});

test('CN-03: a webhook address is sent only when BUDGET_WEBHOOKS is on', async () => {
  const on = await ready({ env: { PUBLIC_URL: 'https://walkup.example' } });
  try {
    await start(on);
    assert.equal(on.f.callsTo('/link/token/create')[0].body.webhook, 'https://walkup.example/api/budget/plaid/webhook');
  } finally { on.f.restore(); }
  const off = await ready({ env: { PUBLIC_URL: 'https://walkup.example', BUDGET_WEBHOOKS: '0' } });
  try {
    await start(off);
    assert.equal(off.f.callsTo('/link/token/create')[0].body.webhook, undefined);
  } finally { off.f.restore(); }
});

test('CN-04: 2 or fewer connections left says how many; all used is refused with the reason; nothing is asked of Plaid', async () => {
  const r = await ready();
  try {
    await r.s.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetConnectionsCreated', '7')").run();
    assert.equal((await start(r)).json.slotsLeft, null, '3 left: no warning');
    await r.s.db.prepare("UPDATE settings SET value = '8' WHERE key = 'budgetConnectionsCreated'").run();
    assert.equal((await start(r)).json.slotsLeft, 2);
    await r.s.db.prepare("UPDATE settings SET value = '9' WHERE key = 'budgetConnectionsCreated'").run();
    assert.equal((await start(r)).json.slotsLeft, 1);
    await r.s.db.prepare("UPDATE settings SET value = '10' WHERE key = 'budgetConnectionsCreated'").run();
    const before = r.f.calls.length;
    const full = await r.s.req('/api/budget/connect', 'POST', {}, r.k.alexOwn);
    assert.equal(full.status, 409);
    assert.match(full.json.error, /used all 10 bank connections/);
    assert.equal(r.f.calls.length, before);
    assert.equal(await r.count('budget_link_sessions'), 3, 'nothing stored for the refused one');
  } finally { r.f.restore(); }
});

test('CN-04: the limit is a setting', async () => {
  const r = await ready({ env: { BUDGET_CONNECTION_LIMIT: '3' } });
  try {
    await r.s.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetConnectionsCreated', '3')").run();
    const full = await r.s.req('/api/budget/connect', 'POST', {}, r.k.alexOwn);
    assert.equal(full.status, 409);
    assert.match(full.json.error, /used all 3 bank connections/);
  } finally { r.f.restore(); }
});

test('CN-17: Connect called 11 times in a minute is rate-limited', async () => {
  const r = await ready();
  try {
    for (let i = 0; i < 10; i++) assert.equal((await start(r)).status, 200, `call ${i + 1}`);
    const eleventh = await r.s.req('/api/budget/connect', 'POST', {}, r.k.alexOwn);
    assert.equal(eleventh.status, 429);
    assert.match(eleventh.json.error, /Too many/);
  } finally { r.f.restore(); }
});

test('CN-15: without ENCRYPTION_KEY, connecting is refused with the setup guidance and nothing is stored or asked', async () => {
  const r = await ready({ env: { ENCRYPTION_KEY: undefined } });
  try {
    const res = await r.s.req('/api/budget/connect', 'POST', {}, r.k.alexOwn);
    assert.equal(res.status, 500);
    assert.match(res.json.error, /ENCRYPTION_KEY|encryption/i);
    assert.equal(r.f.calls.length, 0);
    assert.equal(await r.count('budget_link_sessions'), 0);
  } finally { r.f.restore(); }
});

test('CN-16 / 8.7: without Plaid keys Connect is refused in plain words, /settings says so, and manual transactions still work', async () => {
  const r = await ready({ plaid: false });
  try {
    const res = await r.s.req('/api/budget/connect', 'POST', {}, r.k.alexOwn);
    assert.equal(res.status, 503);
    assert.equal(res.json.error, "Bank connections aren't set up on this server. You can still add transactions by hand.");
    assert.equal((await r.alex('/api/budget/settings')).json.plaidConfigured, false);
    const manual = await r.alex('/api/budget/transactions', 'POST', { date: new Date().toISOString().slice(0, 10), amountCents: 1250, name: 'Lemonade stand' });
    assert.equal(manual.status, 201, JSON.stringify(manual.json));
    assert.equal(r.f.calls.length, 0);
    // The other bank routes answer in plain words too, and call nothing.
    assert.equal((await r.s.req('/api/budget/connect/nope/check', 'POST', undefined, r.k.alexOwn)).status, 404);
    assert.equal((await r.alex('/api/budget/connections')).json.connections.length, 0);
  } finally { r.f.restore(); }
});

test('Plaid being unreachable while starting is a plain 502 and stores nothing', async () => {
  const r = await ready();
  try {
    r.f.error('/link/token/create', 'INTERNAL_SERVER_ERROR', 'API_ERROR', 500);
    const res = await r.s.req('/api/budget/connect', 'POST', {}, r.k.alexOwn);
    assert.equal(res.status, 502);
    assert.doesNotMatch(JSON.stringify(res.json), /INTERNAL_SERVER_ERROR|API_ERROR|plaid/i);
    assert.equal(await r.count('budget_link_sessions'), 0);
  } finally { r.f.restore(); }
});

// --- 8.3 Finish a connection -----------------------------------------------------------------------

test('CN-06: a check while waiting says waiting; after the grown-up leaves it says the bank was not connected, and nothing is saved', async () => {
  const r = await ready();
  try {
    const { json } = await start(r);
    r.f.reply('/link/token/get', { link_sessions: [] });
    const waiting = await r.alex(`/api/budget/connect/${json.linkId}/check`, 'POST');
    assert.deepEqual([waiting.status, waiting.json.status], [200, 'waiting']);
    r.f.reply('/link/token/get', { link_sessions: [{ events: [], results: {}, on_exit: { error: null, metadata: {} }, exit: { exit_status: 'requires_credentials' } }] });
    const exited = await r.alex(`/api/budget/connect/${json.linkId}/check`, 'POST');
    assert.deepEqual([exited.json.status, exited.json.message], ['exited', "Your bank wasn't connected."]);
    assert.deepEqual([await r.count('budget_connections'), await r.count('budget_accounts'), await r.setting('budgetConnectionsCreated')], [0, 0, null], 'nothing saved and no slot used');
    assert.equal((await rawRows(r.s, 'budget_link_sessions'))[0].status, 'exited');
    assert.deepEqual(r.f.calls.map((c) => c.path), ['/link/token/create', '/link/token/get', '/link/token/get'], 'no exchange');
    const again = await r.alex(`/api/budget/connect/${json.linkId}/check`, 'POST');
    assert.equal(again.json.status, 'exited');
    assert.equal(r.f.calls.length, 3, 'a finished link is answered without asking Plaid again');
  } finally { r.f.restore(); }
});

test('CN-07 / CN-08: success exchanges and seals the token, saves the connection and the right accounts, and counts a slot', async () => {
  const r = await ready();
  try {
    const { linkId, checked } = await connect(r);
    assert.equal(checked.status, 200, JSON.stringify(checked.json));
    assert.equal(checked.json.status, 'finished');
    assert.deepEqual([checked.json.attached, checked.json.asks], [[], []]);
    const [c] = await conns(r);
    assert.equal(checked.json.connectionId, c.id);
    assert.deepEqual([c.env, c.plaid_item_id, c.institution_id, c.institution_name, c.status, c.created_by, c.cursor, c.failures], ['sandbox', 'item-sandbox-1', 'ins_fake_1', 'Fake Bank', 'importing', r.s.alex.id, null, 0]);
    assert.ok(c.next_sync_at && c.next_sync_at <= new Date().toISOString(), 'due at once, so the next tick starts importing');
    assert.match(String(c.access_token), /^enc:v1:/);
    assert.equal(await openText(r.s.env, String(c.access_token), budgetAad('budget_connections', c.id, 'access_token')), TOKEN);
    assert.equal(JSON.stringify(await rawRows(r.s, 'budget_connections')).includes(TOKEN), false);
    assert.equal(await r.setting('budgetConnectionsCreated'), '1');

    const accts = await accounts(r);
    assert.deepEqual(accts.map((a) => [a.name, a.mask, a.type, a.subtype, a.in_budget, a.plaid_account_id, a.connection_id, a.institution_name]), [
      ['Everyday checking', '0001', 'depository', 'checking', 1, 'acc-chk-1', c.id, 'Fake Bank'],
      ['Rainy day savings', '0002', 'depository', 'savings', 0, 'acc-sav-1', c.id, 'Fake Bank'],
      ['Travel card', '0003', 'credit', 'credit card', 1, 'acc-crd-1', c.id, 'Fake Bank'],
    ], 'checking and credit are budget accounts, savings is not, and the loan and the investment account are left out');
    assert.deepEqual(accts.map((a) => [a.balance_cents, a.available_cents]), [[123456, 123456], [50000, 50000], [8710, 8710]]);
    assert.ok((await r.s.req('/api/budget/rev', 'GET', undefined, r.k.alexOwn)).json.rev > 0);
    assert.deepEqual(r.f.calls.map((c) => c.path), ['/link/token/create', '/link/token/get', '/item/public_token/exchange', '/accounts/get']);
    assert.deepEqual(r.f.callsTo('/item/public_token/exchange')[0].body, { public_token: 'public-sandbox-1' });
    assert.equal((await rawRows(r.s, 'budget_link_sessions'))[0].status, 'finished');

    const again = await r.alex(`/api/budget/connect/${linkId}/check`, 'POST');
    assert.deepEqual([again.json.status, again.json.connectionId], ['finished', c.id]);
    assert.equal(r.f.calls.length, 4, 'a second poll changes nothing and asks nothing');
    assert.equal(await r.count('budget_connections'), 1);
  } finally { r.f.restore(); }
});

test('CN-07: two checks at the same moment exchange the token once', async () => {
  const r = await ready();
  try {
    const started = await start(r);
    scriptSuccess(r);
    r.f.reply('/link/token/get', { link_sessions: [{ finished_at: 'x', results: { item_add_results: [{ public_token: 'public-sandbox-1', institution: BANK }] } }] }); // both checks see the result
    const [a, b] = await Promise.all([1, 2].map(() => r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST')));
    assert.deepEqual([a.json.status, b.json.status].sort(), ['finished', 'waiting']);
    assert.equal(r.f.callsTo('/item/public_token/exchange').length, 1);
    assert.equal(await r.count('budget_connections'), 1);
    assert.equal(await r.setting('budgetConnectionsCreated'), '1');
  } finally { r.f.restore(); }
});

test('CN-09: a different grown-up\'s or device\'s check is refused, and Plaid is not asked', async () => {
  const r = await ready();
  try {
    const started = await start(r); // Alex's own device
    const before = r.f.calls.length;
    for (const key of [r.k.samOwn, r.k.admin]) {
      const res = await r.s.req(`/api/budget/connect/${started.json.linkId}/check`, 'POST', undefined, key);
      assert.equal(res.status, 403, 'someone else started it');
    }
    assert.equal((await r.s.req(`/api/budget/connect/${started.json.linkId}/match`, 'POST', { pairs: [] }, r.k.samOwn)).status, 403);
    assert.equal(r.f.calls.length, before);
    assert.equal((await r.alex('/api/budget/connect/not-a-link/check', 'POST')).status, 404);
    // The grown-up who started it can.
    r.f.reply('/link/token/get', { link_sessions: [] });
    assert.equal((await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST')).json.status, 'waiting');
  } finally { r.f.restore(); }
});

test('CN-09: on a shared screen the grown-up who opened the Budget session is the one who started it', async () => {
  const r = await ready();
  try {
    const token = await openSession(r.s, r.k.wall, 'passkey'); // Alex's passkey opens the wall's session
    __resetVerifiers();
    r.f.reply('/link/token/create', { link_token: 'link-sandbox-w', hosted_link_url: 'https://hosted.plaid.com/link/w' });
    const wall = await r.s.raw('/api/budget/connect', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', 'X-Budget-Session': token } }, r.k.wall);
    assert.equal(wall.status, 200);
    const { linkId } = await wall.json() as { linkId: string };
    const row = (await rawRows(r.s, 'budget_link_sessions'))[0];
    assert.equal(row.member_id, r.s.alex.id);
    r.f.reply('/link/token/get', { link_sessions: [] });
    const poll = await r.s.raw(`/api/budget/connect/${linkId}/check`, { method: 'POST', headers: { 'X-Budget-Session': token } }, r.k.wall);
    assert.equal(poll.status, 200);
  } finally { r.f.restore(); }
});

test('a Plaid failure while finishing is a plain 502 and nothing is saved; before the exchange the grown-up can check again', async () => {
  const r = await ready();
  const logs = captureLogs();
  try {
    const started = await start(r);
    r.f.error('/link/token/get', 'INTERNAL_SERVER_ERROR', 'API_ERROR', 500);
    const down = await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST');
    assert.equal(down.status, 502);
    assert.doesNotMatch(JSON.stringify(down.json), /INTERNAL_SERVER_ERROR|API_ERROR|plaid/i);
    // Failing after the exchange: the new Item is removed at Plaid and the claim is let go.
    r.f.reply('/link/token/get', { link_sessions: [{ finished_at: 'x', results: { item_add_results: [{ public_token: 'public-sandbox-1', institution: BANK }] } }] });
    r.f.reply('/item/public_token/exchange', { access_token: TOKEN, item_id: 'item-sandbox-1' });
    r.f.error('/accounts/get', 'INTERNAL_SERVER_ERROR', 'API_ERROR', 500);
    r.f.reply('/item/remove', {});
    const half = await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST');
    assert.equal(half.status, 502);
    assert.equal(r.f.callsTo('/item/remove').length, 1);
    assert.deepEqual([await r.count('budget_connections'), await r.setting('budgetConnectionsCreated')], [0, '1'], 'the Item existed at Plaid, so the slot is counted');
    assert.equal(/access-sandbox|plaid-secret-fake|public-sandbox/.test(logs.text()), false);
    assert.equal((await rawRows(r.s, 'budget_link_sessions'))[0].status, 'exited', 'the one-time public token is spent, so this link is over');
    assert.equal((await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST')).json.status, 'exited');
  } finally { logs.restore(); r.f.restore(); }
});

test('a bank with only loans or investments saves nothing, removes the new Item, and still counts the slot', async () => {
  const r = await ready();
  try {
    r.f.reply('/item/remove', {});
    const { checked } = await connect(r, { accounts: [LOAN, INV] });
    assert.equal(checked.json.status, 'exited');
    assert.match(checked.json.message, /nothing was connected/);
    assert.equal(r.f.callsTo('/item/remove').length, 1);
    assert.deepEqual([await r.count('budget_connections'), await r.count('budget_accounts'), await r.setting('budgetConnectionsCreated')], [0, 0, '1']);
  } finally { r.f.restore(); }
});

// --- 8.2 The list ----------------------------------------------------------------------------------

test('CN-05: GET /connections lists banks with account names and last 4 digits, status and who added it; no token, no Plaid id', async () => {
  const r = await ready();
  const logs = captureLogs();
  try {
    await connect(r);
    const res = await r.alex('/api/budget/connections');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const text = JSON.stringify(res.json);
    for (const secret of [TOKEN, 'item-sandbox-1', 'acc-chk-1', 'acc-sav-1', 'plaid_item_id', 'access_token', 'plaidAccountId', 'cursor', 'ins_fake_1']) assert.equal(text.includes(secret), false, secret);
    assert.deepEqual([res.json.connectionsUsed, res.json.connectionLimit], [1, 10]);
    const [c] = res.json.connections;
    assert.deepEqual([c.institutionName, c.status, c.createdBy, c.expiresSoon, c.lastSyncedAt, c.matchLinkId], ['Fake Bank', 'importing', r.s.alex.id, false, null, null]);
    assert.deepEqual(c.accounts.map((a: any) => [a.name, a.mask, a.type, a.inBudget, a.connectionId, a.institutionName]), [
      ['Everyday checking', '0001', 'depository', true, c.id, 'Fake Bank'],
      ['Rainy day savings', '0002', 'depository', false, c.id, 'Fake Bank'],
      ['Travel card', '0003', 'credit', true, c.id, 'Fake Bank'],
    ]);
    assert.equal(c.restored, false, 'a bank connected here is not a restored one (R15.5)');
    assert.ok(c.accounts.every((a: any) => Number.isInteger(a.version)));
    assert.equal(/access-sandbox|plaid-secret-fake|public-sandbox/.test(logs.text()), false, 'nothing secret in the logs');
  } finally { logs.restore(); r.f.restore(); }
});

// --- 8.4 Duplicates --------------------------------------------------------------------------------

test('CN-10: the same bank with the same accounts is removed at once; the existing one is untouched; the slot stays used', async () => {
  const r = await ready();
  try {
    await connect(r, { accounts: [CHK, CRD] });
    const before = await conns(r);
    const accountsBefore = await accounts(r);
    r.f.reply('/item/remove', {});
    const { checked } = await connect(r, { token: TOKEN_2, item: 'item-sandbox-2', accounts: [{ ...CHK, account_id: 'acc-chk-2' }, { ...CRD, account_id: 'acc-crd-2' }], link: 'link-sandbox-2' });
    assert.equal(checked.json.status, 'duplicate');
    assert.match(checked.json.message, /already connected/);
    assert.match(checked.json.message, /still used one of your bank connections/);
    assert.match(checked.json.message, /isn't given back/);
    assert.equal(checked.json.connectionId, before[0].id, 'it points at the bank that was kept');
    assert.deepEqual(r.f.callsTo('/item/remove').map((c) => c.body), [{ access_token: TOKEN_2 }], 'the new Item is removed at Plaid');
    assert.deepEqual(await conns(r), before, 'the existing connection is untouched');
    assert.deepEqual(await accounts(r), accountsBefore);
    assert.equal(JSON.stringify(await rawRows(r.s, 'budget_connections')).includes(TOKEN_2), false, 'the new token is never stored');
    assert.equal(await r.setting('budgetConnectionsCreated'), '2', 'the slot is not given back');
    const again = await r.alex(`/api/budget/connect/${(await rawRows(r.s, 'budget_link_sessions'))[1].id}/check`, 'POST');
    assert.equal(again.json.status, 'duplicate');
  } finally { r.f.restore(); }
});

test('CN-10: a failed removal of the duplicate still stores nothing', async () => {
  const r = await ready();
  try {
    await connect(r, { accounts: [CHK] });
    r.f.error('/item/remove', 'INTERNAL_SERVER_ERROR', 'API_ERROR', 500);
    const { checked } = await connect(r, { token: TOKEN_2, item: 'item-sandbox-2', accounts: [{ ...CHK, account_id: 'acc-chk-2' }], link: 'link-sandbox-2' });
    assert.equal(checked.json.status, 'duplicate');
    assert.equal(await r.count('budget_connections'), 1);
    assert.equal(await r.setting('budgetConnectionsCreated'), '2');
  } finally { r.f.restore(); }
});

test('CN-11: the same bank with different accounts is not a duplicate', async () => {
  const r = await ready();
  try {
    await connect(r, { accounts: [CHK] });
    const { checked } = await connect(r, { token: TOKEN_2, item: 'item-sandbox-2', accounts: [{ ...CRD, account_id: 'acc-crd-9' }], link: 'link-sandbox-2' });
    assert.equal(checked.json.status, 'finished');
    assert.equal(await r.count('budget_connections'), 2);
    assert.equal(r.f.callsTo('/item/remove').length, 0);
    assert.equal(await r.setting('budgetConnectionsCreated'), '2');
  } finally { r.f.restore(); }
});

test('a disconnected bank is not a duplicate of a new one', async () => {
  const r = await ready();
  try {
    await connect(r, { accounts: [CHK] });
    await r.s.db.prepare("UPDATE budget_connections SET status = 'disconnected', access_token = NULL").run();
    const { checked } = await connect(r, { token: TOKEN_2, item: 'item-sandbox-2', accounts: [{ ...CHK, account_id: 'acc-chk-2' }], link: 'link-sandbox-2' });
    assert.equal(checked.json.status, 'finished');
    assert.equal(r.f.callsTo('/item/remove').length, 0);
  } finally { r.f.restore(); }
});

// --- 8.5 Matching ----------------------------------------------------------------------------------

test('CN-12: exactly one disconnected account with the same bank, type and last 4 digits is attached, and the answer says so', async () => {
  const r = await ready();
  try {
    await oldAccount(r, { id: 'old-chk', name: 'Our checking', mask: '0001' });
    await r.s.db.prepare("INSERT INTO budget_transactions (id, account_id, source, plaid_transaction_id, amount_cents, date, budget_month, created_at, updated_at) VALUES ('old-txn', 'old-chk', 'plaid', 'old-plaid-txn', 500, '2026-11-20', '2026-11', 'x', 'x')").run();
    const { checked } = await connect(r, { accounts: [CHK, CRD] });
    assert.equal(checked.json.status, 'finished', JSON.stringify(checked.json));
    assert.deepEqual(checked.json.attached, [{ accountId: 'old-chk', name: 'Our checking', mask: '0001' }]);
    const accts = await accounts(r);
    assert.equal(accts.length, 2, 'the card is new; the checking account is the old one, not a copy');
    const old = accts.find((a) => a.id === 'old-chk');
    const [c] = await conns(r);
    assert.deepEqual([old.connection_id, old.plaid_account_id, old.name, old.version], [c.id, 'acc-chk-1', 'Our checking', 2], 'attached, keeps the family\'s name');
    assert.equal(old.balance_cents, 123456);
    assert.equal((await r.s.db.prepare("SELECT account_id FROM budget_transactions WHERE id = 'old-txn'").first<any>()).account_id, 'old-chk', 'the history stays with the account');
    assert.notEqual(c.next_sync_at, null);
  } finally { r.f.restore(); }
});

test('CN-13: several candidates, or none exact, ask; nothing is imported until /match; "A new account" creates one', async () => {
  const r = await ready();
  try {
    await oldAccount(r, { id: 'old-a', name: 'Checking A', mask: '0001' });
    await oldAccount(r, { id: 'old-b', name: 'Checking B', mask: '0001' });
    await oldAccount(r, { id: 'old-card', name: 'Old card', mask: '7777', type: 'credit', subtype: 'credit card' });
    const { linkId, checked } = await connect(r, { accounts: [CHK, CRD, SAV] });
    assert.equal(checked.json.status, 'needs_match', JSON.stringify(checked.json));
    const asks = checked.json.asks;
    assert.deepEqual(asks.map((a: any) => [a.plaidAccountId, a.name, a.mask, a.candidates.map((c: any) => c.accountId)]), [
      ['acc-chk-1', 'Everyday checking', '0001', ['old-a', 'old-b']],
      ['acc-crd-1', 'Travel card', '0003', ['old-card']],
    ], 'savings had no disconnected savings account, so it is simply new');
    assert.deepEqual(asks[0].candidates[0], { accountId: 'old-a', name: 'Checking A', mask: '0001' });
    const [c] = await conns(r);
    assert.equal(c.next_sync_at, null, 'nothing imports until the grown-up chooses');
    assert.equal((await accounts(r)).length, 3, 'no account is added or attached yet');
    assert.equal(await r.setting('budgetConnectionsCreated'), '1');
    assert.equal((await r.alex('/api/budget/connections')).json.connections[0].matchLinkId, linkId);
    const poll = await r.alex(`/api/budget/connect/${linkId}/check`, 'POST');
    assert.deepEqual([poll.json.status, poll.json.asks.length], ['needs_match', 2], 'asking again shows the same choices without calling Plaid');

    const post = (pairs: unknown) => r.alex(`/api/budget/connect/${linkId}/match`, 'POST', { pairs });
    assert.equal((await post([{ plaidAccountId: 'acc-chk-1', accountId: 'old-a' }])).status, 400, 'every choice must be made');
    assert.equal((await post([{ plaidAccountId: 'acc-chk-1', accountId: 'old-card' }, { plaidAccountId: 'acc-crd-1', accountId: null }])).status, 400, 'only one of its own candidates');
    assert.equal((await post([{ plaidAccountId: 'acc-chk-1', accountId: 'old-a' }, { plaidAccountId: 'acc-crd-1', accountId: null }, { plaidAccountId: 'acc-sav-1', accountId: null }])).status, 400, 'not a question that was asked');
    assert.equal((await post([{ plaidAccountId: 'acc-chk-1', accountId: 'old-a' }, { plaidAccountId: 'acc-crd-1', accountId: 'old-card' }, { plaidAccountId: 'acc-crd-1', accountId: null }])).status, 400, 'one answer each');
    assert.equal((await r.s.req(`/api/budget/connect/${linkId}/match`, 'POST', { pairs: [] }, r.k.samOwn)).status, 403);
    assert.equal((await accounts(r)).length, 3, 'refused answers change nothing');

    const done = await post([{ plaidAccountId: 'acc-chk-1', accountId: 'old-a' }, { plaidAccountId: 'acc-crd-1', accountId: null }]);
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.deepEqual([done.json.status, done.json.attached], ['finished', [{ accountId: 'old-a', name: 'Checking A', mask: '0001' }]]);
    const after = await accounts(r);
    assert.equal(after.length, 5, 'savings and the "new" card are created; Checking A is attached; Checking B and the old card stay disconnected');
    const byId = (id: string) => after.find((a) => a.id === id);
    assert.deepEqual([byId('old-a').connection_id, byId('old-a').plaid_account_id], [c.id, 'acc-chk-1']);
    assert.equal(byId('old-b').connection_id, null);
    assert.equal(byId('old-card').connection_id, null);
    assert.deepEqual(after.filter((a) => a.connection_id === c.id).map((a) => a.plaid_account_id).sort(), ['acc-chk-1', 'acc-crd-1', 'acc-sav-1']);
    assert.notEqual((await conns(r))[0].next_sync_at, null, 'importing can start');
    assert.equal((await r.alex('/api/budget/connections')).json.connections[0].matchLinkId, null);
    const again = await post([{ plaidAccountId: 'acc-chk-1', accountId: 'old-a' }, { plaidAccountId: 'acc-crd-1', accountId: null }]);
    assert.equal(again.status, 200, 'sending it twice changes nothing');
    assert.equal((await accounts(r)).length, 5);
  } finally { r.f.restore(); }
});

test('CN-13: the same bank and type with other digits asks; another bank or type does not', async () => {
  const r = await ready();
  try {
    await oldAccount(r, { id: 'old-1', mask: '9999' }); // same bank and type, other digits
    await oldAccount(r, { id: 'old-2', mask: '0003', bank: 'Other Bank', type: 'credit', subtype: 'credit card' }); // another bank
    const { checked } = await connect(r, { accounts: [CHK, CRD] });
    assert.equal(checked.json.status, 'needs_match');
    assert.deepEqual(checked.json.asks.map((a: any) => a.plaidAccountId), ['acc-chk-1']);
  } finally { r.f.restore(); }
});

test('matching ignores accounts that are still connected', async () => {
  const r = await ready();
  try {
    await connect(r, { accounts: [CHK] });
    const { checked } = await connect(r, { token: TOKEN_2, item: 'item-sandbox-2', accounts: [{ ...CHK, account_id: 'acc-chk-9' }, CRD], link: 'link-sandbox-2' });
    assert.equal(checked.json.status, 'finished', 'not a duplicate (it has a card too), and the connected checking account is not a match');
    assert.deepEqual(checked.json.attached, []);
    assert.equal((await accounts(r)).length, 3);
  } finally { r.f.restore(); }
});

// --- 8.6 Reconnect ---------------------------------------------------------------------------------

async function existing(r: Ready, over: Record<string, unknown> = {}) {
  const { checked } = await connect(r, { accounts: [CHK, CRD] });
  const id = checked.json.connectionId as string;
  const o = { status: 'needs_login', status_code: 'ITEM_LOGIN_REQUIRED', failures: 3, cursor: 'cursor-7', next_sync_at: '2999-01-01T00:00:00.000Z', expires_soon: 1, ...over };
  await r.s.db.prepare('UPDATE budget_connections SET status = ?, status_code = ?, failures = ?, cursor = ?, next_sync_at = ?, expires_soon = ? WHERE id = ?')
    .bind(o.status, o.status_code, o.failures, o.cursor, o.next_sync_at, o.expires_soon, id).run();
  return id;
}

test('CN-14: reconnecting uses update mode on the same connection, no slot, and resumes from the saved cursor', async () => {
  const r = await ready();
  try {
    const id = await existing(r);
    const tokenBefore = (await conns(r))[0].access_token;
    const accountsBefore = await accounts(r);
    const started = await start(r, { connectionId: id, token: 'link-sandbox-u' });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const body = r.f.callsTo('/link/token/create').at(-1)!.body;
    assert.equal(body.access_token, TOKEN);
    assert.equal(body.products, undefined);
    assert.equal(body.transactions, undefined);
    assert.deepEqual(body.hosted_link, {});
    assert.equal((await rawRows(r.s, 'budget_link_sessions')).at(-1)!.purpose, 'update');
    assert.equal((await rawRows(r.s, 'budget_link_sessions')).at(-1)!.connection_id, id);

    r.f.reply('/link/token/get', { link_sessions: [{ finished_at: '2026-12-07T11:00:00Z', on_success: { public_token: 'public-update-1' } }] });
    r.f.reply('/accounts/get', { accounts: [CHK, CRD] });
    const checked = await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST');
    assert.deepEqual([checked.status, checked.json.status, checked.json.connectionId], [200, 'finished', id], JSON.stringify(checked.json));
    assert.equal(r.f.callsTo('/item/public_token/exchange').length, 1, 'only the first connection exchanged a token; update mode never does');
    const [c] = await conns(r);
    assert.deepEqual([c.status, c.status_code, c.failures, c.expires_soon, c.cursor, c.access_token], ['ok', null, 0, 0, 'cursor-7', tokenBefore]);
    assert.ok(c.next_sync_at <= new Date().toISOString(), 'due now');
    assert.equal(await r.setting('budgetConnectionsCreated'), '1', 'no slot used');
    assert.equal(await r.count('budget_connections'), 1);
    assert.deepEqual(await accounts(r), accountsBefore);
  } finally { r.f.restore(); }
});

test('CN-14: a reconnect that is exited changes nothing', async () => {
  const r = await ready();
  try {
    const id = await existing(r);
    const before = await conns(r);
    const started = await start(r, { connectionId: id });
    r.f.reply('/link/token/get', { link_sessions: [{ exit: { exit_status: 'requires_credentials' } }] });
    const checked = await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST');
    assert.equal(checked.json.status, 'exited');
    assert.deepEqual(await conns(r), before);
  } finally { r.f.restore(); }
});

test('CN-14: changed accounts are matched as for a new bank: new ones are created, uncertain ones ask first', async () => {
  const r = await ready();
  try {
    const id = await existing(r);
    // A new card at the same bank, no old account to match: simply added.
    let started = await start(r, { connectionId: id });
    r.f.reply('/link/token/get', { link_sessions: [{ finished_at: 'x', on_success: { public_token: 'p' } }] });
    r.f.reply('/accounts/get', { accounts: [CHK, CRD, acct('acc-crd-2', 'New card', '0033', 'credit', 'credit card')] });
    let checked = await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST');
    assert.equal(checked.json.status, 'finished', JSON.stringify(checked.json));
    assert.equal((await accounts(r)).filter((a) => a.connection_id === id).length, 3);
    assert.equal((await conns(r))[0].status, 'ok');

    // A replaced card whose old account is disconnected, with the digits changed: ask, and hold the import.
    await oldAccount(r, { id: 'old-card', mask: '5555', type: 'credit', subtype: 'credit card', name: 'Old card' });
    await r.s.db.prepare("UPDATE budget_connections SET status = 'needs_login', next_sync_at = '2999-01-01T00:00:00.000Z'").run();
    started = await start(r, { connectionId: id });
    r.f.reply('/link/token/get', { link_sessions: [{ finished_at: 'x', on_success: { public_token: 'p' } }] });
    r.f.reply('/accounts/get', { accounts: [CHK, CRD, acct('acc-crd-2', 'New card', '0033', 'credit', 'credit card'), acct('acc-crd-3', 'Replacement card', '0044', 'credit', 'credit card')] });
    checked = await r.alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST');
    assert.equal(checked.json.status, 'needs_match', JSON.stringify(checked.json));
    assert.deepEqual(checked.json.asks.map((a: any) => [a.plaidAccountId, a.candidates.map((c: any) => c.accountId)]), [['acc-crd-3', ['old-card']]]);
    assert.equal((await conns(r))[0].next_sync_at, null, 'nothing imports until chosen');
    assert.equal((await accounts(r)).filter((a) => a.plaid_account_id === 'acc-crd-3').length, 0);
    const done = await r.alex(`/api/budget/connect/${started.json.linkId}/match`, 'POST', { pairs: [{ plaidAccountId: 'acc-crd-3', accountId: 'old-card' }] });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal((await accounts(r)).find((a) => a.id === 'old-card').plaid_account_id, 'acc-crd-3');
    const [c] = await conns(r);
    assert.deepEqual([c.status, c.cursor], ['ok', 'cursor-7']);
    assert.ok(c.next_sync_at <= new Date().toISOString());
    assert.equal(await r.setting('budgetConnectionsCreated'), '1');
  } finally { r.f.restore(); }
});

test('CN-14: update mode is refused for a bank that is gone, from the other Plaid environment, or unknown', async () => {
  const r = await ready();
  try {
    const id = await existing(r);
    assert.equal((await r.alex('/api/budget/connect', 'POST', { connectionId: 'nope' })).status, 404);
    const before = r.f.calls.length;
    await r.s.db.prepare("UPDATE budget_connections SET env = 'production'").run();
    const mismatch = await r.alex('/api/budget/connect', 'POST', { connectionId: id });
    assert.equal(mismatch.status, 409, 'a sandbox or production bank is never used with the other keys');
    await r.s.db.prepare("UPDATE budget_connections SET env = 'sandbox', status = 'disconnected', access_token = NULL").run();
    assert.equal((await r.alex('/api/budget/connect', 'POST', { connectionId: id })).status, 400);
    assert.equal(r.f.calls.length, before, 'Plaid was not asked');
  } finally { r.f.restore(); }
});

// --- 8.3 Accounts ----------------------------------------------------------------------------------

test('CN-18: rename an account and switch it in or out of the budget, with versions', async () => {
  const r = await ready();
  try {
    await connect(r);
    const [chk, sav] = await accounts(r);
    const a = await r.alex(`/api/budget/accounts/${chk.id}`, 'PATCH', { version: 1, name: 'Joint checking' });
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.deepEqual([a.json.name, a.json.inBudget, a.json.version, a.json.mask], ['Joint checking', true, 2, '0001']);
    const b = await r.alex(`/api/budget/accounts/${sav.id}`, 'PATCH', { version: 1, inBudget: true });
    assert.deepEqual([b.json.inBudget, b.json.version, b.json.name], [true, 2, 'Rainy day savings']);
    assert.equal((await r.alex(`/api/budget/accounts/${sav.id}`, 'PATCH', { version: 2, inBudget: false })).json.inBudget, false);
    const stale = await r.alex(`/api/budget/accounts/${chk.id}`, 'PATCH', { version: 1, inBudget: false });
    assert.equal(stale.status, 409);
    assert.match(stale.json.error, /changed this since you opened it/);
    assert.equal(stale.json.current.name, 'Joint checking');
    assert.equal((await r.alex('/api/budget/accounts/nope', 'PATCH', { version: 1, name: 'x' })).status, 404);
    assert.equal((await r.alex(`/api/budget/accounts/${chk.id}`, 'PATCH', { version: 2 })).status, 400, 'nothing to change');
    assert.equal((await r.alex(`/api/budget/accounts/${chk.id}`, 'PATCH', { version: 2, name: '   ' })).status, 400);
    const list = (await r.alex('/api/budget/connections')).json.connections[0].accounts;
    assert.deepEqual(list.map((x: any) => [x.name, x.inBudget]), [['Joint checking', true], ['Rainy day savings', false], ['Travel card', true]]);
  } finally { r.f.restore(); }
});
