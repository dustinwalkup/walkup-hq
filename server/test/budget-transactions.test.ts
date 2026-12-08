// Tasks 5.1 to 5.3: manual transactions, sorting, the list and search (test plan 5.7, TX-01 to TX-15, CC-01, CC-04).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupBudget, callers, openSession, rawRows, txn, countingDb, ADMIN } from './budget-helpers.ts';
import { readRev } from '../src/budget/db.ts';

const MONTH = '2026-12';
/** A budget with the starter list, open from 2020 so any test month is allowed, and Alex's own phone. */
async function ready(opts: Parameters<typeof setupBudget>[0] = {}) {
  const s = await setupBudget(opts);
  const k = await callers(s);
  const setup = await s.req('/api/budget/setup', 'POST', { starter: true }, k.alexOwn);
  assert.equal(setup.status, 201);
  await s.db.prepare("UPDATE settings SET value = '2020-01' WHERE key = 'budgetStartMonth'").run();
  const cat = (name: string) => (setup.json.categories as any[]).find((c) => c.name === name)!.id as string;
  const alex = (path: string, method = 'GET', body?: unknown) => s.req(path, method, body, k.alexOwn);
  return { s, k, cat, alex };
}
const month = async (alex: Awaited<ReturnType<typeof ready>>['alex'], m = MONTH) => (await alex(`/api/budget/months/${m}`)).json;
const spent = (view: any, categoryId: string) => view.groups.flatMap((g: any) => g.categories).find((c: any) => c.id === categoryId).spentCents as number;
const hand = (over: Record<string, unknown> = {}) => ({ date: '2026-12-10', amountCents: 1250, name: 'Farmers market', ...over });

// --- 5.1 ------------------------------------------------------------------------------------------

test('TX-01 add by hand: $12.50 out in Groceries is "Added by hand", added by Alex, and counts', async () => {
  const { alex, cat, s } = await ready();
  const r = await alex('/api/budget/transactions', 'POST', hand({ splits: [{ categoryId: cat('Groceries'), amountCents: 1250 }], note: 'cash' }));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.source, 'manual');
  assert.equal(r.json.accountId, null);
  assert.equal(r.json.createdBy, s.alex.id);
  assert.deepEqual([r.json.state, r.json.sortedBy, r.json.pending, r.json.budgetMonth, r.json.name, r.json.note], ['categorized', 'person', false, MONTH, 'Farmers market', 'cash']);
  assert.equal(spent(await month(alex), cat('Groceries')), 1250);
});

test('TX-01 without parts the row starts Uncategorized and counts in "to sort"', async () => {
  const { alex } = await ready();
  const r = await alex('/api/budget/transactions', 'POST', hand());
  assert.deepEqual([r.status, r.json.state, r.json.sortedBy, r.json.splits], [201, 'uncategorized', null, []]);
  assert.deepEqual((await month(alex)).toSort, { count: 1, cents: 1250 });
});

test('TX-01 money in is stored negative, the way Plaid stores it', async () => {
  const { alex, cat, s } = await ready();
  const r = await alex('/api/budget/transactions', 'POST', hand({ amountCents: -5000, name: 'Refund', splits: [{ categoryId: cat('Groceries'), amountCents: -5000 }] }));
  assert.equal(r.status, 201);
  assert.equal(r.json.amountCents, -5000);
  assert.equal((await rawRows(s, 'budget_transactions'))[0].amount_cents, -5000);
  assert.equal(spent(await month(alex), cat('Groceries')), -5000);
});

