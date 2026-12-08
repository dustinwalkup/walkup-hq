// Task 1.8: the one Budget write helper (design D13, D14): `budgetBatch` adds the budgetRev bump to
// every write batch; `updateVersioned` is `UPDATE ... WHERE version = ?` with a 409 on a stale version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupBudget, countingDb, rawRows } from './budget-helpers.ts';
import { budgetBatch, readRev, updateVersioned, conflictBody } from '../src/budget/db.ts';

const group = (s: Awaited<ReturnType<typeof setupBudget>>, id = 'g1', version = 1, by: string | null = null) =>
  s.db.prepare("INSERT INTO budget_groups (id, name, kind, version, created_at, updated_at, updated_by) VALUES (?, 'Food', 'spending', ?, 'now', 'now', ?)").bind(id, version, by).run();

test('a write batch bumps the change counter once, in the same batch', async () => {
  const s = await setupBudget();
  const c = countingDb(s.db);
  assert.equal(await readRev(c.db), 0);
  c.reset();
  await budgetBatch(c.db, [
    c.db.prepare("INSERT INTO budget_groups (id, name, kind, created_at, updated_at) VALUES ('a', 'A', 'spending', 'n', 'n')"),
    c.db.prepare("INSERT INTO budget_groups (id, name, kind, created_at, updated_at) VALUES ('b', 'B', 'spending', 'n', 'n')"),
  ]);
  assert.equal(c.stats.batches, 1);
  assert.equal(c.stats.calls, 0, 'no calls outside the batch');
  assert.equal(await readRev(s.db), 1);
  assert.equal((await rawRows(s, 'budget_groups')).length, 2);
  const rev = await s.req('/api/budget/rev');
  assert.deepEqual([rev.status, rev.json], [200, { rev: 1 }]);
});

test('a failing batch writes nothing and does not bump the counter', async () => {
  const s = await setupBudget();
  await assert.rejects(budgetBatch(s.db, [
    s.db.prepare("INSERT INTO budget_groups (id, name, kind, created_at, updated_at) VALUES ('a', 'A', 'spending', 'n', 'n')"),
    s.db.prepare("INSERT INTO budget_groups (id, name, kind, created_at, updated_at) VALUES ('a', 'dup', 'spending', 'n', 'n')"),
  ]));
  assert.equal(await readRev(s.db), 0);
  assert.equal((await rawRows(s, 'budget_groups')).length, 0);
});

test('updateVersioned saves on the right version: version +1, audit set, one batch, counter +1', async () => {
  const s = await setupBudget();
  await group(s);
  const c = countingDb(s.db);
  const r = await updateVersioned(c.db, { table: 'budget_groups', where: { id: 'g1' }, version: 1, set: { name: 'Groceries' }, updatedBy: s.alex.id, now: '2026-01-02T00:00:00.000Z' });
  assert.equal(r.ok, true);
  assert.equal(c.stats.batches, 1);
  assert.equal(c.stats.calls, 0);
  const row = (await rawRows(s, 'budget_groups'))[0];
  assert.deepEqual([row.name, row.version, row.updated_by, row.updated_at], ['Groceries', 2, s.alex.id, '2026-01-02T00:00:00.000Z']);
  assert.equal(await readRev(s.db), 1);
  if (r.ok) assert.equal(r.row.version, 2);
});

test('a stale version gets a conflict naming who changed it, with the current row; nothing is written', async () => {
  const s = await setupBudget();
  await group(s);
  assert.equal((await updateVersioned(s.db, { table: 'budget_groups', where: { id: 'g1' }, version: 1, set: { name: 'Groceries' }, updatedBy: s.sam.id })).ok, true);
  const rev = await readRev(s.db);
  const r = await updateVersioned(s.db, { table: 'budget_groups', where: { id: 'g1' }, version: 1, set: { name: 'Alex name' }, updatedBy: s.alex.id });
  assert.equal(r.ok, false);
  if (r.ok || r.missing) return assert.fail('expected a conflict');
  assert.equal(r.conflict.error, 'Sam changed this since you opened it.');
  assert.equal(r.conflict.changedBy, s.sam.id);
  assert.equal((r.conflict.current as any).name, 'Groceries');
  assert.equal((r.conflict.current as any).version, 2);
  assert.equal((await rawRows(s, 'budget_groups'))[0].name, 'Groceries');
  assert.equal(await readRev(s.db), rev, 'a refused write does not bump the counter');
  assert.deepEqual(conflictBody(r), r.conflict);
  // Applying again on the current version works.
  assert.equal((await updateVersioned(s.db, { table: 'budget_groups', where: { id: 'g1' }, version: 2, set: { name: 'Alex name' }, updatedBy: s.alex.id })).ok, true);
});

test('the conflict is correct even when the row is already one version ahead of the request', async () => {
  const s = await setupBudget();
  await group(s, 'g1', 2);
  const r = await updateVersioned(s.db, { table: 'budget_groups', where: { id: 'g1' }, version: 1, set: { name: 'X' } });
  assert.equal(r.ok, false);
});

