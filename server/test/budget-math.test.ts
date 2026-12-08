// Tasks 3.1 and 3.3: month view accounting and split checks (test plan 5.4 and 5.5, pure).
// Also 3.4: the copy of math.ts in web/ is identical.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import {
  monthView, budgetMonthOf, addMonths, compareMonths, monthsBetween, formatCents, leftToBudgetState, categoryStatus, applyPlan, checkSplits, type MonthViewInput,
} from '../src/budget/math.ts';

const HERE = import.meta.dirname;

const base = (over: Partial<MonthViewInput> = {}): MonthViewInput => ({
  month: '2026-12', hasPlan: true,
  groups: [{ id: 'gi', kind: 'income', sort: 0, archived: false }, { id: 'gf', kind: 'spending', sort: 1, archived: false }],
  categories: [
    { id: 'pay', groupId: 'gi', sort: 0, archived: false },
    { id: 'din', groupId: 'gf', sort: 0, archived: false },
    { id: 'gro', groupId: 'gf', sort: 1, archived: false },
    { id: 'old', groupId: 'gf', sort: 2, archived: true },
  ],
  plans: [{ categoryId: 'din', plannedCents: 20000, version: 1 }, { categoryId: 'gro', plannedCents: 60000, version: 1 }, { categoryId: 'pay', plannedCents: 400000, version: 1 }],
  parts: [], open: [],
  ...over,
});
const cat = (v: ReturnType<typeof monthView>, id: string) => v.groups.flatMap((g) => g.categories).find((c) => c.id === id)!;

test('MA-01 a pending row in a category counts zero and shows only as pending', () => {
  const v = monthView(base({ parts: [{ categoryId: 'din', pending: 1, cents: 4000 }], open: [{ pending: 1, state: 'categorized', needsReview: 0, count: 1, cents: 4000, diffCents: 0 }] }));
  assert.deepEqual([cat(v, 'din').spentCents, cat(v, 'din').remainingCents, cat(v, 'din').pendingCents], [0, 20000, 4000]);
  assert.equal(v.pendingCents, 4000);
  assert.deepEqual(v.toSort, { count: 0, cents: 0 });
  assert.deepEqual(v.needsReview, { count: 0, cents: 0 });
});

test('MA-02 pending split parts and a pending Not in budget row: nothing in any total', () => {
  const v = monthView(base({ parts: [{ categoryId: 'gro', pending: 1, cents: 3000 }, { categoryId: 'din', pending: 1, cents: 1800 }], open: [{ pending: 1, state: 'categorized', needsReview: 0, count: 1, cents: 4800, diffCents: 0 }] }));
  assert.deepEqual([cat(v, 'gro').spentCents, cat(v, 'din').spentCents], [0, 0]);
  assert.deepEqual([cat(v, 'gro').pendingCents, cat(v, 'din').pendingCents], [3000, 1800]);
  assert.equal(v.groups[1].spentCents, 0);
  assert.equal(v.groups[1].pendingCents, 4800);
  assert.equal(v.incomeReceivedCents, 0);
  assert.equal(v.pendingCents, 4800, 'excluded rows are filtered out by the query, so only this one');
});

test('MA-03 a pending unsorted row is not Uncategorized and not to sort; only the month pending line', () => {
  const v = monthView(base({ open: [{ pending: 1, state: 'uncategorized', needsReview: 0, count: 2, cents: 2500, diffCents: 2500 }] }));
  assert.deepEqual(v.toSort, { count: 0, cents: 0 });
  assert.equal(v.pendingCents, 2500);
  assert.equal(cat(v, 'din').pendingCents, 0);
});

test('MA-04 the same row posted at $48.00', () => {
  const v = monthView(base({ parts: [{ categoryId: 'din', pending: 0, cents: 4800 }], open: [{ pending: 0, state: 'categorized', needsReview: 0, count: 1, cents: 4800, diffCents: 0 }] }));
  assert.deepEqual([cat(v, 'din').spentCents, cat(v, 'din').remainingCents, cat(v, 'din').pendingCents, v.pendingCents], [4800, 15200, 0, 0]);
});

