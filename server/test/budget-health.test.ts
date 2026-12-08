// Tasks 9.4 and 9.8 (test plan HE-01 to HE-09): connection health (the status machine) and disconnecting a bank.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BACKOFF_MS, healthAfterFailure, runBudgetSync, statusAfterSuccess } from '../src/budget/sync.ts';
import { captureLogs, plaidFake } from './budget-helpers.ts';
import { NOW, TOKEN, addConnection, connRow, importSetup, ptx, syncPage, txRows } from './budget-import-helpers.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (ms: number) => new Date(NOW.getTime() + ms);

test('the status machine, arrow by arrow (pure)', () => {
  const ok = { status: 'ok', failures: 0 };
  for (const code of ['ITEM_LOGIN_REQUIRED', 'INVALID_CREDENTIALS', 'INSUFFICIENT_CREDENTIALS', 'ACCESS_NOT_GRANTED']) {
    assert.deepEqual(healthAfterFailure(code, ok, NOW.getTime()), { kind: 'sign_in', status: 'needs_login', statusCode: code, failures: 0, nextSyncAt: null }, code);
  }
  for (const code of ['USER_PERMISSION_REVOKED', 'ITEM_NOT_FOUND']) {
    assert.deepEqual(healthAfterFailure(code, ok, NOW.getTime()), { kind: 'gone', status: 'revoked', statusCode: code, failures: 0, nextSyncAt: null }, code);
  }
  // Temporary: "Having trouble" only at the third failure in a row, backing off 10 minutes, 1 hour, then 6 hours.
  const one = healthAfterFailure('INSTITUTION_DOWN', ok, NOW.getTime());
  assert.deepEqual([one.status, one.failures, one.nextSyncAt], ['ok', 1, at(10 * MIN).toISOString()]);
  const two = healthAfterFailure('TIMEOUT', { status: one.status, failures: one.failures }, NOW.getTime());
  assert.deepEqual([two.status, two.failures, two.nextSyncAt], ['ok', 2, at(HOUR).toISOString()]);
  const three = healthAfterFailure('NETWORK_ERROR', { status: two.status, failures: two.failures }, NOW.getTime());
  assert.deepEqual([three.status, three.failures, three.nextSyncAt], ['trouble', 3, at(6 * HOUR).toISOString()]);
  const four = healthAfterFailure('NETWORK_ERROR', { status: 'trouble', failures: 3 }, NOW.getTime());
  assert.deepEqual([four.status, four.failures, four.nextSyncAt], ['trouble', 4, at(6 * HOUR).toISOString()]);
  assert.deepEqual([...BACKOFF_MS], [10 * MIN, HOUR, 6 * HOUR]);
  // Not the bank's fault, or not a failure at all.
  assert.equal(healthAfterFailure('TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION', ok, NOW.getTime()).kind, 'mutation');
  assert.equal(healthAfterFailure('PRODUCT_NOT_READY', { status: 'importing', failures: 0 }, NOW.getTime()).failures, 0);
  assert.equal(statusAfterSuccess(true), 'importing');
  assert.equal(statusAfterSuccess(false), 'ok');
});

for (const [code, status] of [
  ['ITEM_LOGIN_REQUIRED', 'needs_login'], ['INVALID_CREDENTIALS', 'needs_login'], ['INSUFFICIENT_CREDENTIALS', 'needs_login'], ['ACCESS_NOT_GRANTED', 'needs_login'],
  ['ITEM_NOT_FOUND', 'revoked'], ['USER_PERMISSION_REVOKED', 'revoked'],
] as const) {
  test(`HE-01/HE-02: ${code} makes the connection "${status}" and importing stops until it is repaired`, async () => {
    const { s } = await importSetup();
    await addConnection(s);
    const f = plaidFake();
    const logs = captureLogs();
    try {
      f.error('/transactions/sync', code);
      assert.equal((await runBudgetSync(s.env, NOW))?.outcome, 'failed');
      const row = await connRow(s);
      assert.deepEqual([row.status, row.status_code, row.next_sync_at, row.claimed_until, row.failures], [status, code, null, null, 0]);
      assert.equal(await runBudgetSync(s.env, at(24 * HOUR)), null, 'not tried again');
      assert.equal(f.callsTo('/transactions/sync').length, 1);
      const list = (await s.req('/api/budget/connections')).json;
      assert.equal(list.connections[0].status, status);
      assert.ok(!JSON.stringify(list).includes(code), 'a Plaid code is never shown');
    } finally { f.restore(); logs.restore(); }
  });
}

