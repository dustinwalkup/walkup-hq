// Tasks 11.1 and 11.2 (test plan EX-01 to EX-07, AP-21 end to end, JO-05): Budget in the family export and import. The file
// holds the budget in plain words (a backup the family keeps safe) but never a token, a Plaid id, a Plaid setting, the PIN
// hash or the slot counter; a connected app gets nothing in or out; an import comes back "disconnected" and a reconnected
// bank adopts the restored rows without doubling them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBudgetSync } from '../src/budget/sync.ts';
import { budgetAad, sealText } from '../src/budget/seal.ts';
import { callers, captureLogs, plaidFake, rawRows, setupBudget, TEST_ENCRYPTION_KEY, webhookSink, ADMIN, type BudgetSetup } from './budget-helpers.ts';
import { NOW, TOKEN as FAKE_TOKEN, ptx, syncPage } from './budget-import-helpers.ts';
import { exportAs, richFamily, SENTINEL } from './budget-export-helpers.ts';

const OTHER_KEY = Buffer.alloc(32, 7).toString('base64'); // the new server's own encryption key

/** A new family on another server, with Budget on (and Plaid keys, for the reconnect tests). */
const newServer = (plaid = false) => setupBudget({ plaid, env: { ENCRYPTION_KEY: OTHER_KEY } });
const importFile = (s: BudgetSetup, file: unknown, key = ADMIN) => s.req('/api/import', 'POST', file, key);
const budgetOf = (r: { json: any }) => r.json.budget;

test('EX-01: the export holds the groups, categories, plans, rules, accounts, transactions with parts and notes, and the start month', async () => {
  const { s, income, spending, pay, food, fun, conn, rule } = await richFamily();
  const r = await exportAs(s);
  assert.equal(r.status, 200);
  const b = budgetOf(r);
  assert.equal(b.startMonth, '2026-12');
  assert.deepEqual(b.groups.map((g: any) => [g.id, g.kind]).sort(), [[income, 'income'], [spending, 'spending']].sort());
  assert.deepEqual(b.categories.map((c: any) => c.name).sort(), ['Food', 'Fun', 'Pay']);
  assert.deepEqual(b.months, [{ month: '2026-12', started: 'zero' }]);
  assert.deepEqual(b.plans.map((p: any) => [p.categoryId, p.plannedCents]).sort(), [[pay, 500000], [food, 40000]].sort());
  assert.deepEqual(b.rules, [{ id: rule, field: 'merchant', match: 'contains', pattern: SENTINEL.rule, outcome: 'category', categoryId: food, accountId: conn.checking.id, sort: 0, enabled: true }]);
  assert.deepEqual(b.accounts.map((a: any) => [a.name, a.mask, a.type, a.inBudget, a.institutionName]), [
    ['Checking', '1234', 'depository', true, 'Chase'], ['Visa', '1234', 'credit', true, 'Chase'], ['Savings', '1234', 'depository', false, 'Chase']]);
  assert.equal(b.transactions.length, 5, 'pending and by-hand rows too');
  const bought = b.transactions.find((t: any) => t.id === 'tx-bought');
  assert.deepEqual([bought.name, bought.merchant, bought.note, bought.amountCents, bought.date, bought.state, bought.accountId], ['LUIGIS PIZZA #12', SENTINEL.merchant, SENTINEL.note, 4250, '2026-12-08', 'categorized', conn.checking.id]);
  assert.deepEqual(bought.splits.map((p: any) => [p.categoryId, p.amountCents]), [[food, 2250], [fun, 2000]]);
  assert.equal(b.transactions.find((t: any) => t.id === 'tx-pending').pending, true);
  assert.deepEqual([b.transactions.find((t: any) => t.id === 'tx-hand').source, b.transactions.find((t: any) => t.id === 'tx-hand').accountId], ['manual', null]);
  assert.equal(b.transactions.find((t: any) => t.id === 'tx-pay').ruleId, rule);
});

test('EX-01: a transaction the bank removed (a hidden pending row) is not in the file', async () => {
  const { s } = await richFamily();
  await s.db.prepare("UPDATE budget_transactions SET removed_at = '2026-12-09T00:00:00.000Z' WHERE id = 'tx-pending'").run();
  const ids = budgetOf(await exportAs(s)).transactions.map((t: any) => t.id);
  assert.equal(ids.includes('tx-pending'), false);
});

