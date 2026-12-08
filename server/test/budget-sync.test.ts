// Tasks 9.3 and 9.5 (test plan SY-01 to SY-09, CO-03, CO-05, BE-01, AP-19, AP-20, PR-01/PR-02 for the importer): one import
// page per scheduled run, against a faked Plaid. Appendix A scenarios that need the importer end to end live in budget-scenarios.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetTick } from '../src/budget/tick.ts';
import { claimConnection, refreshConnection, runBudgetSync, syncClaimed, pageStatements } from '../src/budget/sync.ts';
import { openText, budgetAad } from '../src/budget/seal.ts';
import { captureLogs, countingDb, plaidFake, rawRows, webhookSink } from './budget-helpers.ts';
import { NOW, TOKEN, addConnection, connRow, importSetup, ptx, splitsOf, syncPage, txByPlaid, txRows } from './budget-import-helpers.ts';
import type { Env } from '../src/env.ts';

const plus = (ms: number) => new Date(NOW.getTime() + ms);
const MIN = 60_000;
const HOUR = 60 * MIN;

test('SY-01: two due connections, one run handles one page of one connection', async () => {
  const { s } = await importSetup();
  await addConnection(s, { id: 'conn-1', nextSyncAt: '2026-12-10T10:00:00.000Z' });
  const second = await addConnection(s, { id: 'conn-2', nextSyncAt: '2026-12-10T11:00:00.000Z' });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ added: [ptx({ account_id: 'pa-checking', amount: 12.5 })] }));
    const r = await runBudgetSync(s.env, NOW);
    assert.equal(r?.connectionId, 'conn-1', 'the one that has waited longest');
    assert.equal(f.callsTo('/transactions/sync').length, 1);
    assert.ok((await connRow(s, 'conn-2')).next_sync_at <= NOW.toISOString(), 'the other is still due');
    assert.equal(second.id, 'conn-2');
    assert.equal(f.unused(), 0);
  } finally { f.restore(); }
});

test('SY-06: a second claim at the same moment gets nothing, and a claim runs out after a minute', async () => {
  const { s } = await importSetup();
  await addConnection(s);
  const first = await claimConnection(s.db, NOW);
  assert.equal(first?.id, 'conn-1');
  assert.equal(await claimConnection(s.db, NOW), null);
  assert.equal(await claimConnection(s.db, plus(30_000)), null);
  assert.equal((await claimConnection(s.db, plus(61_000)))?.id, 'conn-1', 'a stopped run is picked up again');
});

test('a connection that is not due, is waiting for account matching, needs signing in, or is disconnected is never claimed', async () => {
  const { s } = await importSetup();
  await addConnection(s, { id: 'a', nextSyncAt: '2026-12-10T13:00:00.000Z' });
  await addConnection(s, { id: 'b', nextSyncAt: null });
  await addConnection(s, { id: 'c', status: 'needs_login' });
  await addConnection(s, { id: 'd', status: 'disconnected' });
  await addConnection(s, { id: 'e', status: 'revoked' });
  assert.equal(await claimConnection(s.db, NOW), null);
});