test('HE-03: 1, 2, then 3 temporary failures: "trouble" only at 3, backoff 10 min, 1 h, 6 h, and the next success clears it', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  const logs = captureLogs();
  try {
    let now = NOW;
    const seen: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      f.error('/transactions/sync', 'INSTITUTION_DOWN', 'ITEM_ERROR', 500);
      await runBudgetSync(s.env, now);
      const row = await connRow(s);
      seen.push([row.status, row.failures, Date.parse(row.next_sync_at) - now.getTime()]);
      now = new Date(Date.parse(row.next_sync_at));
    }
    assert.deepEqual(seen, [['importing', 1, 10 * MIN], ['importing', 2, HOUR], ['trouble', 3, 6 * HOUR]]);
    assert.equal((await s.req('/api/budget/connections')).json.connections[0].status, 'trouble');
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ account_id: c.checking.plaid, amount: 2 })] }));
    await runBudgetSync(s.env, now);
    const row = await connRow(s);
    assert.deepEqual([row.status, row.failures, row.status_code], ['ok', 0, null]);
    assert.equal((await txRows(s)).length, 1);
  } finally { f.restore(); logs.restore(); }
});

test('a failure in between resets nothing: two failures, a success, then a failure counts as the first again', async () => {
  const { s } = await importSetup();
  await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  const logs = captureLogs();
  try {
    f.error('/transactions/sync', 'RATE_LIMIT_EXCEEDED', 'RATE_LIMIT_EXCEEDED', 429);
    await runBudgetSync(s.env, NOW);
    f.reply('/transactions/sync', syncPage({ next: 'c1' }));
    await runBudgetSync(s.env, at(11 * MIN));
    f.error('/transactions/sync', 'INSTITUTION_DOWN', 'ITEM_ERROR', 500);
    await runBudgetSync(s.env, at(7 * HOUR));
    assert.equal((await connRow(s)).failures, 1);
  } finally { f.restore(); logs.restore(); }
});

test('HE-05: Plaid unreachable keeps the last data and "Last updated"; the rest of Kinwall is unaffected', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  const logs = captureLogs();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ account_id: c.checking.plaid, amount: 2 })] }));
    await runBudgetSync(s.env, NOW);
    const synced = (await connRow(s)).last_synced_at;
    globalThis.fetch = (async () => { throw new TypeError('connect ECONNREFUSED 10.0.0.1:443'); }) as typeof fetch; // the network is gone
    await runBudgetSync(s.env, at(7 * HOUR));
    const row = await connRow(s);
    assert.equal(row.last_synced_at, synced);
    assert.equal(row.failures, 1);
    assert.equal((await txRows(s)).length, 1);
    assert.equal((await s.req('/api/budget/rev')).status, 200);
    assert.equal((await s.req('/api/health')).status, 200);
    assert.ok(!logs.text().includes('10.0.0.1'), 'no host or socket text from the failure');
  } finally { f.restore(); logs.restore(); }
});