test('EX-02: the file holds no token, Plaid id, Plaid setting, PIN hash or slot counter, and a bad write leaves no unsealed text', async () => {
  const { s, pinHash } = await richFamily({ plaid: true });
  const text = JSON.stringify((await exportAs(s)).json);
  for (const leak of [FAKE_TOKEN, 'pa-checking', 'pa-visa', 'item-conn-1', 'ins_fake', 'plaid-tx-', 'plaid-user-fake', 'plaid-client-fake', 'plaid-secret-fake', pinHash, 'budgetPin', 'budgetConnectionsCreated', 'budgetPlaidUserId', 'access_token', 'plaid_', 'conn-1', 'cursor', 'details_mac']) {
    assert.equal(text.includes(leak), false, `the file holds ${leak}`);
  }
  assert.equal(/"budget[A-Z]\w*"\s*:/.test(JSON.stringify((await exportAs(s)).json.settings)), false, 'no budget key among the settings');
});

test('EX-03: a connected app gets no Budget data out, and the Budget part of its import is ignored', async () => {
  const { s } = await richFamily();
  const k = await callers(s);
  const full = (await exportAs(s)).json;
  assert.ok(full.budget, 'a grown-up gets it');
  for (const who of ['connectedApp', 'automation'] as const) {
    const r = await exportAs(s, k[who]);
    assert.equal(r.status, 200, who);
    assert.equal(r.json.budget, undefined, `${who} gets no budget key`);
    assert.equal(JSON.stringify(r.json).includes(SENTINEL.merchant), false, who);
    assert.equal(JSON.stringify(r.json).includes('LUIGIS'), false, who);
  }
  const t = await newServer();
  const k2 = await callers(t);
  const r = await importFile(t, full, k2.connectedApp);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  for (const table of ['budget_groups', 'budget_categories', 'budget_accounts', 'budget_connections', 'budget_transactions', 'budget_splits', 'budget_rules', 'budget_plans']) {
    assert.deepEqual(await rawRows(t, table), [], `${table} stays empty`);
  }
  assert.equal(await t.db.prepare("SELECT 1 AS x FROM settings WHERE key = 'budgetStartMonth'").first(), null);
  // A shared screen with no Budget session may not carry it either; a signed-in one may.
  assert.equal((await exportAs(s, k.wall)).json.budget, undefined);
});

test('EX-04: the export answer carries the budget section (the screen warns on it) only when Budget has data', async () => {
  const empty = await setupBudget();
  assert.equal((await exportAs(empty)).json.budget, undefined);
  const { s } = await richFamily();
  assert.ok((await exportAs(s)).json.budget, 'present with data');
  assert.equal((await exportAs(s)).json.budget.transactions.length > 0, true);
});

test('EX-04: the export stays readable while Budget is off (a backup must not lose the budget)', async () => {
  const { s } = await richFamily();
  await s.db.prepare("UPDATE settings SET value = ? WHERE key = 'features'").bind(JSON.stringify({ budget: false })).run();
  assert.equal((await exportAs(s)).json.budget.transactions.length, 5);
});

test('EX-05: an import into a new family restores everything, sealed under the new server\'s key, and every account comes in disconnected', async () => {
  const { s, food, fun } = await richFamily();
  const file = (await exportAs(s)).json;
  const t = await newServer();
  const r = await importFile(t, file);
  assert.equal(r.status, 200, JSON.stringify(r.json));

  const list = (await t.req('/api/budget/connections')).json;
  assert.equal(list.connections.length, 1, 'one placeholder per bank');
  assert.deepEqual([list.connections[0].institutionName, list.connections[0].status, list.connections[0].accounts.length], ['Chase', 'disconnected', 3]);
  assert.equal(list.connections[0].restored, true, 'R15.5: the list says it was restored, so the screen can say "reconnect to resume importing"');
  assert.equal(list.connectionsUsed, 0, 'a restore uses no connection slot');
  assert.equal((await t.req('/api/budget/settings')).json.startMonth, '2026-12');

  const month = (await t.req('/api/budget/transactions?month=2026-12')).json.transactions as any[];
  const bought = month.find((x) => x.id === 'tx-bought');
  assert.deepEqual([bought.name, bought.merchant, bought.note, bought.amountCents, bought.state], ['LUIGIS PIZZA #12', SENTINEL.merchant, SENTINEL.note, 4250, 'categorized']);
  assert.deepEqual(bought.splits.map((p: any) => [p.categoryId, p.amountCents]), [[food, 2250], [fun, 2000]]);
  assert.equal(month.length, 5);
  assert.equal((await t.req('/api/budget/rules')).json.rules[0].pattern, SENTINEL.rule);
  assert.equal((await t.req('/api/budget/groups')).json.groups.length, 2);

  // At rest: sealed under the new key, no Plaid id, no token.
  const raw = await rawRows(t, 'budget_transactions');
  assert.ok(raw.every((x) => x.plaid_transaction_id === null && x.plaid_connection_id === null));
  assert.ok(raw.every((x) => String(x.details).startsWith('enc:v1:') && x.details_mac));
  assert.equal(JSON.stringify(raw).includes(SENTINEL.merchant), false);
  assert.ok((await rawRows(t, 'budget_connections')).every((c) => c.access_token === null && c.status === 'disconnected'));
  assert.ok((await rawRows(t, 'budget_accounts')).every((a) => a.plaid_account_id === null && a.balance_cents === null));
  const rule = (await rawRows(t, 'budget_rules'))[0];
  assert.match(String(rule.pattern), /^enc:v1:/);
  assert.equal(TEST_ENCRYPTION_KEY === OTHER_KEY, false);
});