test('CC-04 "Added by" is the member of a passkey session, and nobody for a PIN session or the setup key', async () => {
  const { s, k, cat } = await ready();
  const post = (key: string, token?: string) => s.raw('/api/budget/transactions', { method: 'POST', body: JSON.stringify(hand({ splits: [{ categoryId: cat('Groceries'), amountCents: 1250 }] })), headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Budget-Session': token } : {}) } }, key);
  const pin = await openSession(s, k.wall, 'pin');
  assert.equal(((await (await post(k.wall, pin)).json()) as any).createdBy, null);
  const { __resetVerifiers } = await import('../src/webauthn.ts');
  try {
    const pass = await openSession(s, k.noOwner, 'passkey');
    assert.equal(((await (await post(k.noOwner, pass)).json()) as any).createdBy, s.alex.id);
  } finally { __resetVerifiers(); }
  assert.equal(((await (await post(ADMIN)).json()) as any).createdBy, null);
});

test('TX-02 edit a row added by hand: amount, date, words; a single part follows the amount', async () => {
  const { alex, cat } = await ready();
  const made = (await alex('/api/budget/transactions', 'POST', hand({ splits: [{ categoryId: cat('Groceries'), amountCents: 1250 }] }))).json;
  const r = await alex(`/api/budget/transactions/${made.id}`, 'PATCH', { version: made.version, amountCents: 1800, name: 'Farmers market (big)', merchant: 'Stall 4', date: '2026-12-11' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.amountCents, r.json.name, r.json.merchant, r.json.date, r.json.version], [1800, 'Farmers market (big)', 'Stall 4', '2026-12-11', 2]);
  assert.deepEqual(r.json.splits.map((p: any) => [p.categoryId, p.amountCents]), [[cat('Groceries'), 1800]]);
  assert.equal(spent(await month(alex), cat('Groceries')), 1800);
  // A new date in another month puts the row in that month.
  const moved = (await alex(`/api/budget/transactions/${made.id}`, 'PATCH', { version: 2, date: '2026-11-30' })).json;
  assert.equal(moved.budgetMonth, '2026-11');
});

test('TX-02 two parts and a new amount: refused with the difference until they add up', async () => {
  const { alex, cat } = await ready();
  const made = (await alex('/api/budget/transactions', 'POST', hand({ amountCents: 3000, splits: [{ categoryId: cat('Groceries'), amountCents: 2000 }, { categoryId: cat('Restaurants'), amountCents: 1000 }] }))).json;
  const r = await alex(`/api/budget/transactions/${made.id}`, 'PATCH', { version: 1, amountCents: 3500 });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /add up to \$30\.00; the purchase is \$35\.00 \(\$5\.00 left\)/);
});

test('TX-02 delete a row added by hand: gone, with its parts, and the totals follow', async () => {
  const { alex, cat, s } = await ready();
  const made = (await alex('/api/budget/transactions', 'POST', hand({ splits: [{ categoryId: cat('Groceries'), amountCents: 1250 }] }))).json;
  const rev = await readRev(s.db);
  assert.equal((await alex(`/api/budget/transactions/${made.id}`, 'DELETE')).status, 204);
  assert.equal(await readRev(s.db), rev + 1);
  assert.deepEqual([(await rawRows(s, 'budget_transactions')).length, (await rawRows(s, 'budget_splits')).length], [0, 0]);
  assert.equal(spent(await month(alex), cat('Groceries')), 0);
  assert.equal((await alex(`/api/budget/transactions/${made.id}`, 'DELETE')).status, 404);
});

test('TX-03 an imported transaction cannot be deleted or edited (403), and the words offer Not in budget', async () => {
  const { alex, s } = await ready();
  const bank = await txn(s, { amountCents: 4200, name: 'GROCERY STORE' });
  const del = await alex(`/api/budget/transactions/${bank}`, 'DELETE');
  assert.equal(del.status, 403);
  assert.match(del.json.error, /Not in budget/);
  const edit = await alex(`/api/budget/transactions/${bank}`, 'PATCH', { version: 1, amountCents: 1 });
  assert.equal(edit.status, 403);
  assert.equal((await rawRows(s, 'budget_transactions')).length, 1);
  assert.equal((await alex('/api/budget/transactions/nope', 'DELETE')).status, 404);
});

test('TX-04 the description, merchant and note are sealed in the raw row; amount, date and category stay plain', async () => {
  const { alex, cat, s } = await ready();
  await alex('/api/budget/transactions', 'POST', hand({ name: 'SENTINEL-NAME', merchant: 'SENTINEL-MERCHANT', note: 'SENTINEL-NOTE', splits: [{ categoryId: cat('Groceries'), amountCents: 1250 }] }));
  const row = (await rawRows(s, 'budget_transactions'))[0];
  for (const col of ['details', 'note']) assert.match(String(row[col]), /^enc:v1:/, col);
  assert.equal(JSON.stringify(row).includes('SENTINEL'), false);
  assert.deepEqual([row.amount_cents, row.date, row.budget_month], [1250, '2026-12-10', MONTH]);
  assert.equal((await rawRows(s, 'budget_splits'))[0].category_id, cat('Groceries'));
  // Editing seals again, and the opened row comes back.
  const r = await alex(`/api/budget/transactions/${row.id}`, 'PATCH', { version: 1, note: 'SENTINEL-NOTE-2', name: 'SENTINEL-NAME-2' });
  assert.equal(r.json.note, 'SENTINEL-NOTE-2');
  assert.equal(JSON.stringify(await rawRows(s, 'budget_transactions')).includes('SENTINEL'), false);
});

test('TX-05 without ENCRYPTION_KEY: 500 with the setup guidance, and nothing is stored', async () => {
  const { alex, s } = await ready({ env: { ENCRYPTION_KEY: undefined } });
  const r = await alex('/api/budget/transactions', 'POST', hand());
  assert.equal(r.status, 500);
  assert.match(r.json.error, /ENCRYPTION_KEY|encryption/i);
  assert.deepEqual(await rawRows(s, 'budget_transactions'), []);
});

test('a manual row: bad input is refused in plain words', async () => {
  const { alex, cat } = await ready();
  const post = (body: unknown) => alex('/api/budget/transactions', 'POST', body);
  assert.equal((await post(hand({ amountCents: 0 }))).status, 400);
  assert.equal((await post(hand({ amountCents: 12.5 }))).status, 400);
  assert.equal((await post(hand({ date: '12/10/2026' }))).status, 400);
  assert.equal((await post(hand({ name: '   ' }))).status, 400);
  assert.equal((await post(hand({ splits: [] }))).status, 400);
  assert.equal((await post(hand({ accountId: 'no-such-account' }))).status, 404);
  const wrong = await post(hand({ splits: [{ categoryId: cat('Groceries'), amountCents: 1000 }] }));
  assert.equal(wrong.status, 400);
  assert.match(wrong.json.error, /\$10\.00; the purchase is \$12\.50 \(\$2\.50 left\)/);
  assert.equal((await post(hand({ splits: [{ categoryId: 'gone', amountCents: 1250 }] }))).status, 400);
  assert.equal((await post(hand({ date: '2019-05-01' }))).status, 400, 'before the start month');
});

// --- 5.2 ------------------------------------------------------------------------------------------

const patch = (alex: Awaited<ReturnType<typeof ready>>['alex'], id: string, body: Record<string, unknown>) => alex(`/api/budget/transactions/${id}`, 'PATCH', body);

test('TX-06 one category counts the whole amount and the row is sorted by a person', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 4799, name: 'LUIGIS' });
  const r = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Restaurants'), amountCents: 4799 }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual([r.json.state, r.json.sortedBy, r.json.version], ['categorized', 'person', 2]);
  const view = await month(alex);
  assert.equal(spent(view, cat('Restaurants')), 4799);
  assert.deepEqual(view.toSort, { count: 0, cents: 0 });
  assert.equal((await rawRows(s, 'budget_transactions'))[0].sorted_by, 'person');
});