test('a new bank still fetching its first days (PRODUCT_NOT_READY) is tried again in 2 minutes without counting as a failure', async () => {
  const { s } = await importSetup();
  await addConnection(s);
  const f = plaidFake();
  const logs = captureLogs();
  try {
    f.error('/transactions/sync', 'PRODUCT_NOT_READY');
    await runBudgetSync(s.env, NOW);
    const row = await connRow(s);
    assert.deepEqual([row.status, row.failures, Date.parse(row.next_sync_at) - NOW.getTime()], ['importing', 0, 2 * MIN]);
  } finally { f.restore(); logs.restore(); }
});

// --- Disconnect (9.8) ---------------------------------------------------------------------------------------

async function withHistory() {
  const r = await importSetup();
  const c = await addConnection(r.s, { firstImportDone: true });
  await r.s.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetConnectionsCreated', '3')").run();
  const f = plaidFake();
  f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'q1', account_id: c.checking.plaid, amount: 25 }), ptx({ transaction_id: 'q2', account_id: c.visa.plaid, amount: 5 })] }));
  await runBudgetSync(r.s.env, NOW);
  await r.s.db.prepare("INSERT INTO budget_transactions (id, account_id, source, pending, amount_cents, date, budget_month, created_at, updated_at) VALUES ('by-hand', ?, 'manual', 0, 100, '2026-12-05', '2026-12', 'x', 'x')").bind(c.checking.id).run();
  return { ...r, c, f };
}

test('HE-06 and HE-09: Disconnect removes the bank at Plaid, wipes the token, stops importing, keeps the history and the slot counter', async () => {
  const { s, f, c } = await withHistory();
  const logs = captureLogs();
  try {
    f.reply('/item/remove', {});
    const r = await s.req('/api/budget/connections/conn-1', 'DELETE');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([r.json.removedAtPlaid, r.json.bankMayStillList, r.json.transactionsDeleted, r.json.message], [true, false, false, null]);
    assert.equal(f.callsTo('/item/remove').length, 1);
    assert.equal(f.callsTo('/item/remove')[0].body.access_token, TOKEN, 'the stored token was used');
    const row = await connRow(s);
    assert.deepEqual([row.access_token, row.status, row.next_sync_at, row.cursor, row.claimed_until], [null, 'disconnected', null, null, null]);
    assert.equal(await runBudgetSync(s.env, at(24 * HOUR)), null, 'importing stopped');
    assert.equal((await txRows(s)).length, 3, 'the transactions stay as history');
    assert.equal((await s.db.prepare("SELECT value FROM settings WHERE key = 'budgetConnectionsCreated'").first<{ value: string }>())?.value, '3', 'the slot counter is not lowered');
    const list = (await s.req('/api/budget/connections')).json;
    assert.equal(list.connections[0].status, 'disconnected');
    assert.equal(list.connectionsUsed, 3);
    assert.equal((await s.db.prepare('SELECT connection_id FROM budget_accounts WHERE id = ?').bind(c.checking.id).first<{ connection_id: string }>())?.connection_id, 'conn-1', 'accounts keep pointing at the disconnected connection, for matching later');
    assert.equal((await s.req('/api/budget/connections/conn-1', 'DELETE')).status, 200, 'safe to repeat');
  } finally { f.restore(); logs.restore(); }
});

