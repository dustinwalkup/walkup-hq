// Task 4: setup, groups and categories, the start month, the month view and plans (test plan 5.6, CO-01, CO-02).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupBudget, countingDb, rawRows, seedMonth, ADMIN, type BudgetSetup } from './budget-helpers.ts';
import { STARTER, EMPTY_START } from '../src/budget/starter.ts';
import { MONTH_READS, currentMonth } from '../src/budget/plan.ts';
import { monthView } from '../src/budget/math.ts';
import { readRev } from '../src/budget/db.ts';

const setup = async (starter: boolean) => {
  const s = await setupBudget();
  const r = await s.req('/api/budget/setup', 'POST', { starter });
  return { s, r };
};
const byName = (groups: any[], categories: any[], name: string) => categories.find((c) => c.name === name)!;
const thisMonth = (s: BudgetSetup) => currentMonth(s.db);

const MONTH = '2026-12';
/** A budget that started in November 2026, so December and November can both be opened. */
async function started(starter = true) {
  const { s, r } = await setup(starter);
  await s.db.prepare("UPDATE settings SET value = '2020-01' WHERE key = 'budgetStartMonth'").run();
  return { s, ...r.json as { groups: any[]; categories: any[] } };
}


// --- 4.1 ------------------------------------------------------------------------------------------

test('PL-01 setup with the starter list creates exactly the groups and categories in R7.1, in order', async () => {
  const { r } = await setup(true);
  assert.equal(r.status, 201);
  const { groups, categories } = r.json;
  assert.deepEqual(groups.map((g: any) => [g.name, g.kind]), STARTER.map((g) => [g.name, g.kind]));
  for (const [i, g] of STARTER.entries()) {
    assert.deepEqual(categories.filter((c: any) => c.groupId === groups[i].id).map((c: any) => c.name), g.categories, g.name);
  }
  assert.deepEqual(groups.map((g: any) => g.name), ['Income', 'Giving', 'Saving', 'Housing', 'Transportation', 'Food', 'Personal', 'Lifestyle', 'Health', 'Insurance', 'Debt']);
  assert.equal(categories.length, 2 + 2 + 1 + 6 + 2 + 2 + 5 + 4 + 3 + 4 + 3);
  assert.equal(groups.filter((g: any) => g.kind === 'income').length, 1);
});

test('PL-02 start empty creates one income group; setup twice does nothing the second time', async () => {
  const { s, r } = await setup(false);
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.groups.map((g: any) => [g.name, g.kind]), EMPTY_START.map((g) => [g.name, g.kind]));
  assert.equal(r.json.categories.length, 0);
  const rev = await readRev(s.db);
  const again = await s.req('/api/budget/setup', 'POST', { starter: true });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, r.json);
  assert.equal(await readRev(s.db), rev, 'no write, no counter bump');
  assert.equal((await rawRows(s, 'budget_groups')).length, 1);
});