test('parts must add up exactly, and income categories only take money in', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 4800 });
  const short = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 4799 }] });
  assert.equal(short.status, 400);
  assert.equal(short.json.error, 'The parts add up to $47.99; the purchase is $48.00 ($0.01 left).');
  const over = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 3000 }, { categoryId: cat('Restaurants'), amountCents: 2000 }] });
  assert.match(over.json.error, /too much/);
  const income = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Paycheck 1'), amountCents: 4800 }] });
  assert.equal(income.json.error, 'Income categories only take money coming in.');
  assert.equal((await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 0 }] })).status, 400);
  assert.equal((await patch(alex, id, { version: 1, splits: [] })).status, 400);
  assert.equal((await patch(alex, id, { version: 1, splits: [{ categoryId: 'gone', amountCents: 4800 }] })).status, 400);
  assert.equal((await rawRows(s, 'budget_splits')).length, 0, 'a refused sort writes nothing');
  const ok = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 3000 }, { categoryId: cat('Restaurants'), amountCents: 1800 }] });
  assert.equal(ok.status, 200);
  const view = await month(alex);
  assert.deepEqual([spent(view, cat('Groceries')), spent(view, cat('Restaurants'))], [3000, 1800]);
});

test('RU-14 a split of $2,100.00 in and $100.00 out between income and spending is allowed', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: -200000, name: 'Paycheck minus cash back' });
  const r = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Paycheck 1'), amountCents: -210000 }, { categoryId: cat('Groceries'), amountCents: 10000 }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
});

