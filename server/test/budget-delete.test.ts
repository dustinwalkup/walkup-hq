// Task 11.3 (test plan DE-01 to DE-04, JO-05's delete step): "Delete all budget data" removes every bank at Plaid (best
// effort), wipes every token, deletes all Budget rows and settings except the slot counter, works while Budget is off,
// names a bank Plaid couldn't remove, and is refused to a kid's tablet and a wall screen without a session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callers, captureLogs, plaidFake, rawRows, setupBudget, webhookSink, ADMIN } from './budget-helpers.ts';
import { addConnection } from './budget-import-helpers.ts';
import { richFamily, SENTINEL, TOKEN } from './budget-export-helpers.ts';

const TABLES = ['budget_groups', 'budget_categories', 'budget_months', 'budget_plans', 'budget_connections', 'budget_accounts', 'budget_rules', 'budget_transactions', 'budget_splits', 'budget_link_sessions', 'budget_sessions', 'budget_plaid_keys'];
const settingKeys = async (s: Awaited<ReturnType<typeof richFamily>>['s']) =>
  ((await s.db.prepare("SELECT key FROM settings WHERE key LIKE 'budget%' ORDER BY key").all<{ key: string }>()).results).map((r) => r.key);

test('DE-01: with 2 connections both are removed at Plaid, every token is wiped, every Budget row and setting is gone except the slot counter', async () => {
  const { s, pinHash } = await richFamily();
  await addConnection(s, { id: 'conn-2', status: 'ok', nextSyncAt: null });
  await s.db.prepare("INSERT INTO budget_sessions (id, token_hash, key_id, method, created_at, last_used_at) VALUES ('bs1', 'hash1', 'k1', 'pin', 'x', 'x')").run();
  await s.db.prepare("INSERT INTO budget_link_sessions (id, purpose, status, expires_at, created_at) VALUES ('ls1', 'new', 'waiting', '2099-01-01', 'x')").run();
  const hooks = webhookSink();
  const f = plaidFake(); // after the sink: Plaid's host goes to the fake, anything else to the sink
  try {
    f.reply('/item/remove', {});
    f.reply('/item/remove', {});
    const r = await s.req('/api/budget', 'DELETE');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual([r.json.deleted, r.json.couldNotRemove], [true, []]);
    assert.equal(r.json.message, 'All budget data is deleted.');
    assert.equal(f.callsTo('/item/remove').length, 2, 'both banks removed at Plaid');
    assert.equal(f.callsTo('/item/remove')[0].body.access_token, TOKEN, 'with the stored token');
    assert.equal(f.unused(), 0);
    await s.flush();
    assert.deepEqual(hooks.sent, [], 'nothing was sent anywhere else');
  } finally { f.restore(); hooks.restore(); }
  for (const t of TABLES) assert.deepEqual(await rawRows(s, t), [], `${t} is empty`);
  const keys = await settingKeys(s);
  assert.deepEqual(keys, ['budgetConnectionsCreated', 'budgetRev'], 'only the slot counter and the change counter stay');
  assert.equal((await s.db.prepare("SELECT value FROM settings WHERE key = 'budgetConnectionsCreated'").first<{ value: string }>())?.value, '3', 'the slot counter is untouched');
  const dump = JSON.stringify(await s.db.prepare('SELECT * FROM settings').all());
  assert.equal(dump.includes('plaid-user-fake') || dump.includes(pinHash), false);
  // The module stays on and is empty: the screen asks for the start-up choices again.
  assert.equal((await s.req('/api/budget/access')).json.pinSet, false);
  assert.deepEqual((await s.req('/api/budget/connections')).json.connections, []);
  assert.equal((await s.req('/api/budget/connections')).json.connectionsUsed, 3, 'removed banks still count');
});

test('DE-01: the change counter moves, so an open screen reloads', async () => {
  const { s } = await richFamily();
  const before = (await s.req('/api/budget/rev')).json.rev;
  const f = plaidFake();
  try { f.reply('/item/remove', {}); assert.equal((await s.req('/api/budget', 'DELETE')).status, 200); } finally { f.restore(); }
  assert.ok((await s.req('/api/budget/rev')).json.rev > before);
});