test('EX-05: an import changes the change counter, sends nothing to a webhook and logs no words', async () => {
  const { s } = await richFamily();
  const file = (await exportAs(s)).json;
  const t = await newServer();
  const before = (await t.req('/api/budget/rev')).json.rev;
  assert.equal((await t.req('/api/webhooks', 'POST', { url: 'https://hooks.example.com/k', events: [] })).status, 201);
  const sink = webhookSink();
  const logs = captureLogs();
  try {
    assert.equal((await importFile(t, file)).status, 200);
    await t.flush();
  } finally { sink.restore(); logs.restore(); }
  assert.ok((await t.req('/api/budget/rev')).json.rev > before);
  for (const x of sink.sent) for (const word of [SENTINEL.merchant, SENTINEL.note, 'LUIGIS', '4250']) assert.equal(x.body.includes(word), false, `${word} left in a request to ${x.url}`);
  for (const word of [SENTINEL.merchant, SENTINEL.note, 'LUIGIS']) assert.equal(logs.text().includes(word), false, `${word} was logged`);
});

test('EX-06: export, import, export gives the same Budget data, and importing the file again changes nothing', async () => {
  const { s } = await richFamily();
  const first = budgetOf(await exportAs(s));
  const t = await newServer();
  const file = (await exportAs(s)).json;
  await importFile(t, file);
  assert.deepEqual(budgetOf(await exportAs(t)), first);
  await importFile(t, file);
  assert.deepEqual(budgetOf(await exportAs(t)), first, 'a second import is a no-op');
  assert.equal((await t.req('/api/budget/connections')).json.connections.length, 1, 'no second placeholder');
  assert.equal((await rawRows(t, 'budget_splits')).length, 4, 'parts are not doubled');
});

test('EX-06: an import into a family that already has the same Budget keeps its bank connection, and takes the file\'s sorting', async () => {
  const { s, food } = await richFamily();
  const file = (await exportAs(s)).json;
  // Sam re-sorted the pizza after the backup was made.
  await s.db.prepare("DELETE FROM budget_splits WHERE transaction_id = 'tx-bought'").run();
  await s.db.prepare("UPDATE budget_transactions SET note = NULL WHERE id = 'tx-bought'").run();
  await s.db.prepare("INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES ('x1', 'tx-bought', ?, 4250)").bind(food).run();
  assert.equal((await importFile(s, file)).status, 200);
  const bought = (await s.req('/api/budget/transactions?month=2026-12')).json.transactions.find((x: any) => x.id === 'tx-bought');
  assert.equal(bought.splits.length, 2, 'the file\'s parts replace the ones here');
  assert.equal(bought.note, SENTINEL.note);
  const conn = (await rawRows(s, 'budget_connections')).find((c) => c.id === 'conn-1')!;
  assert.deepEqual([conn.status, conn.access_token === null], ['ok', false], 'the live bank is untouched');
  assert.equal((await rawRows(s, 'budget_connections')).length, 1, 'no placeholder next to a live bank');
  assert.ok((await rawRows(s, 'budget_accounts')).every((a) => a.connection_id === 'conn-1' && a.plaid_account_id));
  assert.ok((await rawRows(s, 'budget_transactions')).filter((x) => x.source === 'plaid').every((x) => x.plaid_transaction_id), 'bank rows keep their Plaid ids');
});