test('TX-07 Not in budget leaves every total; back to Uncategorized returns it to "to sort"', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 2500, splits: [{ categoryId: cat('Groceries'), amountCents: 2500 }] });
  const out = await patch(alex, id, { version: 1, state: 'excluded' });
  assert.deepEqual([out.json.state, out.json.sortedBy, out.json.splits], ['excluded', 'person', []]);
  const view = await month(alex);
  assert.deepEqual([spent(view, cat('Groceries')), view.toSort.count, view.needsReview.count], [0, 0, 0]);
  assert.equal((await alex(`/api/budget/transactions?filter=not-in-budget`)).json.transactions.length, 1);
  const back = await patch(alex, id, { version: 2, state: 'uncategorized' });
  assert.deepEqual([back.json.state, back.json.sortedBy], ['uncategorized', null]);
  assert.deepEqual((await month(alex)).toSort, { count: 1, cents: 2500 });
  assert.equal((await patch(alex, id, { version: 3, state: 'categorized' })).status, 400, 'a category is needed');
  assert.equal((await patch(alex, id, { version: 3, state: 'excluded', splits: [{ categoryId: cat('Groceries'), amountCents: 2500 }] })).status, 400);
});

test('TX-08 a note of 500 characters is saved, 501 is refused; an empty note clears it', async () => {
  const { alex, s } = await ready();
  const id = await txn(s, { amountCents: 100 });
  assert.equal((await patch(alex, id, { version: 1, note: 'n'.repeat(500) })).json.note?.length, 500);
  const r = await patch(alex, id, { version: 2, note: 'n'.repeat(501) });
  assert.equal(r.status, 400);
  const cleared = await patch(alex, id, { version: 2, note: '  ' });
  assert.equal(cleared.json.note, null);
  assert.equal((await rawRows(s, 'budget_transactions'))[0].note, null);
  // A note leaves the sort alone.
  assert.equal(cleared.json.state, 'uncategorized');
});

test('TX-09 move a row one month back or forward; two months is refused; start month limits it', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 1000, date: '2026-12-15', splits: [{ categoryId: cat('Groceries'), amountCents: 1000 }] });
  const back = await patch(alex, id, { version: 1, budgetMonth: '2026-11' });
  assert.deepEqual([back.status, back.json.budgetMonth], [200, '2026-11']);
  assert.equal(spent(await month(alex, '2026-11'), cat('Groceries')), 1000);
  assert.equal(spent(await month(alex, MONTH), cat('Groceries')), 0);
  assert.equal((await rawRows(s, 'budget_transactions'))[0].month_moved, 1);
  assert.equal((await patch(alex, id, { version: 2, budgetMonth: '2027-01' })).json.budgetMonth, '2027-01', 'one forward from the date, not from where it was moved');
  assert.equal((await patch(alex, id, { version: 3, budgetMonth: '2026-10' })).status, 400);
  assert.equal((await patch(alex, id, { version: 3, budgetMonth: '2027-02' })).status, 400);
  const home = await patch(alex, id, { version: 3, budgetMonth: MONTH });
  assert.equal(home.json.budgetMonth, MONTH);
  assert.equal((await rawRows(s, 'budget_transactions'))[0].month_moved, 0);
  await s.db.prepare("UPDATE settings SET value = '2026-12' WHERE key = 'budgetStartMonth'").run();
  assert.equal((await patch(alex, id, { version: 4, budgetMonth: '2026-11' })).status, 400, 'before the start month');
});