test('MA-05 a posted split row in review: parts counted, the difference is Needs review, counted once', () => {
  const v = monthView(base({ parts: [{ categoryId: 'gro', pending: 0, cents: 3000 }, { categoryId: 'din', pending: 0, cents: 1800 }], open: [{ pending: 0, state: 'categorized', needsReview: 1, count: 1, cents: 5230, diffCents: 430 }] }));
  assert.deepEqual([cat(v, 'gro').spentCents, cat(v, 'din').spentCents], [3000, 1800]);
  assert.deepEqual(v.needsReview, { count: 1, cents: 430 });
  assert.equal(v.groups[1].spentCents + v.needsReview.cents, 5230, 'every posted cent is counted once');
  assert.deepEqual(v.toSort, { count: 0, cents: 0 });
});

test('MA-06 posted unsorted $25.00 is Uncategorized', () => {
  const v = monthView(base({ open: [{ pending: 0, state: 'uncategorized', needsReview: 0, count: 1, cents: 2500, diffCents: 2500 }] }));
  assert.deepEqual(v.toSort, { count: 1, cents: 2500 });
  assert.equal(v.pendingCents, 0);
});

test('MA-07 Not in budget rows never reach the view: the query leaves them out and nothing changes', () => {
  assert.deepEqual(monthView(base()).toSort, { count: 0, cents: 0 });
  assert.deepEqual(monthView(base()).groups[1].spentCents, 0);
});

test('MA-08/09 refunds lower spent; refunds above purchases show "back" below zero, uncapped', () => {
  const v = monthView(base({ parts: [{ categoryId: 'gro', pending: 0, cents: 4000 }, { categoryId: 'din', pending: 0, cents: -1500 }] }));
  assert.equal(cat(v, 'gro').spentCents, 4000);
  assert.equal(cat(v, 'din').spentCents, -1500);
  assert.equal(cat(v, 'din').remainingCents, 21500);
  assert.deepEqual(categoryStatus(20000, -1500), { kind: 'back', cents: 1500 });
});

test('MA-10 income received is money in, in income categories only', () => {
  const v = monthView(base({ parts: [{ categoryId: 'pay', pending: 0, cents: -200000 }, { categoryId: 'pay', pending: 1, cents: -50000 }] }));
  assert.deepEqual([v.incomePlannedCents, v.incomeReceivedCents], [400000, 200000]);
  assert.deepEqual([cat(v, 'pay').spentCents, cat(v, 'pay').remainingCents, cat(v, 'pay').pendingCents], [200000, 200000, 50000]);
  assert.equal(v.pendingCents, 0, 'only what the month query reports');
});

test('MA-11 Left to budget and its three states', () => {
  const at = (spend: number) => monthView(base({ plans: [{ categoryId: 'pay', plannedCents: 500000, version: 1 }, { categoryId: 'din', plannedCents: spend, version: 1 }] }));
  assert.equal(at(480000).leftToBudgetCents, 20000);
  assert.equal(leftToBudgetState(at(480000).leftToBudgetCents), 'left');
  assert.equal(at(500000).leftToBudgetCents, 0);
  assert.equal(leftToBudgetState(0), 'balanced');
  assert.equal(at(510000).leftToBudgetCents, -10000);
  assert.equal(leftToBudgetState(-10000), 'over');
});

test('MA-12 over budget in words: "[amount] over"', () => {
  assert.deepEqual(categoryStatus(20000, 24550), { kind: 'over', cents: 4550 });
  assert.deepEqual(categoryStatus(20000, 20000), { kind: 'ok', cents: 0 });
  assert.deepEqual(categoryStatus(20000, 100), { kind: 'ok', cents: 0 });
});

test('MA-13 group totals sum their categories', () => {
  const v = monthView(base({ parts: [{ categoryId: 'din', pending: 0, cents: 5000 }, { categoryId: 'gro', pending: 0, cents: 7000 }, { categoryId: 'gro', pending: 1, cents: 900 }] }));
  const g = v.groups[1];
  assert.deepEqual([g.plannedCents, g.spentCents, g.remainingCents, g.pendingCents], [80000, 12000, 68000, 900]);
});