test('HE-07: Disconnect and delete transactions removes the rows and their parts, and the plan stays', async () => {
  const { s, f, food } = await withHistory();
  const id = (await s.db.prepare("SELECT id FROM budget_transactions WHERE plaid_transaction_id = 'q1'").first<{ id: string }>())!.id;
  await s.db.batch([
    s.db.prepare("UPDATE budget_transactions SET state = 'categorized', sorted_by = 'person' WHERE id = ?").bind(id),
    s.db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (?, ?, ?, 2500)').bind('sp1', id, food),
    s.db.prepare("INSERT INTO budget_months (month, started, created_at) VALUES ('2026-12', 'zero', 'x')"),
    s.db.prepare("INSERT INTO budget_plans (month, category_id, planned_cents, updated_at) VALUES ('2026-12', ?, 50000, 'x')").bind(food),
  ]);
  try {
    f.reply('/item/remove', {});
    assert.equal((await s.req('/api/budget/connections/conn-1?deleteTransactions=true', 'DELETE')).status, 200);
    assert.deepEqual((await txRows(s)).map((r) => r.id), ['by-hand'], 'imported rows are gone; one added by hand stays');
    assert.equal((await s.db.prepare('SELECT COUNT(*) AS n FROM budget_splits').first<{ n: number }>())?.n, 0);
    assert.equal((await s.db.prepare('SELECT COUNT(*) AS n FROM budget_plans').first<{ n: number }>())?.n, 1, 'the plan stays');
    assert.equal((await s.db.prepare('SELECT COUNT(*) AS n FROM budget_accounts').first<{ n: number }>())?.n, 3, 'the accounts stay, so a new connection can match them');
  } finally { f.restore(); }
});

test('HE-08: when Plaid\'s removal fails the token is still wiped and the answer says the bank may still list Kinwall', async () => {
  const { s, f } = await withHistory();
  const logs = captureLogs();
  try {
    f.error('/item/remove', 'INTERNAL_SERVER_ERROR', 'API_ERROR', 500);
    const r = await s.req('/api/budget/connections/conn-1', 'DELETE');
    assert.equal(r.status, 200);
    assert.equal(r.json.bankMayStillList, true);
    assert.equal(r.json.message, 'Disconnected here. Chase may still list Kinwall as connected.');
    const row = await connRow(s);
    assert.deepEqual([row.access_token, row.status], [null, 'disconnected']);
    assert.ok(!logs.text().includes(TOKEN));
  } finally { f.restore(); logs.restore(); }
});

test('Disconnect: a sandbox connection with production keys can\'t be removed at Plaid, but is still wiped; unknown ids are 404; a link waiting on it ends', async () => {
  const { s, f } = await withHistory();
  await s.db.prepare("INSERT INTO budget_link_sessions (id, purpose, connection_id, status, expires_at, created_at) VALUES ('ls1', 'update', 'conn-1', 'waiting', '2027-01-01', 'x')").run();
  const logs = captureLogs();
  try {
    const prod = { ...s.env, PLAID_ENV: 'production' };
    const { disconnectConnection } = await import('../src/budget/disconnect.ts');
    const r = await disconnectConnection(prod as never, 'conn-1', false);
    assert.equal(r.bankMayStillList, true);
    assert.equal(f.callsTo('/item/remove').length, 0, 'no call: wrong environment');
    assert.equal((await connRow(s)).access_token, null);
    assert.equal((await s.db.prepare("SELECT status FROM budget_link_sessions WHERE id = 'ls1'").first<{ status: string }>())?.status, 'exited');
    assert.equal((await s.req('/api/budget/connections/nope', 'DELETE')).status, 404);
  } finally { f.restore(); logs.restore(); }
});

test('a disconnected bank\'s accounts match a new connection to the same bank (the connection_id stays, matching treats both as disconnected)', async () => {
  const { s, f, c } = await withHistory();
  f.reply('/item/remove', {});
  await s.req('/api/budget/connections/conn-1', 'DELETE');
  const { matchAccounts } = await import('../src/budget/connect.ts');
  const old = (await s.db.prepare(`SELECT a.id, a.institution_name AS institution, a.mask, a.type, a.subtype, a.name FROM budget_accounts a LEFT JOIN budget_connections c ON c.id = a.connection_id WHERE a.connection_id IS NULL OR c.status = 'disconnected'`).all<any>()).results;
  assert.equal(old.length, 3);
  const m = matchAccounts([{ plaidAccountId: 'new-visa', institution: 'Chase', mask: '1234', type: 'credit', subtype: 'credit card' }], old);
  assert.deepEqual(m.auto, [{ plaidAccountId: 'new-visa', accountId: c.visa.id }]);
});