test('MA-15 a row moved to the next month counts there only: spent, income received, group totals, To sort and the pending line, in both months', async () => {
  const { alex, cat, s } = await ready();
  const group = (view: any, categoryId: string) => view.groups.find((g: any) => g.categories.some((c: any) => c.id === categoryId));
  const bought = await txn(s, { amountCents: 4000, date: '2026-12-31', splits: [{ categoryId: cat('Groceries'), amountCents: 4000 }] });
  const paid = await txn(s, { amountCents: -90000, date: '2026-12-30', splits: [{ categoryId: cat('Paycheck 1'), amountCents: -90000 }] });
  const open = await txn(s, { amountCents: 700, date: '2026-12-29' });
  const holding = await txn(s, { amountCents: 2500, date: '2026-12-31', pending: true, splits: [{ categoryId: cat('Groceries'), amountCents: 2500 }] });
  const dec = await month(alex, MONTH);
  assert.deepEqual([spent(dec, cat('Groceries')), dec.incomeReceivedCents, dec.toSort, dec.pendingCents], [4000, 90000, { count: 1, cents: 700 }, 2500]);
  const groceryGroup = group(dec, cat('Groceries')).spentCents;

  for (const [id, over] of [[bought, {}], [paid, {}], [open, {}], [holding, {}]] as const) {
    const moved = await patch(alex, id, { version: 1, budgetMonth: '2027-01', ...over });
    assert.deepEqual([moved.status, moved.json.budgetMonth, moved.json.date], [200, '2027-01', moved.json.date], JSON.stringify(moved.json));
  }
  const gone = await month(alex, MONTH);
  assert.deepEqual([spent(gone, cat('Groceries')), gone.incomeReceivedCents, gone.toSort, gone.pendingCents, group(gone, cat('Groceries')).spentCents], [0, 0, { count: 0, cents: 0 }, 0, 0], 'nothing is left in the month it came from');
  const jan = await month(alex, '2027-01');
  assert.deepEqual([spent(jan, cat('Groceries')), jan.incomeReceivedCents, jan.toSort, jan.pendingCents, group(jan, cat('Groceries')).spentCents], [4000, 90000, { count: 1, cents: 700 }, 2500, groceryGroup], 'and all of it counts there');
  const rows = (await alex('/api/budget/transactions?month=2027-01')).json.transactions as any[];
  assert.equal(rows.length, 4);
  assert.equal((await alex(`/api/budget/transactions?month=${MONTH}`)).json.transactions.length, 0, 'the list agrees');
  // Moving it back puts everything where it was.
  assert.equal((await patch(alex, bought, { version: 2, budgetMonth: MONTH })).json.budgetMonth, MONTH);
  assert.equal(spent(await month(alex, MONTH), cat('Groceries')), 4000);
  assert.equal(spent(await month(alex, '2027-01'), cat('Groceries')), 0);
});

test('a moved month follows the authorized date, not the posting date', async () => {
  const { alex, s } = await ready();
  const id = await txn(s, { amountCents: 1000, date: '2026-12-01', authorizedDate: '2026-11-30' });
  assert.equal((await patch(alex, id, { version: 1, budgetMonth: '2026-12' })).json.budgetMonth, '2026-12');
  assert.equal((await patch(alex, id, { version: 2, budgetMonth: '2026-10' })).json.budgetMonth, '2026-10');
  assert.equal((await patch(alex, id, { version: 3, budgetMonth: '2027-01' })).status, 400);
});

test('TX-10 a pending row can be sorted ahead of time and still counts zero', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 3000, pending: true });
  assert.deepEqual((await month(alex)).toSort, { count: 0, cents: 0 }, 'pending is never to sort');
  const r = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 3000 }], note: 'tip coming' });
  assert.equal(r.status, 200);
  const view = await month(alex);
  assert.equal(spent(view, cat('Groceries')), 0);
  const groceries = view.groups.flatMap((g: any) => g.categories).find((c: any) => c.id === cat('Groceries'));
  assert.equal(groceries.pendingCents, 3000);
});

test('TX-11 fixing a row in review with "add the difference to Groceries" clears the review', async () => {
  const { alex, cat, s } = await ready();
  // The bank changed the amount to $50 after the row was split $30 + $15.
  const id = await txn(s, { amountCents: 5000, needsReview: true, splits: [{ categoryId: cat('Groceries'), amountCents: 3000 }, { categoryId: cat('Restaurants'), amountCents: 1500 }] });
  let view = await month(alex);
  assert.deepEqual(view.needsReview, { count: 1, cents: 500 });
  assert.equal((await alex('/api/budget/transactions?filter=needs-review')).json.transactions.length, 1);
  const r = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 3500 }, { categoryId: cat('Restaurants'), amountCents: 1500 }] });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.needsReview, false);
  assert.equal((await rawRows(s, 'budget_transactions'))[0].needs_review, 0);
  view = await month(alex);
  assert.deepEqual(view.needsReview, { count: 0, cents: 0 });
  assert.equal(spent(view, cat('Groceries')), 3500);
});