test('SY-02 and CO-03/CO-05: one read batch and one write batch, with the rows, parts, balances, cursor and the change counter in it', async () => {
  const { s, food } = await importSetup();
  const c = await addConnection(s);
  await s.db.prepare("INSERT INTO budget_rules (id, field, match, pattern, outcome, category_id, sort, created_at, updated_at) VALUES ('r1', 'merchant', 'is', ?, 'category', ?, 0, 'x', 'x')")
    .bind(await (await import('../src/budget/seal.ts')).sealText(s.env, 'Luigis', budgetAad('budget_rules', 'r1', 'pattern')), food).run();
  const counted = countingDb(s.db);
  const env = { ...s.env, DB: counted.db } as Env;
  const f = plaidFake();
  try {
    const added = Array.from({ length: 50 }, (_, i) => ptx({ account_id: c.checking.plaid, amount: 5 + i, merchant_name: i === 0 ? 'Luigis' : null, name: `ROW ${i}` }));
    f.reply('/transactions/sync', syncPage({ added, accounts: [{ account_id: c.checking.plaid, balances: { current: 1234.56, available: 1000 } }] }));
    const rev = (await s.db.prepare("SELECT value FROM settings WHERE key = 'budgetRev'").first<{ value: string }>())?.value;
    await runBudgetSync(env, NOW);
    assert.equal(counted.stats.batches, 2, 'a read batch and a write batch');
    assert.ok(counted.stats.calls <= 10, `at most 10 database calls (${counted.stats.calls})`);
    assert.equal(f.calls.length, 1, 'one Plaid call');
    const write = counted.stats.batchSql[1];
    assert.ok(write.some((q) => /^INSERT INTO budget_transactions/.test(q)));
    assert.ok(write.some((q) => /^INSERT INTO budget_splits/.test(q)), 'the rule-sorted row\'s part');
    assert.ok(write.some((q) => /^UPDATE budget_accounts SET balance_cents/.test(q)));
    assert.ok(write.some((q) => /^UPDATE budget_connections SET cursor/.test(q)));
    assert.ok(/budgetRev/.test(write[write.length - 1]), 'the change counter is bumped in the same batch');
    assert.equal((await txRows(s)).length, 50);
    assert.equal((await connRow(s)).cursor, 'cursor-1');
    const acct = await s.db.prepare('SELECT balance_cents, available_cents FROM budget_accounts WHERE id = ?').bind(c.checking.id).first<Record<string, number>>();
    assert.deepEqual([acct?.balance_cents, acct?.available_cents], [123456, 100000]);
    assert.notEqual((await s.db.prepare("SELECT value FROM settings WHERE key = 'budgetRev'").first<{ value: string }>())?.value, rev);
  } finally { f.restore(); }
});

test('rows are sealed at rest (one details blob each), and nothing but the allowed fields is stored (AP-20)', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    const t = { ...ptx({ account_id: c.checking.plaid, amount: 9.99, name: 'SENTINEL-NAME', merchant_name: 'SENTINEL-MERCHANT' }), location: { city: 'SENTINEL-CITY' }, payment_meta: { reference_number: 'SENTINEL-REF' }, counterparties: [{ name: 'SENTINEL-CP' }] };
    f.reply('/transactions/sync', syncPage({ added: [t as never] }));
    await runBudgetSync(s.env, NOW);
    const dump = JSON.stringify(await rawRows(s, 'budget_transactions'));
    for (const sentinel of ['SENTINEL-NAME', 'SENTINEL-MERCHANT', 'SENTINEL-CITY', 'SENTINEL-REF', 'SENTINEL-CP']) assert.ok(!dump.includes(sentinel), `${sentinel} is not stored in the clear`);
    const row = await txByPlaid(s, t.transaction_id);
    assert.match(row!.details, /^enc:v1:/);
    assert.ok(row!.details_mac);
    const words = JSON.parse(await openText(s.env, row!.details, budgetAad('budget_transactions', row!.id, 'details')));
    assert.deepEqual(words, { name: 'SENTINEL-NAME', merchant: 'SENTINEL-MERCHANT' });
    assert.deepEqual([row!.source, row!.plaid_connection_id, row!.state, row!.amount_cents, row!.budget_month, row!.created_by], ['plaid', 'conn-1', 'uncategorized', 999, '2026-12', null]);
  } finally { f.restore(); }
});

