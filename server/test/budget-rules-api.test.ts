// Task 5.4: merchant rules over the API (test plan RU-04 to RU-11, CC-02, CC-04). The pure matching is in budget-rules.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupBudget, callers, rawRows, txn } from './budget-helpers.ts';

async function ready() {
  const s = await setupBudget();
  const k = await callers(s);
  const setup = await s.req('/api/budget/setup', 'POST', { starter: true }, k.alexOwn);
  await s.db.prepare("UPDATE settings SET value = '2020-01' WHERE key = 'budgetStartMonth'").run();
  const cat = (name: string) => (setup.json.categories as any[]).find((c) => c.name === name)!.id as string;
  const alex = (path: string, method = 'GET', body?: unknown) => s.req(path, method, body, k.alexOwn);
  const rule = async (over: Record<string, unknown> = {}) => {
    const r = await alex('/api/budget/rules', 'POST', { field: 'merchant', match: 'contains', pattern: 'costco', outcome: 'category', categoryId: cat('Groceries'), ...over });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json;
  };
  const row = async (id: string) => (await s.db.prepare('SELECT * FROM budget_transactions WHERE id = ?').bind(id).first()) as any;
  const parts = async (id: string) => (await s.db.prepare('SELECT category_id, amount_cents FROM budget_splits WHERE transaction_id = ?').bind(id).all<any>()).results.map((p) => ({ ...p }));
  return { s, k, cat, alex, rule, row, parts };
}

test('create, list, edit, reorder and delete a rule; the pattern is sealed; "Added by" is Alex', async () => {
  const { alex, rule, cat, s } = await ready();
  const a = await rule({ pattern: 'SENTINEL-COSTCO' });
  const b = await rule({ pattern: 'shell', field: 'description', match: 'is', categoryId: cat('Gas') });
  assert.deepEqual([a.sort, b.sort, a.version, a.enabled, a.hits, a.lastHitAt, a.createdBy, a.needsCategory], [0, 1, 1, true, 0, null, s.alex.id, false]);
  assert.match(String((await rawRows(s, 'budget_rules'))[0].pattern), /^enc:v1:/);
  assert.equal(JSON.stringify(await rawRows(s, 'budget_rules')).includes('SENTINEL'), false);
  assert.deepEqual((await alex('/api/budget/rules')).json.rules.map((r: any) => r.pattern), ['SENTINEL-COSTCO', 'shell']);

  const edited = await alex(`/api/budget/rules/${a.id}`, 'PATCH', { version: 1, pattern: 'Costco Wholesale', match: 'is' });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.deepEqual([edited.json.pattern, edited.json.match, edited.json.version, edited.json.categoryId], ['Costco Wholesale', 'is', 2, cat('Groceries')]);

  const order = await alex('/api/budget/rules/order', 'PUT', { ids: [b.id, a.id] });
  assert.deepEqual(order.json.rules.map((r: any) => r.id), [b.id, a.id]);
  assert.deepEqual((await alex('/api/budget/rules')).json.rules.map((r: any) => r.sort), [0, 1]);
  assert.equal((await alex('/api/budget/rules/order', 'PUT', { ids: [b.id] })).status, 400, 'every rule must be listed');
  assert.equal((await alex('/api/budget/rules/order', 'PUT', { ids: [b.id, b.id] })).status, 400);

  assert.equal((await alex(`/api/budget/rules/${b.id}`, 'DELETE')).status, 204);
  assert.deepEqual((await alex('/api/budget/rules')).json.rules.map((r: any) => r.id), [a.id]);
  assert.equal((await alex(`/api/budget/rules/${b.id}`, 'DELETE')).status, 404);
  assert.equal((await alex(`/api/budget/rules/${b.id}`, 'PATCH', { version: 1, enabled: false })).status, 404);
});

test('a rule needs a real category (or Not in budget), a real account, and some text', async () => {
  const { alex, cat } = await ready();
  const post = (body: Record<string, unknown>) => alex('/api/budget/rules', 'POST', { field: 'merchant', match: 'is', pattern: 'x', outcome: 'category', categoryId: cat('Gas'), ...body });
  assert.equal((await post({ categoryId: null })).status, 400);
  assert.equal((await post({ categoryId: 'gone' })).status, 400);
  assert.equal((await post({ pattern: '  ' })).status, 400);
  assert.equal((await post({ accountId: 'no-account' })).status, 404);
  const none = await post({ outcome: 'excluded', categoryId: cat('Gas') });
  assert.deepEqual([none.status, none.json.categoryId, none.json.outcome], [201, null, 'excluded'], 'Not in budget has no category');
});