test('TX-12 parts that still do not add up: 400 with the difference, and the row stays in review', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 5000, needsReview: true, splits: [{ categoryId: cat('Groceries'), amountCents: 3000 }, { categoryId: cat('Restaurants'), amountCents: 1500 }] });
  const r = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 3200 }, { categoryId: cat('Restaurants'), amountCents: 1500 }] });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /\$47\.00; the purchase is \$50\.00 \(\$3\.00 left\)/);
  assert.equal((await rawRows(s, 'budget_transactions'))[0].needs_review, 1);
  assert.deepEqual((await month(alex)).needsReview, { count: 1, cents: 500 });
  // A note alone does not clear the review.
  const note = await patch(alex, id, { version: 1, note: 'check the receipt' });
  assert.equal(note.json.needsReview, true);
});

test('CC-01 a stale version gets 409 with the current row and who changed it; the second try works', async () => {
  const { alex, cat, s, k } = await ready();
  const id = await txn(s, { amountCents: 1000 });
  const sam = await s.req(`/api/budget/transactions/${id}`, 'PATCH', { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 1000 }] }, k.samOwn);
  assert.equal(sam.status, 200);
  const stale = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Restaurants'), amountCents: 1000 }] });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'Sam changed this since you opened it.');
  assert.deepEqual([stale.json.current.version, stale.json.current.state, stale.json.current.splits.length], [2, 'categorized', 1], 'the current row as the API shows it');
  assert.equal(stale.json.changedBy, s.sam.id);
  assert.equal(JSON.stringify(stale.json).includes('enc:v1'), false, 'no sealed text in a conflict');
  assert.equal((await rawRows(s, 'budget_splits')).length, 1);
  assert.equal((await rawRows(s, 'budget_splits'))[0].category_id, cat('Groceries'), 'the stale sort changed nothing');
  assert.equal((await patch(alex, id, { version: 2, splits: [{ categoryId: cat('Restaurants'), amountCents: 1000 }] })).status, 200);
});

test('a stale write leaves the change counter and the parts alone', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 1000, splits: [{ categoryId: cat('Groceries'), amountCents: 1000 }] });
  await patch(alex, id, { version: 1, note: 'first' });
  const rev = await readRev(s.db);
  assert.equal((await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Restaurants'), amountCents: 1000 }], makeRule: true })).status, 409);
  assert.equal(await readRev(s.db), rev);
  assert.equal((await rawRows(s, 'budget_rules')).length, 0, 'no rule from a refused sort');
  assert.equal((await rawRows(s, 'budget_splits'))[0].category_id, cat('Groceries'));
  assert.equal((await patch(alex, 'nope', { version: 1, note: 'x' })).status, 404);
});

test('every Budget write moves the change counter once, in the same batch', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 1000 });
  const counted = countingDb(s.db);
  const env = { ...s.env, DB: counted.db };
  const raw = (p: string, init: RequestInit) => import('../src/app.ts').then(({ createApp }) => createApp().request(p, { ...init, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' } }, env as never, s.ctx));
  const before = await readRev(s.db);
  const r = await raw(`/api/budget/transactions/${id}`, { method: 'PATCH', body: JSON.stringify({ version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 1000 }], makeRule: false }) });
  assert.equal(r.status, 200);
  assert.equal(await readRev(s.db), before + 1);
  assert.equal(counted.stats.batches, 1, 'the row, its parts and the counter are one batch');
  void alex;
});