test('MA-14 the budget month is the authorized date, else the date', () => {
  assert.equal(budgetMonthOf('2026-11-30', '2026-12-02'), '2026-11');
  assert.equal(budgetMonthOf(null, '2026-12-02'), '2026-12');
  assert.equal(budgetMonthOf(undefined, '2026-12-02'), '2026-12');
  assert.throws(() => budgetMonthOf(null, 'soon'));
});

test('MA-16 1,000 rows of $0.01, $0.10 and $0.33 add up exactly in cents', () => {
  let cents = 0;
  for (let i = 0; i < 1000; i++) cents += [1, 10, 33][i % 3];
  const v = monthView(base({ parts: [{ categoryId: 'din', pending: 0, cents }] }));
  assert.equal(cat(v, 'din').spentCents, cents);
  assert.equal(cat(v, 'din').remainingCents, 20000 - cents);
  assert.throws(() => monthView(base({ parts: [{ categoryId: 'din', pending: 0, cents: 0.1 }] })), /whole cents/);
  assert.throws(() => monthView(base({ plans: [{ categoryId: 'din', plannedCents: 10.5, version: 1 }] })), /whole cents/);
});

test('MA-17 an archived category shows only where it has a plan or money, and not otherwise', () => {
  const quiet = monthView(base());
  assert.equal(quiet.groups[1].categories.some((c) => c.id === 'old'), false);
  const used = monthView(base({ parts: [{ categoryId: 'old', pending: 0, cents: 1200 }] }));
  assert.equal(cat(used, 'old').spentCents, 1200);
  const planned = monthView(base({ plans: [{ categoryId: 'old', plannedCents: 500, version: 3 }] }));
  assert.equal(cat(planned, 'old').planVersion, 3);
  assert.equal(planned.groups[1].plannedCents, 500, 'its plan still counts that month');
});

test('categories without a plan row show planned 0 and no plan version; hasPlan passes through', () => {
  const v = monthView(base({ hasPlan: false, plans: [] }));
  assert.equal(v.hasPlan, false);
  assert.deepEqual([cat(v, 'din').plannedCents, cat(v, 'din').planVersion, v.leftToBudgetCents], [0, null, 0]);
});

test('groups and categories follow their sort order, then the order given; an archived group with nothing is left out', () => {
  const v = monthView(base({
    groups: [{ id: 'gf', kind: 'spending', sort: 5, archived: false }, { id: 'gi', kind: 'income', sort: 1, archived: false }, { id: 'ga', kind: 'spending', sort: 9, archived: true }],
    categories: [{ id: 'b', groupId: 'gf', sort: 2, archived: false }, { id: 'a', groupId: 'gf', sort: 1, archived: false }, { id: 'p', groupId: 'gi', sort: 0, archived: false }, { id: 'z', groupId: 'ga', sort: 0, archived: true }],
    plans: [],
  }));
  assert.deepEqual(v.groups.map((g) => g.id), ['gi', 'gf']);
  assert.deepEqual(v.groups[1].categories.map((c) => c.id), ['a', 'b']);
});

test('applyPlan updates a plan and Left to budget at once, without the server', () => {
  const v = monthView(base());
  const kinds = new Map([['gi', 'income'], ['gf', 'spending']] as const);
  const w = applyPlan(v, kinds, 'din', 30000);
  assert.equal(cat(w, 'din').plannedCents, 30000);
  assert.equal(cat(w, 'din').remainingCents, 30000);
  assert.equal(w.groups[1].plannedCents, 90000);
  assert.equal(w.leftToBudgetCents, v.leftToBudgetCents - 10000);
  const x = applyPlan(w, kinds, 'pay', 450000);
  assert.deepEqual([x.incomePlannedCents, cat(x, 'pay').remainingCents, x.leftToBudgetCents], [450000, 450000, w.leftToBudgetCents + 50000]);
  assert.equal(cat(v, 'din').plannedCents, 20000, 'the input is not changed');
  assert.deepEqual(applyPlan(v, kinds, 'nope', 5), v);
});