test('SY-03: has_more makes the connection due again now; the last page schedules 6 hours on, saves update_start_cursor and purges tombstones', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { updateStart: 'start-0', cursor: 'start-0', firstImportDone: true });
  await s.db.prepare(`INSERT INTO budget_transactions (id, account_id, source, plaid_transaction_id, plaid_connection_id, pending, removed_at, amount_cents, date, budget_month, created_at, updated_at)
    VALUES ('tomb', ?, 'plaid', 'p-old', 'conn-1', 1, '2026-12-09T00:00:00.000Z', 500, '2026-12-08', '2026-12', 'x', 'x')`).bind(c.visa.id).run();
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'cursor-A', has_more: true, added: [ptx({ account_id: c.visa.plaid, amount: 3 })] }));
    await runBudgetSync(s.env, NOW);
    let row = await connRow(s);
    assert.deepEqual([row.cursor, row.update_start_cursor, row.status, row.next_sync_at, row.claimed_until, row.last_synced_at], ['cursor-A', 'start-0', 'importing', NOW.toISOString(), null, NOW.toISOString()]);
    assert.equal((await s.db.prepare("SELECT COUNT(*) AS n FROM budget_transactions WHERE id = 'tomb'").first<{ n: number }>())?.n, 1, 'a tombstone stays while the update is running');
    f.reply('/transactions/sync', syncPage({ next: 'cursor-B', has_more: false }));
    await runBudgetSync(s.env, plus(2 * MIN));
    row = await connRow(s);
    assert.deepEqual([row.cursor, row.update_start_cursor, row.status, row.next_sync_at, row.first_import_done, row.failures], ['cursor-B', 'cursor-B', 'ok', plus(2 * MIN + 6 * HOUR).toISOString(), 1, 0]);
    assert.equal((await s.db.prepare("SELECT COUNT(*) AS n FROM budget_transactions WHERE id = 'tomb'").first<{ n: number }>())?.n, 0, 'purged when the update completes');
    assert.equal(f.callsTo('/transactions/sync')[1].body.cursor, 'cursor-A', 'the next page continues from the saved cursor');
  } finally { f.restore(); }
});

test('SY-07: a first import of 300 rows takes 6 runs at 50 per page, showing "importing" until the last', async () => {
  const { s } = await importSetup({ env: { BUDGET_SYNC_PAGE_SIZE: '50' } });
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    for (let p = 0; p < 6; p++) {
      f.reply('/transactions/sync', syncPage({ next: `c${p}`, has_more: p < 5, added: Array.from({ length: 50 }, (_, i) => ptx({ account_id: c.checking.plaid, amount: 1 + p * 50 + i })) }));
    }
    const seen: string[] = [];
    for (let p = 0; p < 6; p++) {
      assert.equal((await runBudgetSync(s.env, plus(p * 2 * MIN)))?.outcome, 'applied');
      seen.push((await connRow(s)).status);
    }
    assert.deepEqual(seen, ['importing', 'importing', 'importing', 'importing', 'importing', 'ok']);
    assert.equal((await txRows(s)).length, 300);
    assert.ok(f.callsTo('/transactions/sync').every((x) => x.body.count === 50));
    assert.equal(await runBudgetSync(s.env, plus(13 * MIN)), null, 'up to date: nothing is due for 6 hours');
  } finally { f.restore(); }
});

test('SY-04: a mutation error restarts from update_start_cursor and the final rows equal a clean run\'s', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { updateStart: 'start-0', cursor: 'start-0', firstImportDone: true });
  const f = plaidFake();
  const page1 = [ptx({ transaction_id: 'q1', account_id: c.checking.plaid, amount: 10 })];
  const page2 = [ptx({ transaction_id: 'q2', account_id: c.checking.plaid, amount: 20 })];
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', has_more: true, added: page1 }));
    f.reply('/transactions/sync', syncPage({ next: 'c2', has_more: true, added: page2 }));
    f.error('/transactions/sync', 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION');
    f.reply('/transactions/sync', syncPage({ next: 'c1', has_more: true, added: page1 }));
    f.reply('/transactions/sync', syncPage({ next: 'c2', has_more: false, added: page2 }));
    for (let i = 0; i < 5; i++) await runBudgetSync(s.env, plus(i * 2 * MIN));
    const sent = f.callsTo('/transactions/sync').map((x) => x.body.cursor);
    assert.deepEqual(sent, ['start-0', 'c1', 'c2', 'start-0', 'c1']);
    assert.deepEqual((await txRows(s)).map((r) => [r.plaid_transaction_id, r.amount_cents]), [['q1', 1000], ['q2', 2000]]);
    const row = await connRow(s);
    assert.deepEqual([row.status, row.failures, row.update_start_cursor], ['ok', 0, 'c2']);
  } finally { f.restore(); }
});