test('"Always put X in Y": makeRule creates the rule from the merchant, and the row is sorted by a person', async () => {
  const { alex, cat, s } = await ready();
  const id = await txn(s, { amountCents: 4799, name: "LUIGI'S TRATTORIA #12", merchant: "Luigi's" });
  const r = await patch(alex, id, { version: 1, splits: [{ categoryId: cat('Restaurants'), amountCents: 4799 }], makeRule: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.sortedBy, 'person');
  const rules = (await alex('/api/budget/rules')).json.rules;
  assert.equal(rules.length, 1);
  assert.deepEqual([rules[0].field, rules[0].match, rules[0].pattern, rules[0].outcome, rules[0].categoryId, rules[0].enabled, rules[0].createdBy], ['merchant', 'is', "Luigi's", 'category', cat('Restaurants'), true, s.alex.id]);
  assert.equal(String((await rawRows(s, 'budget_rules'))[0].pattern).startsWith('enc:v1:'), true);
  // Again for the same merchant: the rule is pointed at the new category, not doubled.
  const id2 = await txn(s, { amountCents: 1000, name: "LUIGI'S", merchant: "luigi's" });
  await patch(alex, id2, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 1000 }], makeRule: true });
  const again = (await alex('/api/budget/rules')).json.rules;
  assert.deepEqual(again.map((x: any) => x.categoryId), [cat('Groceries')]);
  assert.equal(again[0].version, 2);
});

test('makeRule falls back to the description, works for Not in budget, and needs one category', async () => {
  const { alex, cat, s } = await ready();
  const a = await txn(s, { amountCents: 500, name: 'Move to savings' });
  await patch(alex, a, { version: 1, state: 'excluded', makeRule: true });
  const b = await txn(s, { amountCents: 900, name: 'Two parts' });
  const two = await patch(alex, b, { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 400 }, { categoryId: cat('Restaurants'), amountCents: 500 }], makeRule: true });
  assert.equal(two.status, 400);
  assert.equal((await rawRows(s, 'budget_splits')).length, 0);
  const rules = (await alex('/api/budget/rules')).json.rules;
  assert.deepEqual(rules.map((r: any) => [r.field, r.pattern, r.outcome, r.categoryId]), [['description', 'Move to savings', 'excluded', null]]);
});

// --- 5.3 ------------------------------------------------------------------------------------------

test('TX-13 the list: newest first, pages of 50, and the filters combine', async () => {
  const { alex, cat, s } = await ready();
  const ids: string[] = [];
  for (let i = 0; i < 120; i++) {
    const day = String(1 + (i % 28)).padStart(2, '0');
    ids.push(await txn(s, { id: `t${String(i).padStart(3, '0')}`, amountCents: 100 + i, date: `2026-12-${day}`, name: `Row ${i}`, ...(i % 3 === 0 && i % 10 !== 0 ? { splits: [{ categoryId: cat('Groceries'), amountCents: 100 + i }] } : {}), ...(i % 10 === 0 ? { pending: true, state: 'uncategorized' as const } : {}) }));
  }
  const page1 = (await alex('/api/budget/transactions?month=2026-12')).json;
  assert.equal(page1.transactions.length, 50);
  assert.ok(page1.cursor);
  const dates = page1.transactions.map((t: any) => t.date);
  assert.deepEqual([...dates].sort().reverse(), dates, 'newest first');
  const page2 = (await alex(`/api/budget/transactions?month=2026-12&cursor=${encodeURIComponent(page1.cursor)}`)).json;
  const page3 = (await alex(`/api/budget/transactions?month=2026-12&cursor=${encodeURIComponent(page2.cursor)}`)).json;
  assert.deepEqual([page2.transactions.length, page3.transactions.length, page3.cursor], [50, 20, null]);
  const all = [...page1.transactions, ...page2.transactions, ...page3.transactions].map((t: any) => t.id);
  assert.equal(new Set(all).size, 120, 'no row twice, none missing');
  // Filters
  const list = async (q: string) => (await alex(`/api/budget/transactions?month=2026-12&${q}`)).json.transactions as any[];
  const toSort = await list('filter=to-sort');
  assert.ok(toSort.length > 0 && toSort.every((t) => t.state === 'uncategorized' && !t.pending));
  assert.ok((await list('filter=pending')).every((t) => t.pending));
  assert.equal((await list('categoryId=' + cat('Groceries'))).length, 36);
  assert.equal((await list(`categoryId=${cat('Groceries')}&filter=pending`)).length, 0, 'pending rows here have no category');
  assert.equal((await list('accountId=nope')).length, 0);
  assert.equal((await alex('/api/budget/transactions?month=2026-11')).json.transactions.length, 0);
  assert.equal((await alex('/api/budget/transactions?cursor=garbage')).status, 400);
  assert.equal((await alex('/api/budget/transactions?filter=weird')).status, 400);
});

