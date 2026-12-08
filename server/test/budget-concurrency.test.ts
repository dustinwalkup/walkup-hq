// Task 11.4 (test plan CC-03): every Budget write moves the change counter exactly once, in the same database batch as the write.
// CC-01, CC-02 and CC-04 live next to the things they change (budget-transactions, budget-rules-api, budget-plan).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.ts';
import { runBudgetSync } from '../src/budget/sync.ts';
import { readRev } from '../src/budget/db.ts';
import type { Env } from '../src/env.ts';
import { ADMIN, countingDb, plaidFake, setupBudget, txn } from './budget-helpers.ts';
import { NOW, addConnection, importSetup, ptx, syncPage, txByPlaid } from './budget-import-helpers.ts';

test('CC-03: a first setup moves the change counter once, in the batch that writes the groups', async () => {
  const s = await setupBudget();
  const counted = countingDb(s.db);
  const app = createApp();
  const res = await app.request('/api/budget/setup', { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ starter: true }) }, { ...s.env, DB: counted.db } as Env, s.ctx);
  assert.equal(res.status, 201);
  assert.equal(await readRev(s.db), 1);
  const bumps = counted.stats.batchSql.filter((b) => b.some((q) => /budgetRev/.test(q)));
  assert.equal(bumps.length, 1, 'one batch bumps it');
  assert.ok(bumps[0].some((q) => /INSERT INTO budget_groups/.test(q)), 'the same batch writes the groups');
  assert.equal(counted.stats.sql.some((q) => /budgetRev/.test(q)), false, 'never as a call of its own');
});