test('months: add, compare, count between', () => {
  assert.equal(addMonths('2026-12', 1), '2027-01');
  assert.equal(addMonths('2026-01', -1), '2025-12');
  assert.equal(addMonths('2026-03', 0), '2026-03');
  assert.ok(compareMonths('2026-11', '2026-12') < 0);
  assert.equal(compareMonths('2026-12', '2026-12'), 0);
  assert.equal(monthsBetween('2026-10', '2027-01'), 3);
  assert.equal(monthsBetween('2027-01', '2026-10'), -3);
});

test('formatCents writes dollars and cents', () => {
  assert.equal(formatCents(4800), '$48.00');
  assert.equal(formatCents(1), '$0.01');
  assert.equal(formatCents(-1500), '-$15.00');
  assert.equal(formatCents(123456789), '$1,234,567.89');
});

// --- 3.3 split checks ---------------------------------------------------------------------------

const income = new Set(['pay']);
test('RU-12 parts must add up exactly; the error gives the difference', () => {
  const r = checkSplits({ amountCents: 4800, splits: [{ categoryId: 'gro', amountCents: 3000 }, { categoryId: 'din', amountCents: 1799 }], incomeCategoryIds: income });
  assert.deepEqual(r.ok ? null : [r.code, r.differenceCents, r.partsCents], ['sum', 1, 4799]);
  const over = checkSplits({ amountCents: 4800, splits: [{ categoryId: 'gro', amountCents: 5000 }], incomeCategoryIds: income });
  assert.deepEqual(over.ok ? null : [over.code, over.differenceCents, over.partsCents], ['sum', -200, 5000]);
  assert.deepEqual(checkSplits({ amountCents: 4800, splits: [{ categoryId: 'gro', amountCents: 4800 }], incomeCategoryIds: income }), { ok: true, needsReview: false });
});

test('RU-13 money out into an income category is refused', () => {
  const r = checkSplits({ amountCents: 4800, splits: [{ categoryId: 'pay', amountCents: 4800 }], incomeCategoryIds: income });
  assert.equal(r.ok ? null : r.code, 'income');
});

test('RU-14 a split may combine money in and out: $2,100.00 in and $100.00 out', () => {
  const r = checkSplits({ amountCents: -200000, splits: [{ categoryId: 'pay', amountCents: -210000 }, { categoryId: 'gro', amountCents: 10000 }], incomeCategoryIds: income });
  assert.deepEqual(r, { ok: true, needsReview: false });
});

test('parts may differ from the amount only on a row in review, and fixing them clears it', () => {
  const parts = [{ categoryId: 'gro', amountCents: 3000 }, { categoryId: 'din', amountCents: 1800 }];
  assert.equal(checkSplits({ amountCents: 5230, splits: parts, incomeCategoryIds: income }).ok, false);
  assert.deepEqual(checkSplits({ amountCents: 5230, splits: parts, incomeCategoryIds: income, inReview: true }), { ok: true, needsReview: true });
  const fixed = [{ categoryId: 'gro', amountCents: 3430 }, { categoryId: 'din', amountCents: 1800 }];
  assert.deepEqual(checkSplits({ amountCents: 5230, splits: fixed, incomeCategoryIds: income, inReview: true }), { ok: true, needsReview: false });
});

test('splits need at least one part, no zero part and whole cents', () => {
  assert.equal(checkSplits({ amountCents: 100, splits: [], incomeCategoryIds: income }).ok, false);
  const zero = checkSplits({ amountCents: 100, splits: [{ categoryId: 'gro', amountCents: 100 }, { categoryId: 'din', amountCents: 0 }], incomeCategoryIds: income });
  assert.equal(zero.ok ? null : zero.code, 'part');
  const frac = checkSplits({ amountCents: 100, splits: [{ categoryId: 'gro', amountCents: 100.5 }], incomeCategoryIds: income });
  assert.equal(frac.ok ? null : frac.code, 'part');
});

// --- 3.4 the copy in web/ -----------------------------------------------------------------------

test('budget-math: the copy in web/ is identical', () => {
  const read = (p: string) => readFileSync(path.join(HERE, p), 'utf8');
  assert.equal(read('../../web/src/budget-math.ts'), read('../src/budget/math.ts'), 'copy server/src/budget/math.ts to web/src/budget-math.ts');
});
