// Release exit audit (test plan SW-01, SW-03, BE-02): the switch is off for a new family, turning it off keeps the data and
// stops the importer, and (gated) the month view of 1,000 transactions answers quickly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetTick } from '../src/budget/tick.ts';
import { rawRows, seedMonth, setupBudget } from './budget-helpers.ts';

test('SW-01: a new family has Budget off', async () => {
  const s = await setupBudget({ off: true });
  assert.equal((await s.req('/api/settings')).json.features.budget, false);
  assert.equal((await s.req('/api/budget/settings')).status, 404);
});

test('SW-03: switching Budget on and then off keeps the data and the importer stops', async () => {
  const s = await setupBudget({ plaid: true });
  await seedMonth(s, 4);
  let ran = 0;
  assert.equal(await budgetTick(s.env, new Date('2026-12-10T12:00:00Z'), async () => { ran++; }), true);
  const flip = (on: boolean) => s.db.prepare("UPDATE settings SET value = ? WHERE key = 'features'").bind(JSON.stringify({ budget: on })).run();
  await flip(false);
  assert.equal(await budgetTick(s.env, new Date('2026-12-10T12:02:00Z'), async () => { ran++; }), false);
  assert.equal(ran, 1);
  assert.equal((await rawRows(s, 'budget_transactions')).length, 4, 'nothing was deleted');
  await flip(true);
  assert.equal((await s.req('/api/budget/months/2026-12')).status, 200);
});

test('BE-02: the month view of 1,000 transactions takes at most 50 ms of server time', { skip: process.env.BUDGET_BENCH !== '1' && 'set BUDGET_BENCH=1 to run the benchmark' }, async () => {
  const s = await setupBudget();
  await s.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetStartMonth', '2026-12')").run();
  await seedMonth(s, 1000);
  await s.req('/api/budget/months/2026-12'); // warm up
  const times: number[] = [];
  for (let i = 0; i < 15; i++) { const t = performance.now(); await s.req('/api/budget/months/2026-12'); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  assert.ok(times[7] <= 50, `median ${times[7].toFixed(1)} ms`);
});
