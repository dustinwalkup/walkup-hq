// Task 11.4 (test plan CO-04, and the housekeeping on the Budget schedule): a typical month stays far below D1's free daily
// limits, and what has run out (bank-connection attempts, Budget sessions, old tombstones) is purged on the schedule.
// The month-view costs (CO-01, CO-02) are in budget-plan.test.ts and the import page costs (CO-03, CO-05) in budget-sync.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetTick } from '../src/budget/tick.ts';
import { purgeBudget, purgeDue } from '../src/budget/purge.ts';
import { countingDb, plaidFake, rawRows } from './budget-helpers.ts';
import { addConnection, importSetup, ptx, syncPage } from './budget-import-helpers.ts';
import type { Env } from '../src/env.ts';

const MIN = 60_000;
const D1_FREE_WRITES_PER_DAY = 100_000;
const D1_FREE_READS_PER_DAY = 5_000_000;

test('CO-04: a typical month (4 connections, 300 transactions, 6-hour checks) writes and reads a tiny fraction of D1\'s free daily limits', async () => {
  const { s } = await importSetup();
  const start = new Date('2026-12-10T00:00:00.000Z');
  const conns = [];
  for (let i = 1; i <= 4; i++) conns.push(await addConnection(s, { id: `conn-${i}`, firstImportDone: true, status: 'ok', cursor: 'c0', updateStart: 'c0', nextSyncAt: new Date(start.getTime() + i * MIN).toISOString() }));
  const counted = countingDb(s.db);
  const env = { ...s.env, DB: counted.db } as Env;
  const f = plaidFake();
  const changes = async () => Number((await s.db.prepare('SELECT total_changes() AS n').first<{ n: number }>())!.n);
  try {
    // 300 transactions a month is 10 a day: three of the day's syncs bring a few, the rest nothing.
    for (let n = 0; n < 24; n++) {
      const c = conns[n % 4];
      const added = n % 8 === 1 ? Array.from({ length: 4 }, (_, i) => ptx({ account_id: c.checking.plaid, amount: 5 + i, date: '2026-12-10', name: `ROW ${n}-${i}` })) : n % 8 === 5 ? [ptx({ account_id: c.visa.plaid, amount: 9, date: '2026-12-10', name: `ROW ${n}` })] : [];
      f.reply('/transactions/sync', syncPage({ next: `c${n + 1}`, added }));
    }
    const before = await changes();
    let syncs = 0;
    for (let tick = 0; tick < 720; tick++) { // every 2 minutes for a day
      const before = counted.stats.batches;
      await budgetTick(env, new Date(start.getTime() + tick * 2 * MIN));
      if (counted.stats.batches > before) syncs++;
    }
    const written = (await changes()) - before;
    const calls = counted.stats.calls + counted.stats.batches;
    assert.ok(syncs >= 14 && syncs <= 20, `4 connections checked every 6 hours: about 16 syncs a day (${syncs})`);
    assert.ok(f.callsTo('/transactions/sync').length <= 20, 'a handful of Plaid calls a day');
    // D1 counts each index entry too: allow 5 times the rows changed.
    assert.ok(written * 5 <= 2_000, `rows written a day: about ${written * 5}, limit 2,000 (D1 allows ${D1_FREE_WRITES_PER_DAY})`);
    // An idle tick is two small indexed reads; a sync reads its page's rows (at most ~50 rows x 3 tables) and the rules and categories.
    const idleTicks = 720 - syncs;
    const readsBound = idleTicks * (1 + conns.length) + syncs * (50 * 3 + 100);
    assert.ok(readsBound <= 50_000, `rows read a day: at most ${readsBound}, limit 50,000 (D1 allows ${D1_FREE_READS_PER_DAY})`);
    assert.ok(calls <= 3_000, `database calls a day: ${calls}`);
    // An idle tick never touches the transactions: that is what keeps its cost flat as the history grows.
    const idle = counted.stats.sql.filter((q) => !/budget_(transactions|splits)/.test(q));
    assert.ok(idle.length > 1_000);
    assert.equal(counted.stats.sql.filter((q) => /budget_(transactions|splits)/.test(q)).length, 0, 'no single-statement read of the transactions outside a sync batch');
    const rows = (await rawRows(s, 'budget_transactions')).length; // some pages name another bank's account, so a few rows are skipped
    assert.ok(rows >= 5 && rows <= 15, `about 10 transactions came in (${rows})`);
  } finally { f.restore(); }
});

// --- Housekeeping ------------------------------------------------------------------------------------------------------