test('the list shows a row in review under "needs review" and the parts of each row', async () => {
  const { alex, cat, s } = await ready();
  await txn(s, { amountCents: 5000, needsReview: true, splits: [{ categoryId: cat('Groceries'), amountCents: 3000 }, { categoryId: cat('Restaurants'), amountCents: 1500 }] });
  await txn(s, { amountCents: 100 });
  const r = (await alex('/api/budget/transactions?filter=needs-review')).json.transactions;
  assert.equal(r.length, 1);
  assert.equal(r[0].splits.length, 2);
  assert.equal(r[0].needsReview, true);
});

test('TX-14 search finds LUIGI\'S TRATTORIA in a description, a merchant and a note, ignoring case', async () => {
  const { alex, s } = await ready();
  const a = await txn(s, { amountCents: 100, name: "LUIGI'S TRATTORIA", date: '2026-12-03' });
  const b = await txn(s, { amountCents: 200, name: 'CARD PURCHASE 123', merchant: 'Luigi Pizza', date: '2026-12-02' });
  const c = await txn(s, { amountCents: 300, name: 'CASH', note: 'dinner at LUIGI with Sam', date: '2026-12-01' });
  await txn(s, { amountCents: 400, name: 'Corner market' });
  const found = (await alex('/api/budget/transactions?q=luigi')).json.transactions.map((t: any) => t.id);
  assert.deepEqual(found, [a, b, c]);
  assert.deepEqual((await alex('/api/budget/transactions?q=LUIGI%27S%20trattoria')).json.transactions.map((t: any) => t.id), [a]);
  assert.deepEqual((await alex('/api/budget/transactions?q=zzz')).json.transactions, []);
  assert.equal((await alex(`/api/budget/transactions?q=luigi&month=2026-11`)).json.transactions.length, 0, 'filters combine with search');
});

test('TX-14 a search pages through many rows and tells where to go on', async () => {
  const { alex, s } = await ready();
  for (let i = 0; i < 130; i++) await txn(s, { id: `m${String(i).padStart(3, '0')}`, amountCents: 100, date: '2026-12-10', name: i % 2 ? 'BAKERY' : 'Other shop' });
  const p1 = (await alex('/api/budget/transactions?q=bakery')).json;
  assert.equal(p1.transactions.length, 50);
  const p2 = (await alex(`/api/budget/transactions?q=bakery&cursor=${encodeURIComponent(p1.cursor)}`)).json;
  assert.deepEqual([p2.transactions.length, p2.cursor], [15, null]);
});

test('TX-15 after a search, no table holds the searched text in the clear', async () => {
  const { alex, s } = await ready();
  await txn(s, { amountCents: 100, name: "LUIGI'S TRATTORIA", merchant: 'Luigi', note: 'luigi note' });
  await alex('/api/budget/transactions?q=luigi');
  const tables = (await s.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results.map((t) => t.name);
  for (const table of tables) {
    const dump = JSON.stringify(await rawRows(s, table.replace(/"/g, '')));
    assert.equal(/luigi/i.test(dump), false, `${table} holds the searched text`);
  }
  const indexes = (await s.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all<{ sql: string }>()).results;
  assert.equal(indexes.some((i) => /budget_(transactions|rules)\s*\([^)]*(details|note|pattern)/i.test(i.sql) || /fts/i.test(i.sql)), false, 'no search index over the words');
});

test('a denied caller cannot list, search, add, sort or delete; a shared device needs its session', async () => {
  const { s, k } = await ready();
  const id = await txn(s, { amountCents: 100 });
  for (const key of [k.kidLeo, k.connectedApp, k.widgets, k.automation]) {
    for (const [method, path, body] of [['GET', '/api/budget/transactions?q=a', undefined], ['POST', '/api/budget/transactions', hand()], ['PATCH', `/api/budget/transactions/${id}`, { version: 1, note: 'x' }], ['DELETE', `/api/budget/transactions/${id}`, undefined]] as const) {
      assert.equal((await s.req(path, method, body, key)).status, 403, `${method} ${path}`);
    }
  }
  assert.equal((await s.req('/api/budget/transactions', 'GET', undefined, k.wall)).status, 401);
  const token = await openSession(s, k.wall);
  const ok = await s.raw('/api/budget/transactions', { headers: { 'X-Budget-Session': token } }, k.wall);
  assert.equal(ok.status, 200);
});
