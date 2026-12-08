// Task 7.2: the Budget schedule (test plan 5.9 SC-01 to SC-04): which tick each cron runs, and that
// nothing runs while Budget is off or Plaid has no keys.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET_CRON, BUDGET_INTERVAL_MS, budgetTick, cronTarget, startBudgetLoop } from '../src/budget/tick.ts';
import { createKinwall } from '../src/entry.ts';
import { countingDb, plaidFake, setupBudget } from './budget-helpers.ts';

const NOW = new Date('2026-12-07T12:00:00Z');

test('SC-01: the Budget cron runs the Budget tick; Kinwall\'s cron (or none) runs Kinwall\'s', () => {
  assert.equal(BUDGET_CRON, '*/2 * * * *');
  assert.equal(cronTarget('*/2 * * * *'), 'budget');
  assert.equal(cronTarget('*/5 * * * *'), 'main');
  assert.equal(cronTarget(undefined), 'main');
  assert.equal(cronTarget(''), 'main');
});

test('SC-01: wrangler.toml lists both crons', async () => {
  const toml = await import('node:fs').then((fs) => fs.readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8'));
  assert.match(toml, /crons = \["\*\/5 \* \* \* \*", "\*\/2 \* \* \* \*"\]/);
  assert.match(toml, /^name = "walkup-hq"/m, 'the fork\'s Worker name stays');
  assert.match(toml, /database_name = "kinwall"/);
});

test('the tick runs the importer when Budget is on and Plaid is set up', async () => {
  const s = await setupBudget({ plaid: true });
  const seen: Date[] = [];
  assert.equal(await budgetTick(s.env, NOW, async (_env, now) => { seen.push(now); }), true);
  assert.deepEqual(seen, [NOW]);
});

test('SC-02: Budget off, the tick reads the switch and does nothing else', async () => {
  const s = await setupBudget({ plaid: true, off: true });
  const counted = countingDb(s.db);
  const f = plaidFake();
  try {
    let ran = 0;
    assert.equal(await budgetTick({ ...s.env, DB: counted.db }, NOW, async () => { ran++; }), false);
    assert.equal(ran, 0);
    assert.equal(counted.stats.calls, 1, 'one read: the switch');
    assert.equal(counted.stats.batches, 0);
    assert.equal(f.calls.length, 0, 'no call to Plaid');
  } finally { f.restore(); }
});

test('SC-04: no Plaid keys, the tick does nothing and /settings says unavailable', async () => {
  const s = await setupBudget();
  let ran = 0;
  assert.equal(await budgetTick(s.env, NOW, async () => { ran++; }), false);
  assert.equal(ran, 0);
  const r = await s.req('/api/budget/settings');
  assert.equal(r.json.plaidConfigured, false);
  // An unknown PLAID_ENV counts as not set up, too.
  const odd = await setupBudget({ plaid: true, env: { PLAID_ENV: 'staging' } });
  assert.equal(await budgetTick(odd.env, NOW, async () => { ran++; }), false);
  assert.equal((await odd.req('/api/budget/settings')).json.plaidConfigured, false);
});

test('/settings reads the connection limit and Plaid keys from the typed env', async () => {
  const s = await setupBudget({ plaid: true, env: { BUDGET_CONNECTION_LIMIT: '4' } });
  const r = await s.req('/api/budget/settings');
  assert.deepEqual([r.json.connectionLimit, r.json.plaidConfigured], [4, true]);
});

test('entry: budgetTick() and cron() answer without throwing', async () => {
  const s = await setupBudget({ plaid: true });
  const k = createKinwall(s.env);
  // A host's alarm (a Durable Object per family) must never be failed for Budget: errors are logged by name.
  await k.budgetTick(NOW);
  await k.cron('*/2 * * * *', NOW);
});

test('SC-03: Node runs the same tick on a 60 s interval and keeps going after a failure', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    let runs = 0;
    const stop = startBudgetLoop(async () => { runs++; if (runs === 1) throw new Error('SENTINEL boom'); });
    assert.equal(BUDGET_INTERVAL_MS, 60_000);
    mock.timers.tick(59_999);
    assert.equal(runs, 0);
    mock.timers.tick(1);
    assert.equal(runs, 1);
    mock.timers.tick(60_000);
    assert.equal(runs, 2);
    stop();
    mock.timers.tick(120_000);
    assert.equal(runs, 2);
  } finally { mock.timers.reset(); }
});