const NOW = new Date('2026-12-10T03:00:30.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;

async function seedOld(s: Awaited<ReturnType<typeof importSetup>>['s']) {
  const c = await addConnection(s, { status: 'disconnected', nextSyncAt: null });
  await s.db.batch([
    s.db.prepare("INSERT INTO budget_link_sessions (id, purpose, status, expires_at, created_at) VALUES ('ls-expired', 'new', 'waiting', ?, ?), ('ls-live', 'new', 'waiting', ?, ?), ('ls-match-new', 'new', 'needs_match', ?, ?), ('ls-match-old', 'new', 'needs_match', ?, ?)")
      .bind(ago(DAY), ago(DAY + 1000), new Date(NOW.getTime() + DAY).toISOString(), ago(1000), ago(2 * DAY), ago(3 * DAY), ago(9 * DAY), ago(10 * DAY)),
    s.db.prepare("INSERT INTO budget_sessions (id, token_hash, key_id, method, created_at, last_used_at) VALUES ('bs-old', 'h1', 'k', 'pin', ?, ?), ('bs-new', 'h2', 'k', 'pin', ?, ?)").bind(ago(2 * DAY), ago(2 * DAY), ago(60_000), ago(60_000)),
    s.db.prepare(`INSERT INTO budget_transactions (id, account_id, source, plaid_transaction_id, plaid_connection_id, pending, removed_at, amount_cents, date, budget_month, created_at, updated_at)
      VALUES ('tomb-old', ?, 'plaid', 'p-old', 'conn-1', 1, ?, 500, '2026-11-30', '2026-11', 'x', 'x'), ('tomb-new', ?, 'plaid', 'p-new', 'conn-1', 1, ?, 500, '2026-12-08', '2026-12', 'x', 'x'),
        ('row-live', ?, 'plaid', 'p-live', 'conn-1', 0, NULL, 700, '2026-12-08', '2026-12', 'x', 'x')`).bind(c.visa.id, ago(8 * DAY), c.visa.id, ago(DAY), c.visa.id),
  ]);
}
const ids = async (s: Awaited<ReturnType<typeof importSetup>>['s'], table: string) => (await rawRows(s, table)).map((r) => String(r.id)).sort();

test('housekeeping: expired bank-connection attempts, old Budget sessions and old tombstones go; everything live stays', async () => {
  const { s } = await importSetup();
  await seedOld(s);
  await purgeBudget(s.db, NOW);
  assert.deepEqual(await ids(s, 'budget_link_sessions'), ['ls-live', 'ls-match-new'], 'a waiting-for-matches attempt is kept for 7 days');
  assert.deepEqual(await ids(s, 'budget_sessions'), ['bs-new']);
  assert.deepEqual(await ids(s, 'budget_transactions'), ['row-live', 'tomb-new']);
});

test('housekeeping runs from the Budget tick in the first minutes of every 6th hour, before the import, and a failure never stops the import', async () => {
  const { s } = await importSetup();
  await seedOld(s);
  const order: string[] = [];
  assert.equal(purgeDue(new Date('2026-12-10T03:00:00Z')), true);
  assert.equal(purgeDue(new Date('2026-12-10T03:01:59Z')), true);
  assert.equal(purgeDue(new Date('2026-12-10T03:02:00Z')), false);
  assert.equal(purgeDue(new Date('2026-12-10T12:00:00Z')), false);
  assert.equal(purgeDue(new Date('2026-12-10T09:00:00Z')), true);
  // Not due: nothing is purged.
  await budgetTick(s.env, new Date('2026-12-10T12:00:00Z'), async () => { order.push('run'); });
  assert.equal((await rawRows(s, 'budget_sessions')).length, 2);
  // Due: purged, then the import runs.
  await budgetTick(s.env, NOW, async () => { order.push(`run after purge: ${(await rawRows(s, 'budget_sessions')).length} sessions left`); });
  assert.deepEqual(order, ['run', 'run after purge: 1 sessions left']);
  // A failing purge is logged by name only and the import still runs.
  const broken = { ...s.env, DB: { ...s.db, prepare: (q: string) => { if (/DELETE FROM budget_sessions/.test(q)) throw new Error('SENTINEL-DB-DETAIL'); return s.db.prepare(q); }, batch: s.db.batch.bind(s.db) } } as unknown as Env;
  let ran = false;
  const { captureLogs } = await import('./budget-helpers.ts');
  const logs = captureLogs();
  try { await budgetTick(broken, NOW, async () => { ran = true; }); } finally { logs.restore(); }
  assert.equal(ran, true);
  assert.equal(logs.text().includes('SENTINEL-DB-DETAIL'), false);
});