test('an import never leaves a row pointing at something that isn\'t there, and refuses nonsense', async () => {
  const { s } = await richFamily();
  const file = (await exportAs(s)).json;
  const t = await newServer();
  const broken = structuredClone(file);
  broken.budget.categories.push({ id: 'orphan-cat', groupId: 'no-such-group', name: 'Orphan', emoji: null, sort: 9, archived: false });
  broken.budget.transactions[0].splits.push({ id: 'orphan-split', categoryId: 'orphan-cat', amountCents: 1 });
  broken.budget.transactions[1].accountId = 'no-such-account';
  broken.budget.transactions[2].ruleId = 'no-such-rule';
  broken.budget.rules[0].categoryId = 'no-such-category';
  assert.equal((await importFile(t, broken)).status, 200);
  assert.equal((await rawRows(t, 'budget_categories')).some((c) => c.id === 'orphan-cat'), false);
  assert.equal((await rawRows(t, 'budget_splits')).some((p) => p.id === 'orphan-split'), false);
  const rows = await rawRows(t, 'budget_transactions');
  assert.equal(rows.filter((x) => x.account_id === 'no-such-account' || x.rule_id === 'no-such-rule').length, 0);
  assert.equal((await rawRows(t, 'budget_rules'))[0].category_id, null);
  const bad = structuredClone(file);
  bad.budget.transactions[0].date = 'yesterday';
  const r = await importFile(await newServer(), bad);
  assert.equal(r.status, 400, 'an invalid date is refused');
});

test('an import without an encryption key stores no Budget text (nothing half-written)', async () => {
  const { s } = await richFamily();
  const file = (await exportAs(s)).json;
  const t = await setupBudget({ env: { ENCRYPTION_KEY: undefined } });
  const r = await importFile(t, file);
  assert.ok(r.status >= 400, String(r.status));
  assert.deepEqual(await rawRows(t, 'budget_transactions'), []);
  assert.deepEqual(await rawRows(t, 'budget_accounts'), []);
});

test('an older file with no Budget section still imports', async () => {
  const empty = await setupBudget();
  const file = (await exportAs(empty)).json;
  assert.equal('budget' in file, false);
  const t = await newServer();
  assert.equal((await importFile(t, file)).status, 200);
  assert.deepEqual(await rawRows(t, 'budget_accounts'), []);
});

// --- 11.2: reconnect after a restore -----------------------------------------------------------------------------------

/** What choosing "Reconnect" does after the match step: a new bank connection whose accounts are the restored ones. */
async function reconnect(t: BudgetSetup, accountId: string, plaidAccount: string) {
  const at = '2026-12-10T00:00:00.000Z';
  await t.db.batch([
    t.db.prepare(`INSERT INTO budget_connections (id, env, plaid_item_id, institution_id, institution_name, access_token, status, first_import_done, next_sync_at, created_at, updated_at)
      VALUES ('conn-new', 'sandbox', 'item-new', 'ins_fake', 'Chase', ?, 'importing', 0, '2026-12-10T11:00:00.000Z', ?, ?)`).bind('PLACEHOLDER', at, at),
  ]);
  await t.db.prepare("UPDATE budget_connections SET access_token = ? WHERE id = 'conn-new'").bind(await sealText(t.env, FAKE_TOKEN, budgetAad('budget_connections', 'conn-new', 'access_token'))).run();
  await t.db.prepare("UPDATE budget_accounts SET connection_id = 'conn-new', plaid_account_id = ? WHERE id = ?").bind(plaidAccount, accountId).run();
}