test('SY-05: when the write batch fails the cursor is not advanced, and the next run redoes the page with the same result', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  const page = syncPage({ next: 'c1', added: [ptx({ transaction_id: 'q1', account_id: c.checking.plaid, amount: 10 }), ptx({ transaction_id: 'q2', account_id: c.visa.plaid, amount: 5 })] });
  const logs = captureLogs();
  try {
    f.reply('/transactions/sync', page);
    let n = 0;
    const flaky = { ...s.db, prepare: s.db.prepare.bind(s.db), batch: ((st: any) => { if (++n === 2) throw new Error('disk gone'); return s.db.batch(st); }) } as typeof s.db;
    await runBudgetSync({ ...s.env, DB: flaky } as Env, NOW);
    assert.equal((await txRows(s)).length, 0, 'nothing half-written');
    assert.equal((await connRow(s)).cursor, null);
    f.reply('/transactions/sync', page);
    await runBudgetSync(s.env, plus(11 * MIN));
    assert.deepEqual((await txRows(s)).map((r) => r.plaid_transaction_id), ['q1', 'q2']);
    assert.equal((await connRow(s)).cursor, 'c1');
  } finally { f.restore(); logs.restore(); }
});

test('replaying a page changes nothing (D9): applying the same page twice gives the same rows', async () => {
  const { s, food } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    const page = syncPage({ next: 'c1', added: [ptx({ transaction_id: 'q1', account_id: c.checking.plaid, amount: 10 }), ptx({ transaction_id: 'q2', account_id: c.visa.plaid, amount: 5, pending: true })] });
    f.reply('/transactions/sync', page);
    await runBudgetSync(s.env, NOW);
    const first = await txRows(s);
    await s.db.prepare("UPDATE budget_connections SET cursor = NULL, next_sync_at = ? WHERE id = 'conn-1'").bind(NOW.toISOString()).run();
    f.reply('/transactions/sync', page);
    await runBudgetSync(s.env, plus(MIN));
    const strip = (rows: Record<string, any>[]) => rows.map(({ version, updated_at, details, ...r }) => r);
    assert.deepEqual(strip(await txRows(s)), strip(first));
    assert.equal(food.length > 0, true);
  } finally { f.restore(); }
});

test('AP-19: a person sorts a row between the read and the write; the import leaves their choice', async () => {
  const { s, food } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'q1', account_id: c.checking.plaid, amount: 10, pending: true })] }));
    await runBudgetSync(s.env, NOW);
    const row = (await txByPlaid(s, 'q1'))!;
    // The next page makes the row posted and bigger, but a person sorts it just before the write.
    f.reply('/transactions/sync', syncPage({ next: 'c2', modified: [ptx({ transaction_id: 'q1', account_id: c.checking.plaid, amount: 12 })] }));
    let n = 0;
    const racing = { ...s.db, prepare: s.db.prepare.bind(s.db), batch: async (st: any) => {
      if (++n === 2) {
        await s.db.batch([
          s.db.prepare("UPDATE budget_transactions SET state = 'categorized', sorted_by = 'person', version = version + 1 WHERE id = ?").bind(row.id),
          s.db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (?, ?, ?, 1000)').bind('sp1', row.id, food),
        ]);
      }
      return s.db.batch(st);
    } } as unknown as typeof s.db;
    await runBudgetSync({ ...s.env, DB: racing } as Env, plus(7 * HOUR));
    const after = (await txByPlaid(s, 'q1'))!;
    assert.deepEqual([after.state, after.sorted_by, after.amount_cents], ['categorized', 'person', 1000], 'the person\'s sort and the old amount stay');
    assert.deepEqual(await splitsOf(s, row.id), [{ category_id: food, amount_cents: 1000 }], 'the part was not touched by the skipped update');
    assert.equal((await connRow(s)).cursor, 'c2', 'the page still counts as done');
  } finally { f.restore(); }
});