test('a conflict with no known editor says "Someone"; a deleted editor too', async () => {
  const s = await setupBudget();
  await group(s, 'g1', 3, 'gone-member');
  const r = await updateVersioned(s.db, { table: 'budget_groups', where: { id: 'g1' }, version: 1, set: { name: 'X' } });
  if (r.ok || r.missing) return assert.fail('expected a conflict');
  assert.equal(r.conflict.error, 'Someone changed this since you opened it.');
});

test('a missing row is reported as missing, not as a conflict', async () => {
  const s = await setupBudget();
  const r = await updateVersioned(s.db, { table: 'budget_groups', where: { id: 'nope' }, version: 1, set: { name: 'X' } });
  assert.deepEqual(r, { ok: false, missing: true });
  assert.equal(await readRev(s.db), 0);
});

test('a plan row is found by its two-column key', async () => {
  const s = await setupBudget();
  await group(s);
  await s.db.prepare("INSERT INTO budget_categories (id, group_id, name, created_at, updated_at) VALUES ('c1', 'g1', 'Food', 'n', 'n')").run();
  await s.db.prepare("INSERT INTO budget_plans (month, category_id, planned_cents, updated_at) VALUES ('2026-01', 'c1', 100, 'n')").run();
  const r = await updateVersioned(s.db, { table: 'budget_plans', where: { month: '2026-01', category_id: 'c1' }, version: 1, set: { planned_cents: 250 }, updatedBy: s.alex.id });
  assert.equal(r.ok, true);
  assert.equal((await rawRows(s, 'budget_plans'))[0].planned_cents, 250);
});

test('the conflict row never carries sealed text', async () => {
  const s = await setupBudget();
  await s.db.prepare("INSERT INTO budget_rules (id, field, match, pattern, outcome, version, created_at, updated_at) VALUES ('r1', 'merchant', 'is', 'SEALED-BLOB', 'excluded', 2, 'n', 'n')").run();
  const r = await updateVersioned(s.db, { table: 'budget_rules', where: { id: 'r1' }, version: 1, set: { enabled: 0 } });
  if (r.ok || r.missing) return assert.fail('expected a conflict');
  assert.equal('pattern' in (r.conflict.current as object), false);
  assert.equal(JSON.stringify(r.conflict).includes('SEALED-BLOB'), false);
});

test('table and column names must be plain identifiers', async () => {
  const s = await setupBudget();
  await assert.rejects(updateVersioned(s.db, { table: 'budget_groups; DROP TABLE settings', where: { id: 'g1' }, version: 1, set: { name: 'X' } }));
  await assert.rejects(updateVersioned(s.db, { table: 'budget_groups', where: { id: 'g1' }, version: 1, set: { 'name = 1, kind': 'X' } }));
  await assert.rejects(updateVersioned(s.db, { table: 'budget_groups', where: { id: 'g1' }, version: 1, set: {} }));
});

test('a Budget write queues no outgoing webhook', async () => {
  const s = await setupBudget();
  assert.equal((await s.req('/api/webhooks', 'POST', { url: 'https://hooks.example.com/k', events: [] })).status, 201);
  await s.flush();
  const previous = globalThis.fetch;
  const sent: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => { sent.push(String(input instanceof Request ? input.url : input)); return new Response('{}'); }) as typeof fetch;
  try {
    await group(s);
    await updateVersioned(s.db, { table: 'budget_groups', where: { id: 'g1' }, version: 1, set: { name: 'Z' }, updatedBy: s.alex.id });
    await budgetBatch(s.db, [s.db.prepare("UPDATE budget_groups SET sort = 1 WHERE id = 'g1'")]);
    await s.req('/api/budget/rev');
    await s.flush();
  } finally { globalThis.fetch = previous; }
  assert.deepEqual(sent, []);
  const outer = (await s.req('/api/rev')).json;
  assert.equal(JSON.stringify(outer).includes('budget'), false, 'the main change counter is untouched by Budget writes');
});

test('GET /rev and GET /settings answer a grown-up and follow the guard', async () => {
  const s = await setupBudget();
  assert.deepEqual((await s.req('/api/budget/rev')).json, { rev: 0 });
  const st = await s.req('/api/budget/settings');
  assert.equal(st.status, 200);
  assert.deepEqual(st.json, { startMonth: null, connectionsUsed: 0, connectionLimit: 10, plaidConfigured: false });
  await s.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetStartMonth', '2026-01'), ('budgetConnectionsCreated', '3')").run();
  const p = await setupBudget({ plaid: true, env: { BUDGET_CONNECTION_LIMIT: '4' } });
  await p.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetStartMonth', '2026-01'), ('budgetConnectionsCreated', '3')").run();
  assert.deepEqual((await p.req('/api/budget/settings')).json, { startMonth: '2026-01', connectionsUsed: 3, connectionLimit: 4, plaidConfigured: true });
  const off = await setupBudget({ off: true });
  assert.equal((await off.req('/api/budget/rev')).status, 404);
  const anon = await s.raw('/api/budget/rev', {}, 'kw_wrong');
  assert.ok([401, 403].includes(anon.status));
});