test('CC-02 a stale rule version gets 409 with the current rule and who changed it', async () => {
  const { alex, rule, s, k } = await ready();
  const r = await rule();
  assert.equal((await s.req(`/api/budget/rules/${r.id}`, 'PATCH', { version: 1, enabled: false }, k.samOwn)).status, 200);
  const stale = await alex(`/api/budget/rules/${r.id}`, 'PATCH', { version: 1, pattern: 'other' });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'Sam changed this since you opened it.');
  assert.equal(stale.json.current.enabled, false);
  assert.equal(stale.json.current.pattern, 'costco');
  assert.equal(JSON.stringify(stale.json).includes('enc:v1'), false);
  assert.equal((await alex('/api/budget/rules')).json.rules[0].pattern, 'costco');
});

test('RU-06 archiving the category turns the rule off and lists it as needing a category; a new one turns it on', async () => {
  const { alex, rule, cat, s } = await ready();
  const r = await rule();
  assert.equal((await alex(`/api/budget/categories/${cat('Groceries')}`, 'DELETE')).status, 200);
  const off = (await alex('/api/budget/rules')).json.rules[0];
  assert.deepEqual([off.enabled, off.needsCategory, off.pattern], [false, true, 'costco']);
  assert.equal((await alex(`/api/budget/rules/${r.id}`, 'PATCH', { version: off.version, enabled: true })).status, 400, 'the category is still gone');
  const fixed = await alex(`/api/budget/rules/${r.id}`, 'PATCH', { version: off.version, categoryId: cat('Restaurants') });
  assert.deepEqual([fixed.status, fixed.json.enabled, fixed.json.needsCategory, fixed.json.categoryId], [200, true, false, cat('Restaurants')]);
  void s;
});

test('RU-07 the preview counts Uncategorized rows plus rows this rule sorted before; apply changes exactly that many', async () => {
  const { alex, rule, cat, s, row, parts } = await ready();
  const r = await rule({ categoryId: cat('Restaurants') });
  const sortedBefore = await txn(s, { amountCents: 3000, name: 'COSTCO #1', merchant: 'Costco', state: 'categorized', sortedBy: 'rule', ruleId: r.id, splits: [{ categoryId: cat('Groceries'), amountCents: 3000 }] });
  const alreadyRight = await txn(s, { amountCents: 100, name: 'COSTCO #2', merchant: 'Costco', state: 'categorized', sortedBy: 'rule', ruleId: r.id, splits: [{ categoryId: cat('Restaurants'), amountCents: 100 }] });
  const open1 = await txn(s, { amountCents: 4000, name: 'COSTCO WHSE', merchant: 'COSTCO WHSE #123' });
  const open2 = await txn(s, { amountCents: 5000, name: 'x', merchant: 'Costco Gas', pending: true });
  const refund = await txn(s, { amountCents: -2000, name: 'COSTCO REFUND', merchant: 'Costco' });
  const byPerson = await txn(s, { amountCents: 6000, name: 'COSTCO', merchant: 'Costco', splits: [{ categoryId: cat('Gas'), amountCents: 6000 }] });
  const notMatching = await txn(s, { amountCents: 700, name: 'Corner', merchant: 'Corner market' });
  const noRule = await txn(s, { amountCents: 800, name: 'Elsewhere', merchant: 'Costco', ruleId: null, state: 'categorized', sortedBy: 'carried', splits: [{ categoryId: cat('Gas'), amountCents: 800 }] });

  const preview = await alex(`/api/budget/rules/${r.id}/preview`);
  assert.equal(preview.json.count, 4, 'sorted before, two open, one refund');
  assert.equal((await rawRows(s, 'budget_rules'))[0].hits, 0, 'a preview is never a hit');
  const before = (await rawRows(s, 'budget_transactions')).map((t) => [t.id, t.version, t.state, t.sorted_by]);

  const applied = await alex(`/api/budget/rules/${r.id}/apply`, 'POST');
  assert.deepEqual([applied.status, applied.json.count], [200, 4]);
  const changed = [sortedBefore, open1, open2, refund];
  for (const id of changed) assert.deepEqual([(await row(id)).state, (await row(id)).sorted_by, (await row(id)).rule_id], ['categorized', 'rule', r.id], id);
  assert.deepEqual(await parts(sortedBefore), [{ category_id: cat('Restaurants'), amount_cents: 3000 }]);
  assert.deepEqual(await parts(refund), [{ category_id: cat('Restaurants'), amount_cents: -2000 }], 'money in lands in the same category');
  assert.deepEqual(await parts(open2), [{ category_id: cat('Restaurants'), amount_cents: 5000 }]);
  const after = (await rawRows(s, 'budget_transactions')).map((t) => [t.id, t.version, t.state, t.sorted_by]);
  const unchanged = after.filter((a, i) => JSON.stringify(a) === JSON.stringify(before[i])).map((a) => a[0]);
  assert.deepEqual(unchanged.sort(), [alreadyRight, byPerson, notMatching, noRule].sort(), 'exactly the rows the preview counted changed');
  assert.deepEqual(await parts(byPerson), [{ category_id: cat('Gas'), amount_cents: 6000 }]);
  assert.equal((await row(byPerson)).sorted_by, 'person');
  assert.equal((await row(noRule)).sorted_by, 'carried');
  // The month totals follow.
  const view = (await alex('/api/budget/months/2026-12')).json;
  const rest = view.groups.flatMap((g: any) => g.categories).find((c: any) => c.id === cat('Restaurants'));
  assert.equal(rest.spentCents, 3000 + 100 + 4000 - 2000);
  assert.equal(rest.pendingCents, 5000);
});