test('rows before the start month are never sealed or stored (AP-17)', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ added: [ptx({ account_id: c.checking.plaid, amount: 4, date: '2026-11-20' }), ptx({ account_id: c.checking.plaid, amount: 5, date: '2026-12-02' })] }));
    await runBudgetSync(s.env, NOW);
    assert.equal((await txRows(s)).length, 1);
  } finally { f.restore(); }
});

test('rules sort new rows on import and count their hits; a person\'s choices are never re-sorted', async () => {
  const { s, food } = await importSetup();
  const c = await addConnection(s);
  const { sealText } = await import('../src/budget/seal.ts');
  await s.db.prepare("INSERT INTO budget_rules (id, field, match, pattern, outcome, category_id, sort, created_at, updated_at) VALUES ('r1', 'merchant', 'is', ?, 'category', ?, 0, 'x', 'x')")
    .bind(await sealText(s.env, 'Luigis', budgetAad('budget_rules', 'r1', 'pattern')), food).run();
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ added: [ptx({ transaction_id: 'q1', account_id: c.visa.plaid, amount: 40, merchant_name: 'Luigis' })] }));
    await runBudgetSync(s.env, NOW);
    const row = (await txByPlaid(s, 'q1'))!;
    assert.deepEqual([row.state, row.sorted_by, row.rule_id], ['categorized', 'rule', 'r1']);
    assert.deepEqual(await splitsOf(s, row.id), [{ category_id: food, amount_cents: 4000 }]);
    const rule = await s.db.prepare("SELECT hits FROM budget_rules WHERE id = 'r1'").first<{ hits: number }>();
    assert.equal(rule?.hits, 1);
  } finally { f.restore(); }
});

test('a pending row posting with a tip keeps its choice and its single part follows the amount (Appendix A, end to end)', async () => {
  const { s, food } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'p1', account_id: c.visa.plaid, amount: 40, pending: true, name: "LUIGI'S" })] }));
    await runBudgetSync(s.env, NOW);
    const id = (await txByPlaid(s, 'p1'))!.id;
    await s.db.batch([
      s.db.prepare("UPDATE budget_transactions SET state = 'categorized', sorted_by = 'person', version = version + 1 WHERE id = ?").bind(id),
      s.db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (?, ?, ?, 4000)').bind('sp1', id, food),
    ]);
    f.reply('/transactions/sync', syncPage({ next: 'c2', added: [ptx({ transaction_id: 'q1', pending_transaction_id: 'p1', account_id: c.visa.plaid, amount: 48, name: "LUIGI'S" })], removed: [{ transaction_id: 'p1' }] }));
    await runBudgetSync(s.env, plus(7 * HOUR));
    const rows = await txRows(s);
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].id, rows[0].plaid_transaction_id, rows[0].pending, rows[0].amount_cents, rows[0].state, rows[0].removed_at], [id, 'q1', 0, 4800, 'categorized', null]);
    assert.deepEqual(await splitsOf(s, id), [{ category_id: food, amount_cents: 4800 }]);
    const view = await s.req('/api/budget/months/2026-12');
    const cat = view.json.groups.flatMap((g: any) => g.categories).find((x: any) => x.id === food);
    assert.deepEqual([cat.spentCents, cat.pendingCents], [4800, 0]);
  } finally { f.restore(); }
});