test('EX-07 and AP-21: after a restore a reconnected bank adopts the rows with the same date, amount and description, keeping parts and notes; nothing is doubled', async () => {
  const { s, food, fun, conn } = await richFamily();
  const file = (await exportAs(s)).json;
  const t = await newServer(true);
  await importFile(t, file);
  await reconnect(t, conn.checking.id, 'pa-new-checking');
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [
      ptx({ transaction_id: 'bank-bought', account_id: 'pa-new-checking', amount: 42.5, date: '2026-12-08', name: 'LUIGIS PIZZA #12', merchant_name: 'Luigis' }),
      ptx({ transaction_id: 'bank-pay', account_id: 'pa-new-checking', amount: -2500, date: '2026-12-05', name: 'ACME PAYROLL' }),
      ptx({ transaction_id: 'bank-new', account_id: 'pa-new-checking', amount: 7.25, date: '2026-12-11', name: 'COFFEE' }),
    ] }));
    const r = await runBudgetSync(t.env, NOW);
    assert.equal(r?.outcome, 'applied');
  } finally { f.restore(); }
  const rows = await rawRows(t, 'budget_transactions');
  assert.equal(rows.length, 6, 'five restored rows and one new one: nothing doubled');
  const bought = rows.find((x) => x.id === 'tx-bought')!;
  assert.deepEqual([bought.plaid_transaction_id, bought.plaid_connection_id, bought.state], ['bank-bought', 'conn-new', 'categorized'], 'adopted in place');
  const parts = (await rawRows(t, 'budget_splits')).filter((p) => p.transaction_id === 'tx-bought').map((p) => [p.category_id, p.amount_cents]);
  assert.deepEqual(parts, [[food, 2250], [fun, 2000]], 'the parts are kept');
  const api = (await t.req('/api/budget/transactions?month=2026-12')).json.transactions.find((x: any) => x.id === 'tx-bought');
  assert.equal(api.note, SENTINEL.note, 'and the note');
  assert.equal(rows.find((x) => x.id === 'tx-pay')!.plaid_transaction_id, 'bank-pay', 'income adopted too');
  assert.equal(rows.filter((x) => x.plaid_transaction_id === 'bank-new').length, 1);
  assert.equal(rows.filter((x) => x.source === 'plaid' && x.plaid_transaction_id === null && x.account_id === conn.checking.id).length, 0, 'every restored checking row is now matched');
});

test('EX-07: a row that differs in amount, date or description is not adopted, and a by-hand row is never touched', async () => {
  const { s, conn } = await richFamily();
  const t = await newServer(true);
  await importFile(t, (await exportAs(s)).json);
  await reconnect(t, conn.checking.id, 'pa-new-checking');
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [
      ptx({ transaction_id: 'b1', account_id: 'pa-new-checking', amount: 42.51, date: '2026-12-08', name: 'LUIGIS PIZZA #12' }),
      ptx({ transaction_id: 'b2', account_id: 'pa-new-checking', amount: 42.5, date: '2026-12-09', name: 'LUIGIS PIZZA #12' }),
      ptx({ transaction_id: 'b3', account_id: 'pa-new-checking', amount: 42.5, date: '2026-12-08', name: 'SOMEWHERE ELSE' }),
      ptx({ transaction_id: 'b4', account_id: 'pa-new-checking', amount: 12, date: '2026-12-06', name: 'Bake sale' }),
    ] }));
    await runBudgetSync(t.env, NOW);
  } finally { f.restore(); }
  const rows = await rawRows(t, 'budget_transactions');
  assert.equal(rows.find((x) => x.id === 'tx-bought')!.plaid_transaction_id, null, 'still waiting for its own row');
  assert.equal(rows.find((x) => x.id === 'tx-hand')!.plaid_transaction_id, null);
  assert.equal(rows.length, 5 + 4, 'four new rows');
});

test('JO-05: export, delete all, import the file, reconnect: no duplicates, parts and notes intact', async () => {
  const { s, food, fun, conn } = await richFamily();
  const file = (await exportAs(s)).json;
  const f = plaidFake();
  try {
    f.reply('/item/remove', {});
    assert.equal((await s.req('/api/budget', 'DELETE')).status, 200);
    assert.deepEqual(await rawRows(s, 'budget_transactions'), []);
    assert.equal((await importFile(s, file)).status, 200);
    const list = (await s.req('/api/budget/connections')).json;
    assert.deepEqual(list.connections.map((c: any) => c.status), ['disconnected']);
    assert.equal(list.connectionsUsed, 3, 'the slot counter survived the delete');
    assert.equal((await rawRows(s, 'budget_transactions')).length, 5);
    await reconnect(s, conn.checking.id, 'pa-checking');
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'bank-bought', account_id: 'pa-checking', amount: 42.5, date: '2026-12-08', name: 'LUIGIS PIZZA #12' })] }));
    await runBudgetSync(s.env, NOW);
  } finally { f.restore(); }
  assert.equal((await rawRows(s, 'budget_transactions')).length, 5);
  const bought = (await s.req('/api/budget/transactions?month=2026-12')).json.transactions.find((x: any) => x.id === 'tx-bought');
  assert.deepEqual([bought.note, bought.splits.map((p: any) => [p.categoryId, p.amountCents])], [SENTINEL.note, [[food, 2250], [fun, 2000]]]);
  assert.equal(f.unused(), 0);
});