test('RU-08 applying twice: the second changes nothing, and the preview says 0', async () => {
  const { alex, rule, s, cat } = await ready();
  const r = await rule();
  await txn(s, { amountCents: 100, merchant: 'Costco' });
  assert.equal((await alex(`/api/budget/rules/${r.id}/apply`, 'POST')).json.count, 1);
  const rev = (await alex('/api/budget/rev')).json.rev;
  assert.equal((await alex(`/api/budget/rules/${r.id}/preview`)).json.count, 0);
  assert.equal((await alex(`/api/budget/rules/${r.id}/apply`, 'POST')).json.count, 0);
  assert.equal((await alex('/api/budget/rev')).json.rev, rev, 'nothing written, nothing to reload');
  assert.equal((await rawRows(s, 'budget_rules'))[0].hits, 1);
  void cat;
});

test('RU-09 hits and the last-hit time count what apply sorted', async () => {
  const { alex, rule, s } = await ready();
  const r = await rule();
  await txn(s, { amountCents: 100, merchant: 'Costco' });
  await txn(s, { amountCents: 200, merchant: 'Costco' });
  await alex(`/api/budget/rules/${r.id}/preview`);
  await alex(`/api/budget/rules/${r.id}/apply`, 'POST');
  const [got] = (await alex('/api/budget/rules')).json.rules;
  assert.equal(got.hits, 2);
  assert.ok(got.lastHitAt && Math.abs(Date.now() - Date.parse(got.lastHitAt)) < 60_000);
  await txn(s, { amountCents: 300, merchant: 'Costco' });
  await alex(`/api/budget/rules/${r.id}/apply`, 'POST');
  assert.equal((await alex('/api/budget/rules')).json.rules[0].hits, 3);
});

test('apply follows the order: a row another earlier rule matches is that rule\'s, not this one\'s', async () => {
  const { alex, rule, s, cat, row } = await ready();
  const later = await rule({ pattern: 'costco', categoryId: cat('Groceries') });
  const first = await rule({ pattern: 'costco gas', categoryId: cat('Gas') });
  await alex('/api/budget/rules/order', 'PUT', { ids: [first.id, later.id] });
  const gas = await txn(s, { amountCents: 100, merchant: 'Costco Gas #4' });
  const food = await txn(s, { amountCents: 200, merchant: 'Costco' });
  assert.equal((await alex(`/api/budget/rules/${later.id}/preview`)).json.count, 1);
  await alex(`/api/budget/rules/${later.id}/apply`, 'POST');
  assert.equal((await row(gas)).state, 'uncategorized');
  assert.equal((await row(food)).state, 'categorized');
  assert.equal((await alex(`/api/budget/rules/${first.id}/apply`, 'POST')).json.count, 1);
  assert.equal((await row(gas)).rule_id, first.id);
});