test('DE-02: when Plaid cannot remove one bank, everything else is still deleted and the answer names that bank', async () => {
  const { s } = await richFamily();
  await addConnection(s, { id: 'conn-2', status: 'ok', nextSyncAt: null });
  await s.db.prepare("UPDATE budget_connections SET institution_name = 'Wells Fargo' WHERE id = 'conn-2'").run();
  const f = plaidFake();
  const logs = captureLogs();
  try {
    f.error('/item/remove', 'INTERNAL_SERVER_ERROR', 'API_ERROR', 500); // conn-1, "Chase"
    f.reply('/item/remove', {});
    const r = await s.req('/api/budget', 'DELETE');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.couldNotRemove, ['Chase']);
    assert.match(r.json.message, /Chase may still list Kinwall as connected/);
    assert.equal(r.json.message.includes('Wells Fargo'), false);
    assert.equal(f.callsTo('/item/remove').length, 2, 'the second bank was still tried');
  } finally { f.restore(); logs.restore(); }
  for (const t of TABLES) assert.deepEqual(await rawRows(s, t), [], `${t} is empty`);
  for (const sentinel of [TOKEN, SENTINEL.merchant, SENTINEL.note, '4250']) assert.equal(logs.text().includes(sentinel), false, `${sentinel} was logged`);
});

test('DE-02: a bank that was already disconnected needs no call to Plaid, and nothing connected deletes the rest', async () => {
  const { s } = await richFamily();
  await s.db.prepare("UPDATE budget_connections SET access_token = NULL, status = 'disconnected' WHERE id = 'conn-1'").run();
  const f = plaidFake();
  try {
    const r = await s.req('/api/budget', 'DELETE');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.couldNotRemove, []);
    assert.equal(f.calls.length, 0);
  } finally { f.restore(); }
  for (const t of TABLES) assert.deepEqual(await rawRows(s, t), [], t);
});

test('DE-03: delete all works while Budget is turned off, and leaves the switch alone', async () => {
  const { s } = await richFamily();
  await s.db.prepare("UPDATE settings SET value = ? WHERE key = 'features'").bind(JSON.stringify({ budget: false })).run();
  assert.equal((await s.req('/api/budget/settings')).status, 404, 'the rest of Budget is off');
  const f = plaidFake();
  try {
    f.reply('/item/remove', {});
    const r = await s.req('/api/budget', 'DELETE');
    assert.equal(r.status, 200, JSON.stringify(r.json));
  } finally { f.restore(); }
  for (const t of TABLES) assert.deepEqual(await rawRows(s, t), [], t);
  assert.equal(JSON.parse((await s.db.prepare("SELECT value FROM settings WHERE key = 'features'").first<{ value: string }>())!.value).budget, false);
});

test('DE-04: a kid\'s tablet, an everyday device, a connected app, an automation key and a wall screen without a session are refused, and nothing is deleted', async () => {
  const { s } = await richFamily();
  const k = await callers(s);
  for (const who of ['kidLeo', 'everydayAlex', 'connectedApp', 'automation', 'wall', 'wallAlexOwned', 'widgets', 'media'] as const) {
    const r = await s.req('/api/budget', 'DELETE', undefined, k[who]);
    assert.ok([401, 403].includes(r.status), `${who}: ${r.status}`);
  }
  assert.equal((await rawRows(s, 'budget_transactions')).length, 5, 'nothing was deleted');
  // While Budget is off the same callers are refused too (never a 404 that hides the route from a grown-up only).
  await s.db.prepare("UPDATE settings SET value = ? WHERE key = 'features'").bind(JSON.stringify({ budget: false })).run();
  assert.equal((await s.req('/api/budget', 'DELETE', undefined, k.kidLeo)).status, 403);
  assert.equal((await rawRows(s, 'budget_transactions')).length, 5);
});

test('DE-04: a wall screen with a Budget session may delete, and a grown-up\'s own device may', async () => {
  const { s } = await richFamily();
  const k = await callers(s);
  const { openSession } = await import('./budget-helpers.ts');
  const token = await openSession(s, k.wall);
  const f = plaidFake();
  try {
    f.reply('/item/remove', {});
    const r = await s.raw('/api/budget', { method: 'DELETE', headers: { 'X-Budget-Session': token } }, k.wall);
    assert.equal(r.status, 200);
  } finally { f.restore(); }
  assert.deepEqual(await rawRows(s, 'budget_transactions'), []);
  const { s: s2 } = await richFamily();
  const k2 = await callers(s2);
  const f2 = plaidFake();
  try {
    f2.reply('/item/remove', {});
    assert.equal((await s2.req('/api/budget', 'DELETE', undefined, k2.alexOwn)).status, 200);
  } finally { f2.restore(); }
});

test('an empty Budget can be deleted too, and a repeat does nothing more', async () => {
  const s = await setupBudget();
  assert.equal((await s.req('/api/budget', 'DELETE')).status, 200);
  assert.equal((await s.req('/api/budget', 'DELETE', undefined, ADMIN)).status, 200);
});