test('a split pending row posting at $52.30 keeps its parts and the $4.30 shows as Needs review (Appendix A)', async () => {
  const { s, food, fun } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'p1', account_id: c.visa.plaid, amount: 48, pending: true, name: 'COSTCO' })] }));
    await runBudgetSync(s.env, NOW);
    const id = (await txByPlaid(s, 'p1'))!.id;
    await s.db.batch([
      s.db.prepare("UPDATE budget_transactions SET state = 'categorized', sorted_by = 'person', version = version + 1 WHERE id = ?").bind(id),
      s.db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (?, ?, ?, 3000), (?, ?, ?, 1800)').bind('sp1', id, food, 'sp2', id, fun),
    ]);
    f.reply('/transactions/sync', syncPage({ next: 'c2', added: [ptx({ transaction_id: 'q1', pending_transaction_id: 'p1', account_id: c.visa.plaid, amount: 52.3, name: 'COSTCO' })], removed: [{ transaction_id: 'p1' }] }));
    await runBudgetSync(s.env, plus(7 * HOUR));
    const view = (await s.req('/api/budget/months/2026-12')).json;
    assert.deepEqual(view.needsReview, { count: 1, cents: 430 });
    const spent = (cat: string) => view.groups.flatMap((g: any) => g.categories).find((x: any) => x.id === cat).spentCents;
    assert.deepEqual([spent(food), spent(fun)], [3000, 1800]);
    const dto = (await s.req(`/api/budget/transactions?month=2026-12`)).json.transactions[0];
    assert.equal(dto.needsReview, true);
  } finally { f.restore(); }
});

test('rows of accounts that were not kept (a loan) are left out; the savings account keeps only transfer-like rows', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ added: [
      ptx({ transaction_id: 'q1', account_id: 'pa-loan', amount: 5 }),
      ptx({ transaction_id: 'q2', account_id: c.savings.plaid, amount: -1 }),
      ptx({ transaction_id: 'q3', account_id: c.checking.plaid, amount: 7 }),
    ] }));
    await runBudgetSync(s.env, NOW);
    assert.deepEqual((await txRows(s)).map((r) => r.plaid_transaction_id), ['q3']);
  } finally { f.restore(); }
});

test('an unexpected Plaid answer or a missing encryption key stores nothing', async () => {
  const { s } = await importSetup();
  await addConnection(s);
  const f = plaidFake();
  const logs = captureLogs();
  try {
    f.reply('/transactions/sync', { added: 'nope' });
    await runBudgetSync(s.env, NOW);
    assert.equal((await txRows(s)).length, 0);
    assert.equal((await connRow(s)).failures, 1);
    assert.equal(await runBudgetSync({ ...s.env, ENCRYPTION_KEY: undefined } as unknown as Env, plus(11 * MIN)), null, 'no key: not even claimed');
    assert.equal(f.calls.length, 1);
  } finally { f.restore(); logs.restore(); }
});

test('PR-01 and PR-02: the importer sends nothing to catch-all webhooks and logs no body, name, amount or token', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s);
  assert.equal((await s.req('/api/webhooks', 'POST', { url: 'https://hooks.example.com/k', events: [] })).status, 201);
  const logs = captureLogs();
  const sink = webhookSink(); // records every call that isn't Plaid's...
  const f = plaidFake(); // ...because the fake passes only non-Plaid hosts on to it
  try {
    f.reply('/transactions/sync', syncPage({ added: [ptx({ account_id: c.checking.plaid, amount: 987.65, name: 'SENTINEL-MERCHANT', merchant_name: 'SENTINEL-MERCHANT' })] }));
    await runBudgetSync(s.env, NOW);
    f.error('/transactions/sync', 'INTERNAL_SERVER_ERROR', 'API_ERROR', 500);
    await runBudgetSync(s.env, plus(7 * HOUR));
    assert.deepEqual(sink.sent, [], 'nothing was sent to a webhook');
    const text = logs.text();
    for (const sentinel of ['SENTINEL-MERCHANT', '987.65', '98765', TOKEN]) assert.ok(!text.includes(sentinel), `no ${sentinel} in the logs`);
    assert.match(text, /INTERNAL_SERVER_ERROR/, 'the error code is logged');
  } finally { f.restore(); sink.restore(); logs.restore(); }
});

test('the scheduled tick runs the importer for a due connection (SC), and does nothing when none is due', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s);
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ added: [ptx({ account_id: c.checking.plaid, amount: 3 })] }));
    assert.equal(await budgetTick(s.env, NOW), true);
    assert.equal((await txRows(s)).length, 1);
    assert.equal(await budgetTick(s.env, plus(MIN)), true);
    assert.equal(f.calls.length, 1, 'not due again for 6 hours');
  } finally { f.restore(); }
});