test('apply: Not in budget outcome, an account limit, money out never goes to an income category, and a disabled rule is refused', async () => {
  const { alex, rule, s, cat, row, parts } = await ready();
  const out = await rule({ pattern: 'savings', field: 'description', outcome: 'excluded', categoryId: null });
  const t = await txn(s, { amountCents: 5000, name: 'Move to SAVINGS' });
  assert.equal((await alex(`/api/budget/rules/${out.id}/apply`, 'POST')).json.count, 1);
  assert.deepEqual([(await row(t)).state, (await row(t)).sorted_by, await parts(t)], ['excluded', 'rule', []]);

  const paid = await rule({ pattern: 'acme', categoryId: cat('Paycheck 1') });
  const pay = await txn(s, { amountCents: -100000, merchant: 'Acme' });
  const charge = await txn(s, { amountCents: 500, merchant: 'Acme' });
  assert.equal((await alex(`/api/budget/rules/${paid.id}/preview`)).json.count, 1, 'only the money in');
  await alex(`/api/budget/rules/${paid.id}/apply`, 'POST');
  assert.equal((await row(pay)).state, 'categorized');
  assert.equal((await row(charge)).state, 'uncategorized');

  await s.db.prepare("INSERT INTO budget_accounts (id, name, sort, created_at, updated_at) VALUES ('acc-a', 'Checking', 0, 'x', 'x'), ('acc-b', 'Visa', 1, 'x', 'x')").run();
  const limited = await rule({ pattern: 'cafe', categoryId: cat('Restaurants'), accountId: 'acc-b' });
  const onA = await txn(s, { amountCents: 100, merchant: 'Cafe', accountId: 'acc-a' });
  const onB = await txn(s, { amountCents: 100, merchant: 'Cafe', accountId: 'acc-b' });
  await alex(`/api/budget/rules/${limited.id}/apply`, 'POST');
  assert.deepEqual([(await row(onA)).state, (await row(onB)).state], ['uncategorized', 'categorized']);

  await alex(`/api/budget/rules/${limited.id}`, 'PATCH', { version: 1, enabled: false });
  const refused = await alex(`/api/budget/rules/${limited.id}/apply`, 'POST');
  assert.equal(refused.status, 400);
  assert.equal((await alex(`/api/budget/rules/${limited.id}/preview`)).json.count, 0);
  assert.equal((await alex('/api/budget/rules/nope/apply', 'POST')).status, 404);
  assert.equal((await alex('/api/budget/rules/nope/preview')).status, 404);
});

test('apply sorts more rows than one statement can hold, in one change', async () => {
  const { alex, rule, s } = await ready();
  const r = await rule();
  for (let i = 0; i < 130; i++) await txn(s, { amountCents: 100 + i, merchant: 'Costco' });
  const rev = (await alex('/api/budget/rev')).json.rev;
  assert.equal((await alex(`/api/budget/rules/${r.id}/apply`, 'POST')).json.count, 130);
  assert.equal((await alex('/api/budget/rev')).json.rev, rev + 1);
  assert.equal((await rawRows(s, 'budget_splits')).length, 130);
  assert.equal((await alex(`/api/budget/rules/${r.id}/preview`)).json.count, 0);
});

test('deleting a rule keeps what it sorted, and forgets the link', async () => {
  const { alex, rule, s, row } = await ready();
  const r = await rule();
  const t = await txn(s, { amountCents: 100, merchant: 'Costco' });
  await alex(`/api/budget/rules/${r.id}/apply`, 'POST');
  await alex(`/api/budget/rules/${r.id}`, 'DELETE');
  assert.deepEqual([(await row(t)).state, (await row(t)).rule_id, (await row(t)).sorted_by], ['categorized', null, 'rule']);
});