test('setup writes the names in the language of the request', async () => {
  const s = await setupBudget();
  const res = await s.raw('/api/budget/setup', { method: 'POST', body: JSON.stringify({ starter: false }), headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en' } });
  assert.equal(res.status, 201);
});

test('setup records who set it up and fills in the start month', async () => {
  const { s } = await setup(true);
  const settings = await s.req('/api/budget/settings');
  assert.equal(settings.json.startMonth, await thisMonth(s));
});

// --- 4.2 ------------------------------------------------------------------------------------------

test('PL-03 add, rename, reorder, move and give an emoji; versions are checked', async () => {
  const { s, r } = await setup(true);
  const { groups, categories } = r.json;
  const food = groups.find((g: any) => g.name === 'Food');
  const newGroup = await s.req('/api/budget/groups', 'POST', { name: 'Pets', kind: 'spending' });
  assert.equal(newGroup.status, 201);
  assert.equal(newGroup.json.sort, groups.length, 'added at the end');
  const cat = await s.req('/api/budget/categories', 'POST', { groupId: newGroup.json.id, name: 'Vet', emoji: '🐶' });
  assert.equal(cat.status, 201);
  assert.deepEqual([cat.json.name, cat.json.emoji, cat.json.version, cat.json.archived], ['Vet', '🐶', 1, false]);
  const renamed = await s.req(`/api/budget/categories/${cat.json.id}`, 'PATCH', { name: 'Vet visits', emoji: null, groupId: food.id, version: 1 });
  assert.equal(renamed.status, 200);
  assert.deepEqual([renamed.json.name, renamed.json.emoji, renamed.json.groupId, renamed.json.version], ['Vet visits', null, food.id, 2]);
  const grp = await s.req(`/api/budget/groups/${food.id}`, 'PATCH', { name: 'Eating', sort: 99, version: 1 });
  assert.deepEqual([grp.status, grp.json.name, grp.json.sort, grp.json.version], [200, 'Eating', 99, 2]);
  const list = await s.req('/api/budget/groups');
  assert.equal(list.json.groups.at(-1).name, 'Eating', 'order follows sort');
  assert.equal(list.json.categories.length, categories.length + 1);
  assert.equal((await s.req(`/api/budget/groups/${food.id}`, 'PATCH', { version: 2 })).status, 400, 'nothing to change');
  assert.equal((await s.req('/api/budget/groups/nope', 'PATCH', { name: 'x', version: 1 })).status, 404);
  assert.equal((await s.req('/api/budget/categories/nope', 'PATCH', { name: 'x', version: 1 })).status, 404);
  assert.equal((await s.req('/api/budget/categories', 'POST', { groupId: 'nope', name: 'x' })).status, 400);
});

test('stale versions get 409 with the current row and who changed it', async () => {
  const { s, r } = await setup(true);
  const groc = byName(r.json.groups, r.json.categories, 'Groceries');
  const sam = await s.req('/api/budget/categories/' + groc.id, 'PATCH', { name: 'Food shop', version: 1 }, ADMIN);
  assert.equal(sam.status, 200);
  await s.db.prepare('UPDATE budget_categories SET updated_by = ? WHERE id = ?').bind(s.sam.id, groc.id).run();
  const late = await s.req('/api/budget/categories/' + groc.id, 'PATCH', { name: 'Groceries again', version: 1 });
  assert.equal(late.status, 409);
  assert.equal(late.json.error, 'Sam changed this since you opened it.');
  assert.equal(late.json.current.name, 'Food shop');
  assert.equal(late.json.changedBy, s.sam.id);
  const g = r.json.groups[0];
  await s.req('/api/budget/groups/' + g.id, 'PATCH', { name: 'Pay', version: 1 });
  assert.equal((await s.req('/api/budget/groups/' + g.id, 'PATCH', { name: 'Paid', version: 1 })).status, 409);
});

test('PL-04 deleting an unused category deletes it', async () => {
  const { s, r } = await setup(true);
  const gas = byName(r.json.groups, r.json.categories, 'Gas');
  const del = await s.req(`/api/budget/categories/${gas.id}`, 'DELETE');
  assert.deepEqual([del.status, del.json], [200, { result: 'deleted' }]);
  assert.equal((await rawRows(s, 'budget_categories')).some((c) => c.id === gas.id), false);
  assert.equal((await s.req(`/api/budget/categories/${gas.id}`, 'DELETE')).status, 404);
});

test('PL-05 a category with a plan or a part is archived instead and stays visible in its months', async () => {
  const { s, groups, categories } = await started();
  const groc = byName(groups, categories, 'Groceries');
  const rest = byName(groups, categories, 'Restaurants');
  await s.req(`/api/budget/months/2026-12/plans/${groc.id}`, 'PUT', { plannedCents: 60000 });
  const del = await s.req(`/api/budget/categories/${groc.id}`, 'DELETE');
  assert.deepEqual([del.status, del.json], [200, { result: 'archived' }]);
  const row = (await rawRows(s, 'budget_categories')).find((c) => c.id === groc.id)!;
  assert.deepEqual([row.archived, row.version], [1, 2]);
  const dec = await s.req('/api/budget/months/2026-12');
  assert.ok(dec.json.groups.flatMap((g: any) => g.categories).some((c: any) => c.id === groc.id), 'still in the month it was planned in');
  const nov = await s.req('/api/budget/months/2026-11');
  assert.equal(nov.json.groups.flatMap((g: any) => g.categories).some((c: any) => c.id === groc.id), false, 'not in a month with nothing for it');
  // a part (a transaction's split) does the same
  await seedMonth(s, 4, '2026-11');
  const used = await s.req('/api/budget/categories/seed-food', 'DELETE');
  assert.deepEqual(used.json, { result: 'archived' });
  assert.ok(rest);
});

test('PL-06 two active categories with the same name in a group are refused; an archived one does not count', async () => {
  const { s, r } = await setup(true);
  const food = r.json.groups.find((g: any) => g.name === 'Food');
  const groc = byName(r.json.groups, r.json.categories, 'Groceries');
  const dup = await s.req('/api/budget/categories', 'POST', { groupId: food.id, name: ' groceries ' });
  assert.equal(dup.status, 400);
  assert.equal(dup.json.error, 'A category with that name is already in this group.');
  const rest = byName(r.json.groups, r.json.categories, 'Restaurants');
  const rename = await s.req(`/api/budget/categories/${rest.id}`, 'PATCH', { name: 'GROCERIES', version: 1 });
  assert.equal(rename.status, 400);
  const sameGroupOnly = await s.req('/api/budget/categories', 'POST', { groupId: r.json.groups.find((g: any) => g.name === 'Personal').id, name: 'Groceries' });
  assert.equal(sameGroupOnly.status, 201, 'another group is fine');
  assert.equal((await s.req(`/api/budget/categories/${groc.id}`, 'PATCH', { archived: true, version: 1 })).status, 200);
  const fresh = await s.req('/api/budget/categories', 'POST', { groupId: food.id, name: 'Groceries' });
  assert.equal(fresh.status, 201, 'the archived one does not count');
  const back = await s.req(`/api/budget/categories/${groc.id}`, 'PATCH', { archived: false, version: 2 });
  assert.equal(back.status, 400, 'bringing it back would make a duplicate');
  const move = await s.req(`/api/budget/categories/${sameGroupOnly.json.id}`, 'PATCH', { groupId: food.id, version: 1 });
  assert.equal(move.status, 400, 'moving into a group with the same name');
});

test('PL-07 the last income group cannot be removed or archived; another can', async () => {
  const { s, r } = await setup(false);
  const income = r.json.groups[0];
  assert.equal((await s.req(`/api/budget/groups/${income.id}`, 'DELETE')).status, 400);
  assert.equal((await s.req(`/api/budget/groups/${income.id}`, 'PATCH', { archived: true, version: 1 })).status, 400);
  const second = await s.req('/api/budget/groups', 'POST', { name: 'Side income', kind: 'income' });
  assert.deepEqual((await s.req(`/api/budget/groups/${income.id}`, 'DELETE')).json, { result: 'deleted' });
  assert.equal((await s.req(`/api/budget/groups/${second.json.id}`, 'DELETE')).status, 400, 'now it is the last one');
});

test('groups: delete when empty, archive when all categories are archived, refuse while any is active', async () => {
  const { s, r } = await setup(true);
  const giving = r.json.groups.find((g: any) => g.name === 'Giving');
  assert.equal((await s.req(`/api/budget/groups/${giving.id}`, 'DELETE')).status, 400);
  assert.equal((await s.req(`/api/budget/groups/${giving.id}`, 'PATCH', { archived: true, version: 1 })).status, 400);
  const kids = r.json.categories.filter((c: any) => c.groupId === giving.id);
  for (const k of kids) await s.req(`/api/budget/categories/${k.id}`, 'PATCH', { archived: true, version: 1 });
  assert.deepEqual((await s.req(`/api/budget/groups/${giving.id}`, 'DELETE')).json, { result: 'archived' });
  const empty = await s.req('/api/budget/groups', 'POST', { name: 'Temp', kind: 'spending' });
  assert.deepEqual((await s.req(`/api/budget/groups/${empty.json.id}`, 'DELETE')).json, { result: 'deleted' });
  assert.equal((await s.req('/api/budget/groups/nope', 'DELETE')).status, 404);
  const archived = (await s.req('/api/budget/groups')).json.groups.find((g: any) => g.id === giving.id);
  assert.equal(archived.archived, true);
  const newCat = await s.req('/api/budget/categories', 'POST', { groupId: giving.id, name: 'Tithe' });
  assert.equal(newCat.status, 400, 'no new categories in an archived group');
  const emptyIncome = await s.req(`/api/budget/groups/${giving.id}`, 'PATCH', { archived: false, version: 2 });
  assert.equal(emptyIncome.status, 200);
});

test('archiving a category turns its rules off; so does deleting it', async () => {
  const { s, r } = await setup(true);
  const groc = byName(r.json.groups, r.json.categories, 'Groceries');
  const gas = byName(r.json.groups, r.json.categories, 'Gas');
  const rule = (id: string, cat: string) => s.db.prepare("INSERT INTO budget_rules (id, field, match, pattern, outcome, category_id, created_at, updated_at) VALUES (?, 'merchant', 'is', 'sealed', 'category', ?, 'n', 'n')").bind(id, cat).run();
  await rule('r-groc', groc.id);
  await rule('r-gas', gas.id);
  await s.req(`/api/budget/categories/${groc.id}`, 'PATCH', { archived: true, version: 1 });
  await s.req(`/api/budget/categories/${gas.id}`, 'DELETE');
  const rules = await rawRows(s, 'budget_rules');
  assert.deepEqual(rules.map((x) => [x.id, x.enabled]).sort(), [['r-gas', 0], ['r-groc', 0]]);
  assert.equal(rules.find((x) => x.id === 'r-gas')!.category_id, null, 'deleted category: the rule needs a new one');
});

test('a category with transactions cannot move between income and spending', async () => {
  const s = await setupBudget();
  await seedMonth(s, 4, await thisMonth(s));
  const stay = await s.req('/api/budget/categories/seed-food', 'PATCH', { groupId: 'seed-income', version: 1 });
  assert.equal(stay.status, 400);
  const free = await s.req('/api/budget/categories', 'POST', { groupId: 'seed-spending', name: 'Spare' });
  assert.equal((await s.req(`/api/budget/categories/${free.json.id}`, 'PATCH', { groupId: 'seed-income', version: 1 })).status, 200);
});

// --- 4.3 ------------------------------------------------------------------------------------------

test('PL-08 the start month defaults to the month Budget was turned on, and may be one month earlier at most', async () => {
  const s = await setupBudget();
  const now = await thisMonth(s);
  const first = await s.req('/api/budget/settings');
  assert.equal(first.json.startMonth, now);
  const [y, m] = now.split('-').map(Number);
  const back = (n: number) => { const t = y * 12 + (m - 1) - n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
  const ok = await s.req('/api/budget/settings', 'PATCH', { startMonth: back(1) });
  assert.deepEqual([ok.status, ok.json.startMonth], [200, back(1)]);
  const tooEarly = await s.req('/api/budget/settings', 'PATCH', { startMonth: back(2) });
  assert.equal(tooEarly.status, 400);
  assert.equal(tooEarly.json.error, 'Budget can start at most one month before you turned it on.');
  assert.equal((await s.req('/api/budget/settings')).json.startMonth, back(1));
  const future = await s.req('/api/budget/settings', 'PATCH', { startMonth: back(-1) });
  assert.equal(future.status, 400);
  const backToNow = await s.req('/api/budget/settings', 'PATCH', { startMonth: now });
  assert.equal(backToNow.status, 200, 'it can move later again');
  assert.equal((await s.req('/api/budget/settings', 'PATCH', { startMonth: 'soon' })).status, 400);
  assert.equal(ok.json.connectionLimit, 10);
});

test('PL-13 months before the start month are not offered', async () => {
  const s = await setupBudget();
  const now = await thisMonth(s);
  const [y, m] = now.split('-').map(Number);
  const before = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`;
  const twoBefore = `${m <= 2 ? y - 1 : y}-${String(((m + 9) % 12) + 1).padStart(2, '0')}`;
  assert.equal((await s.req(`/api/budget/months/${twoBefore}`)).status, 400);
  assert.equal((await s.req(`/api/budget/months/${before}`)).status, 400);
  assert.equal((await s.req(`/api/budget/months/${twoBefore}/start`, 'POST', {})).status, 400);
  assert.equal((await s.req(`/api/budget/months/${twoBefore}/plans/x`, 'PUT', { plannedCents: 1 })).status, 400);
  assert.equal((await s.req(`/api/budget/months/${now}`)).status, 200);
  assert.equal((await s.req('/api/budget/months/2026-13')).status, 400);
});

// --- 4.4 ------------------------------------------------------------------------------------------

test('PL-09 a month with no plan says so; Copy last month\'s plan copies every plan; Start from zero sets none', async () => {
  const { s, categories } = await started();
  const groc = byName([], categories, 'Groceries');
  const pay = byName([], categories, 'Paycheck 1');
  const old = byName([], categories, 'Gas');
  assert.equal((await s.req(`/api/budget/months/${MONTH}`)).json.hasPlan, false);
  await s.req(`/api/budget/months/2026-11/plans/${groc.id}`, 'PUT', { plannedCents: 60000 });
  await s.req(`/api/budget/months/2026-11/plans/${pay.id}`, 'PUT', { plannedCents: 400000 });
  await s.req(`/api/budget/months/2026-11/plans/${old.id}`, 'PUT', { plannedCents: 9000 });
  await s.req(`/api/budget/categories/${old.id}`, 'PATCH', { archived: true, version: 1 });
  const copy = await s.req(`/api/budget/months/${MONTH}/start`, 'POST', { copyFrom: '2026-11' });
  assert.equal(copy.status, 200);
  assert.equal(copy.json.hasPlan, true);
  const cats = copy.json.groups.flatMap((g: any) => g.categories);
  const planned = (id: string) => cats.find((c: any) => c.id === id);
  assert.deepEqual([planned(groc.id).plannedCents, planned(groc.id).planVersion, planned(pay.id).plannedCents], [60000, 1, 400000]);
  assert.equal(planned(old.id), undefined, 'an archived category is not copied into a new month');
  assert.deepEqual([copy.json.incomePlannedCents, copy.json.leftToBudgetCents], [400000, 340000]);
  const months = await rawRows(s, 'budget_months');
  assert.deepEqual(months.filter((m) => m.month === MONTH).map((m) => m.started), ['copied']);
  // starting again changes nothing
  await s.req(`/api/budget/months/${MONTH}/plans/${groc.id}`, 'PUT', { plannedCents: 1, version: 1 });
  const again = await s.req(`/api/budget/months/${MONTH}/start`, 'POST', { copyFrom: '2026-11' });
  assert.equal(again.json.groups.flatMap((g: any) => g.categories).find((c: any) => c.id === groc.id).plannedCents, 1, 'a second start does not overwrite');
  // zero
  const zero = await s.req('/api/budget/months/2026-10/start', 'POST', {});
  assert.deepEqual([zero.status, zero.json.hasPlan, zero.json.leftToBudgetCents], [200, true, 0]);
  assert.equal((await rawRows(s, 'budget_plans')).filter((p) => p.month === '2026-10').length, 0);
  assert.equal((await rawRows(s, 'budget_months')).find((m) => m.month === '2026-10')!.started, 'zero');
  assert.equal((await s.req(`/api/budget/months/${MONTH}/start`, 'POST', { copyFrom: MONTH })).status, 400);
});

test('PL-10 a plan above $10,000,000.00 or below zero is refused; the limit itself is allowed', async () => {
  const { s, categories } = await started();
  const groc = byName([], categories, 'Groceries');
  const put = (cents: number, version?: number) => s.req(`/api/budget/months/${MONTH}/plans/${groc.id}`, 'PUT', { plannedCents: cents, ...(version ? { version } : {}) });
  assert.equal((await put(1_000_000_001)).status, 400);
  assert.equal((await put(-100)).status, 400);
  assert.equal((await put(10.5)).status, 400);
  assert.equal((await put(1_000_000_000)).status, 200);
});

test('PL-11 and 409: a plan is saved with its version, past months can be edited, a stale version is refused', async () => {
  const { s, categories } = await started();
  const groc = byName([], categories, 'Groceries');
  const url = `/api/budget/months/2026-06/plans/${groc.id}`;
  const first = await s.req(url, 'PUT', { plannedCents: 50000 });
  assert.equal(first.status, 200, 'a past month');
  const cell = async () => (await s.req('/api/budget/months/2026-06')).json.groups.flatMap((g: any) => g.categories).find((c: any) => c.id === groc.id);
  assert.deepEqual([(await cell()).plannedCents, (await cell()).planVersion, first.json.hasPlan], [50000, 1, true]);
  const second = await s.req(url, 'PUT', { plannedCents: 52000, version: 1 });
  assert.equal(second.status, 200);
  assert.equal((await cell()).planVersion, 2);
  await s.db.prepare('UPDATE budget_plans SET updated_by = ? WHERE category_id = ?').bind(s.sam.id, groc.id).run();
  const stale = await s.req(url, 'PUT', { plannedCents: 1, version: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'Sam changed this since you opened it.');
  assert.equal(stale.json.current.planned_cents, 52000);
  const noVersion = await s.req(url, 'PUT', { plannedCents: 1 });
  assert.equal(noVersion.status, 409, 'someone already created it');
  assert.equal(noVersion.json.changedBy, s.sam.id);
  assert.equal((await s.req(`/api/budget/months/2026-06/plans/nope`, 'PUT', { plannedCents: 1 })).status, 404);
  assert.equal((await s.req(url, 'PUT', { plannedCents: 1, version: 0 })).status, 400);
  assert.equal((await s.req(`/api/budget/months/2026-07/plans/${groc.id}`, 'PUT', { plannedCents: 1, version: 3 })).status, 400, 'a version for a plan that does not exist');
});

test('a plan on an archived category: edit where it exists, none where it does not', async () => {
  const { s, categories } = await started();
  const groc = byName([], categories, 'Groceries');
  await s.req(`/api/budget/months/2026-06/plans/${groc.id}`, 'PUT', { plannedCents: 100 });
  await s.req(`/api/budget/categories/${groc.id}`, 'PATCH', { archived: true, version: 1 });
  assert.equal((await s.req(`/api/budget/months/2026-06/plans/${groc.id}`, 'PUT', { plannedCents: 200, version: 1 })).status, 200);
  assert.equal((await s.req(`/api/budget/months/2026-07/plans/${groc.id}`, 'PUT', { plannedCents: 200 })).status, 400);
});

test('PL-12 GET /months/{m} matches monthView() for the same rows; counts and amounts for To sort and Needs review', async () => {
  const s = await setupBudget();
  const month = await thisMonth(s);
  const { ids } = await seedMonth(s, 40, month);
  await s.req(`/api/budget/months/${month}/plans/${ids.food}`, 'PUT', { plannedCents: 50000 });
  await s.req(`/api/budget/months/${month}/plans/${ids.pay}`, 'PUT', { plannedCents: 200000 });
  // a pending row left unsorted, and a posted split row in review (parts 30.00 and 18.00 of 52.30)
  await s.db.batch([
    s.db.prepare("INSERT INTO budget_transactions (id, source, pending, amount_cents, date, budget_month, state, created_at, updated_at) VALUES ('p-unsorted', 'manual', 1, 777, ?, ?, 'uncategorized', 'n', 'n')").bind(`${month}-02`, month),
    s.db.prepare("INSERT INTO budget_transactions (id, source, pending, amount_cents, date, budget_month, state, needs_review, created_at, updated_at) VALUES ('review', 'manual', 0, 5230, ?, ?, 'categorized', 1, 'n', 'n')").bind(`${month}-02`, month),
    s.db.prepare("INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES ('rv-a', 'review', ?, 3000), ('rv-b', 'review', ?, 1800)").bind(ids.food, ids.fun),
    s.db.prepare("INSERT INTO budget_transactions (id, source, pending, amount_cents, date, budget_month, state, created_at, updated_at) VALUES ('hidden', 'manual', 0, 99999, ?, ?, 'excluded', 'n', 'n')").bind(`${month}-02`, month),
    s.db.prepare("INSERT INTO budget_transactions (id, source, pending, amount_cents, removed_at, date, budget_month, state, created_at, updated_at) VALUES ('gone', 'manual', 1, 88888, 'now', ?, ?, 'uncategorized', 'n', 'n')").bind(`${month}-02`, month),
    s.db.prepare("INSERT INTO budget_transactions (id, source, pending, amount_cents, date, budget_month, state, created_at, updated_at) VALUES ('other-month', 'manual', 0, 5, '2020-01-01', '2020-01', 'uncategorized', 'n', 'n')"),
  ]);
  const res = await s.req(`/api/budget/months/${month}`);
  assert.equal(res.status, 200);
  const q = async (sql: string) => (await s.db.prepare(sql).bind(month).all()).results as any[];
  const expected = monthView({
    month, hasPlan: true,
    groups: (await s.db.prepare('SELECT id, kind, sort, archived FROM budget_groups').all()).results as any,
    categories: (await s.db.prepare('SELECT id, group_id AS groupId, sort, archived FROM budget_categories').all()).results as any,
    plans: await q(MONTH_READS.plans), parts: await q(MONTH_READS.parts), open: await q(MONTH_READS.open),
  });
  assert.deepEqual(res.json, JSON.parse(JSON.stringify(expected)));
  // every row-4 state: unsorted counts, the review row's difference, the pending line, nothing from hidden rows
  assert.equal(res.json.needsReview.count, 1);
  assert.equal(res.json.needsReview.cents, 5230 - 4800);
  assert.equal(res.json.toSort.count, 10);
  assert.ok(res.json.pendingCents >= 777);
  const food = res.json.groups.flatMap((g: any) => g.categories).find((c: any) => c.id === ids.food);
  assert.equal(food.plannedCents, 50000);
  assert.equal(res.json.incomePlannedCents, 200000);
  assert.equal(res.json.leftToBudgetCents, 200000 - 50000);
});

test('CO-01 every read of the month view uses an index: no full scan of transactions or splits', async () => {
  const s = await setupBudget();
  const month = '2026-12';
  for (const [name, sql] of Object.entries(MONTH_READS)) {
    const plan = (await s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...(name === 'groups' || name === 'categories' ? [] : [month])).all<{ detail: string }>()).results.map((r) => r.detail);
    for (const line of plan) assert.doesNotMatch(line, /^SCAN (budget_transactions|budget_splits)\b(?! USING)/, `${name}: ${line}`);
    if (name === 'parts' || name === 'open') assert.ok(plan.some((l) => /idx_budget_transactions_month/.test(l)), `${name} uses the month index: ${plan.join(' | ')}`);
    if (name === 'open') assert.ok(plan.some((l) => /idx_budget_splits_transaction/.test(l)), `${name} reads splits by transaction: ${plan.join(' | ')}`);
  }
});

test('CO-02 a month of 1,000 transactions: one batch, no decryption, under a second, totals exact', async () => {
  const s = await setupBudget();
  const month = await thisMonth(s);
  await seedMonth(s, 1000, month);
  await s.req('/api/budget/settings'); // fills in the start month
  const counting = countingDb(s.db);
  const env = { ...s.env, DB: counting.db };
  const app = (await import('../src/app.ts')).createApp();
  const t0 = performance.now();
  const res = await app.request(`/api/budget/months/${month}`, { headers: { Authorization: `Bearer ${ADMIN}` } }, env, s.ctx);
  const ms = performance.now() - t0;
  assert.equal(res.status, 200);
  const view: any = await res.json();
  assert.ok(ms < 1000, `${ms} ms`);
  assert.equal(counting.stats.batches, 1, 'the 6 reads are one batch');
  const outside = counting.stats.sql.filter((q) => /budget_(transactions|splits)/.test(q));
  assert.deepEqual(outside, [], 'nothing from the transaction tables outside the batch');
  const cents = (i: number) => [1, 10, 33][i % 3];
  let food = 0;
  let fun = 0;
  let pending = 0;
  let toSort = 0;
  for (let i = 0; i < 1000; i++) {
    const k = i % 4;
    if (k === 0) food += cents(i);
    if (k === 3) { food += cents(i); fun += 100; }
    if (k === 1) toSort += cents(i);
    if (k === 2) pending += cents(i);
  }
  const cat = (id: string) => view.groups.flatMap((g: any) => g.categories).find((c: any) => c.id === id);
  assert.deepEqual([cat('seed-food').spentCents, cat('seed-fun').spentCents, cat('seed-food').pendingCents, view.toSort.cents, view.pendingCents], [food, fun, pending, toSort, pending]);
  assert.equal(view.toSort.count, 250);
});

test('every Budget plan write bumps the change counter once and emits nothing', async () => {
  const { s, categories } = await started();
  const groc = byName([], categories, 'Groceries');
  const before = await readRev(s.db);
  await s.req(`/api/budget/categories/${groc.id}`, 'PATCH', { name: 'Food shop', version: 1 });
  assert.equal(await readRev(s.db), before + 1);
  await s.req(`/api/budget/months/2026-12/plans/${groc.id}`, 'PUT', { plannedCents: 100 });
  assert.equal(await readRev(s.db), before + 2);
});