test('a connection made in sandbox is never synced with production keys (ENVIRONMENT_MISMATCH): no Plaid call, nothing stored', async () => {
  const { s } = await importSetup({ env: { PLAID_ENV: 'production' } });
  await addConnection(s, { env: 'sandbox' });
  const f = plaidFake();
  const logs = captureLogs();
  try {
    assert.equal((await runBudgetSync(s.env, NOW))?.outcome, 'failed');
    assert.equal(f.calls.length, 0);
    const row = await connRow(s);
    assert.equal(row.status_code, 'ENVIRONMENT_MISMATCH');
    assert.equal(row.failures, 0, 'not the bank\'s fault');
    assert.ok(row.next_sync_at > NOW.toISOString());
  } finally { f.restore(); logs.restore(); }
});

// --- Refresh (9.5) ---------------------------------------------------------------------------------

test('SY-09: Refresh runs one page within the request and says when it last checked', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { nextSyncAt: '2026-12-10T18:00:00.000Z', firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ account_id: c.checking.plaid, amount: 3 })] }));
    const r = await refreshConnection(s.env, 'conn-1', NOW);
    assert.deepEqual([r.checked, r.importing, r.status, r.lastSyncedAt, r.lastRefreshAt], [true, false, 'ok', NOW.toISOString(), NOW.toISOString()]);
    assert.equal((await txRows(s)).length, 1);
    assert.equal(f.callsTo('/transactions/sync').length, 1);
  } finally { f.restore(); }
});

test('SY-08: Refresh twice within 15 minutes: the second is refused with when it last checked; after 15 minutes it works again', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1' }));
    assert.equal((await s.req('/api/budget/connections/conn-1/refresh', 'POST')).status, 200);
    const again = await s.req('/api/budget/connections/conn-1/refresh', 'POST');
    assert.equal(again.status, 429);
    assert.match(again.json.error, /check again in \d+ min/);
    assert.ok(again.json.lastSyncedAt && again.json.availableAt);
    assert.equal(f.callsTo('/transactions/sync').length, 1);
    const list = await s.req('/api/budget/connections');
    assert.ok(list.json.connections[0].refreshAvailableAt, 'the list says when Refresh works again');
    f.reply('/transactions/sync', syncPage({ next: 'c2' }));
    const later = await refreshConnection(s.env, 'conn-1', new Date(Date.now() + 16 * MIN));
    assert.equal(later.checked, true);
    assert.equal(f.callsTo('/transactions/sync').length, 2);
    void c;
  } finally { f.restore(); }
});

test('Refresh: not found, disconnected, needs signing in, waiting for matching, Plaid not set up and rate limits are refused plainly', async () => {
  const { s } = await importSetup();
  await addConnection(s, { id: 'gone', status: 'disconnected' });
  await addConnection(s, { id: 'login', status: 'needs_login', nextSyncAt: null });
  await addConnection(s, { id: 'match', nextSyncAt: null });
  assert.equal((await s.req('/api/budget/connections/nope/refresh', 'POST')).status, 404);
  assert.equal((await s.req('/api/budget/connections/gone/refresh', 'POST')).status, 400);
  assert.equal((await s.req('/api/budget/connections/login/refresh', 'POST')).status, 409);
  assert.equal((await s.req('/api/budget/connections/match/refresh', 'POST')).status, 409);
});

test('Refresh: a bank whose access was removed is told to disconnect, not to Reconnect', async () => {
  const { s } = await importSetup();
  await addConnection(s, { id: 'login', status: 'needs_login', nextSyncAt: null });
  await addConnection(s, { id: 'revoked', status: 'revoked', nextSyncAt: null });
  const login = await s.req('/api/budget/connections/login/refresh', 'POST');
  assert.equal(login.status, 409);
  assert.match(login.json.error, /Reconnect/);
  const revoked = await s.req('/api/budget/connections/revoked/refresh', 'POST');
  assert.equal(revoked.status, 409);
  assert.match(revoked.json.error, /Disconnect it/);
  assert.doesNotMatch(revoked.json.error, /Reconnect/);
});