test('CC-03: every kind of Budget write (plan, groups, categories, transactions, rules, accounts, banks) moves the counter exactly once, in its own batch', async () => {
  const { s, food, fun } = await importSetup();
  const conn = await addConnection(s, { firstImportDone: true, nextSyncAt: null, status: 'ok' });
  await s.db.prepare("UPDATE settings SET value = '2020-01' WHERE key = 'budgetStartMonth'").run();
  const counted = countingDb(s.db);
  const app = createApp();
  const env = { ...s.env, DB: counted.db } as Env;
  const f = plaidFake();
  const seen: string[] = [];

  /** One write: the counter goes up by exactly 1, one batch holds the bump, and nothing else writes it. */
  const write = async (what: string, path: string, method: string, body?: unknown) => {
    counted.reset();
    const before = await readRev(s.db);
    const res = await app.request(path, { method, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, env, s.ctx);
    const text = await res.text();
    assert.ok(res.status < 300, `${what}: ${res.status} ${text}`);
    assert.equal(await readRev(s.db), before + 1, `${what}: the counter moves exactly once`);
    const bumps = counted.stats.batchSql.filter((b) => b.some((q) => /budgetRev/.test(q)));
    assert.equal(bumps.length, 1, `${what}: exactly one batch bumps it`);
    assert.ok(bumps[0].length > 1, `${what}: and that batch holds the write too`);
    assert.equal(counted.stats.sql.some((q) => /budgetRev/.test(q)), false, `${what}: never a call of its own`);
    seen.push(what);
    return (text ? JSON.parse(text) : null) as any;
  };

  try {
    await write('start month', '/api/budget/settings', 'PATCH', { startMonth: '2026-11' });
    await write('start a month', '/api/budget/months/2026-12/start', 'POST', {});
    await write('first plan', `/api/budget/months/2026-12/plans/${food}`, 'PUT', { plannedCents: 40000 });
    await write('change a plan', `/api/budget/months/2026-12/plans/${food}`, 'PUT', { plannedCents: 50000, version: 1 });
    const group = await write('add a group', '/api/budget/groups', 'POST', { name: 'Pets', kind: 'spending' });
    await write('edit a group', `/api/budget/groups/${group.id}`, 'PATCH', { name: 'Pets and more', version: 1 });
    const cat = await write('add a category', '/api/budget/categories', 'POST', { groupId: group.id, name: 'Vet' });
    await write('edit a category', `/api/budget/categories/${cat.id}`, 'PATCH', { name: 'Vet bills', version: 1 });
    await write('delete a category', `/api/budget/categories/${cat.id}`, 'DELETE');
    await write('delete a group', `/api/budget/groups/${group.id}`, 'DELETE');

    const row = await write('add a transaction', '/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: 1250, name: 'Costco run', merchant: 'Costco' });
    await write('sort it and make a rule', `/api/budget/transactions/${row.id}`, 'PATCH', { version: 1, splits: [{ categoryId: food, amountCents: 1250 }], makeRule: true });
    const rules = (await s.req('/api/budget/rules')).json.rules as any[];
    assert.equal(rules.length, 1, 'the rule came from the sort');
    const rule = await write('add a rule', '/api/budget/rules', 'POST', { field: 'merchant', match: 'contains', pattern: 'shell', outcome: 'category', categoryId: fun });
    await write('edit a rule', `/api/budget/rules/${rule.id}`, 'PATCH', { version: 1, enabled: false });
    await write('reorder rules', '/api/budget/rules/order', 'PUT', { ids: [rule.id, rules[0].id] });
    await txn(s, { amountCents: 900, merchant: 'Costco' });
    await write('apply a rule', `/api/budget/rules/${rules[0].id}/apply`, 'POST');
    await write('delete a rule', `/api/budget/rules/${rule.id}`, 'DELETE');
    await write('delete a transaction', `/api/budget/transactions/${row.id}`, 'DELETE');
    await write('budget account on or off', `/api/budget/accounts/${conn.checking.id}`, 'PATCH', { inBudget: false, version: 1 });

    // A matched pair to undo.
    await s.db.prepare("UPDATE budget_connections SET next_sync_at = '2026-12-10T11:00:00.000Z' WHERE id = 'conn-1'").run();
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [
      ptx({ transaction_id: 'out', account_id: conn.checking.plaid, amount: 500, date: '2026-12-08', personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } }),
      ptx({ transaction_id: 'in', account_id: conn.visa.plaid, amount: -500, date: '2026-12-09' }),
    ] }));
    await runBudgetSync(s.env, NOW);
    await write('undo a match', `/api/budget/transactions/${(await txByPlaid(s, 'out'))!.id}/unlink`, 'POST');

    await s.db.prepare("UPDATE budget_connections SET next_sync_at = '2026-12-10T11:00:00.000Z', last_refresh_at = NULL WHERE id = 'conn-1'").run();
    f.reply('/transactions/sync', syncPage({ next: 'c2', added: [ptx({ transaction_id: 'later', account_id: conn.visa.plaid, amount: 7 })] }));
    await write('refresh a bank (imports a page)', '/api/budget/connections/conn-1/refresh', 'POST');
    f.reply('/item/remove', {});
    await write('disconnect a bank', '/api/budget/connections/conn-1', 'DELETE');
    assert.equal(f.unused(), 0);
  } finally { f.restore(); }
  assert.equal(seen.length, 22, 'every write above ran');
});

test('CC-03: a refused or empty write leaves the counter alone', async () => {
  const { s, food } = await importSetup();
  const counted = countingDb(s.db);
  const app = createApp();
  const env = { ...s.env, DB: counted.db } as Env;
  const call = (path: string, method: string, body: unknown) => app.request(path, { method, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, env, s.ctx);
  assert.equal((await call(`/api/budget/months/2026-12/plans/${food}`, 'PUT', { plannedCents: 100 })).status, 200);
  const before = await readRev(s.db);
  assert.equal((await call('/api/budget/months/2020-01/start', 'POST', {})).status, 400, 'before the start month');
  assert.equal((await call(`/api/budget/months/2026-12/plans/${food}`, 'PUT', { plannedCents: 100, version: 9 })).status, 409, 'a stale plan version');
  assert.equal((await call('/api/budget/transactions/nope', 'PATCH', { version: 1, note: 'x' })).status, 404);
  assert.equal(await readRev(s.db), before);
});