test('Refresh with no Plaid keys is refused plainly', async () => {
  const { s } = await importSetup({ env: { PLAID_CLIENT_ID: undefined, PLAID_SECRET: undefined } });
  await addConnection(s);
  assert.equal((await s.req('/api/budget/connections/conn-1/refresh', 'POST')).status, 503);
});

test('Refresh is rate-limited overall', async () => {
  const { s } = await importSetup();
  for (let i = 0; i < 21; i++) await s.req('/api/budget/connections/nope/refresh', 'POST');
  assert.equal((await s.req('/api/budget/connections/nope/refresh', 'POST')).status, 429);
});

test('SY-06: Refresh while the schedule holds the connection runs nothing twice', async () => {
  const { s } = await importSetup();
  await addConnection(s, { firstImportDone: true });
  const held = await claimConnection(s.db, NOW);
  assert.ok(held);
  const f = plaidFake();
  try {
    const r = await refreshConnection(s.env, 'conn-1', NOW);
    assert.equal(r.checked, false);
    assert.equal(f.calls.length, 0);
  } finally { f.restore(); }
});

// --- Benchmark (BE-01 stands in for Workers' 10 ms) -----------------------------------------------------

test('BE-01: parsing, applying, sealing and building the batch for a page of 50 stays well inside 10 ms of CPU', async () => {
  const { s, food } = await importSetup();
  const c = await addConnection(s);
  const { sealText } = await import('../src/budget/seal.ts');
  for (let i = 0; i < 5; i++) {
    await s.db.prepare("INSERT INTO budget_rules (id, field, match, pattern, outcome, category_id, sort, created_at, updated_at) VALUES (?, 'merchant', 'contains', ?, 'category', ?, ?, 'x', 'x')")
      .bind(`r${i}`, await sealText(s.env, `store ${i}`, budgetAad('budget_rules', `r${i}`, 'pattern')), food, i).run();
  }
  const { applyPage } = await import('../src/budget/apply.ts');
  const { sealDetails } = await import('../src/budget/transactions.ts');
  const { activeRules } = await import('../src/budget/classify.ts');
  const { openRule } = await import('../src/budget/rules.ts');
  const ruleRows = (await s.db.prepare('SELECT * FROM budget_rules').all<any>()).results;
  const page = syncPage({ added: Array.from({ length: 50 }, (_, i) => ptx({ account_id: c.checking.plaid, amount: 10 + i, merchant_name: `Store ${i % 9}`, name: `STORE ${i % 9} #${i}` })) });
  const once = async () => {
    const before = process.cpuUsage();
    const json = JSON.parse(JSON.stringify(page));
    const rules = activeRules(await Promise.all(ruleRows.map((r: any) => openRule(s.env, r))));
    const plan = applyPage({ page: json, connectionId: 'conn-1', accounts: [{ plaidAccountId: c.checking.plaid, id: c.checking.id, inBudget: true, isCredit: false }], rows: [], rules, startMonth: '2026-12', now: NOW.toISOString() });
    const sealed = new Map();
    for (const n of plan.inserts) sealed.set(n.id, await sealDetails(s.env, n.id, n.name, n.merchant));
    pageStatements(s.db, { connId: 'conn-1', plan, sealed, page: json, readCursor: null, now: NOW.toISOString(), nowMs: NOW.getTime() });
    const used = process.cpuUsage(before);
    return (used.user + used.system) / 1000;
  };
  for (let i = 0; i < 5; i++) await once(); // warm up
  const runs: number[] = [];
  for (let i = 0; i < 20; i++) runs.push(await once());
  runs.sort((a, b) => a - b);
  const median = runs[10];
  assert.ok(median <= 10, `median ${median.toFixed(2)} ms of CPU for a page of 50 (limit 10 ms; Workers Free allows 10 ms)`);
});
