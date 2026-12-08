// Task 9.1 (test plan AP-01 to AP-21, TR-11, and the Appendix A accounting scenarios): applying one page of bank
// changes, as pure code. Each case runs a page against rows held in memory, writes the plan onto them the way the
// importer's statements do, then checks the rows and the month view's totals (monthView in math.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPage, centsOf, type ApplyInput, type CtxRow, type PagePlan, type PoolRow } from '../src/budget/apply.ts';
import type { Rule } from '../src/budget/classify.ts';
import { monthView, type OpenSum, type PartSum } from '../src/budget/math.ts';
import type { PlaidTransaction } from '../src/budget/plaid.ts';

const CHECKING = { plaidAccountId: 'pa-checking', id: 'acct-checking', inBudget: true, isCredit: false };
const VISA = { plaidAccountId: 'pa-visa', id: 'acct-visa', inBudget: true, isCredit: true };
const SAVINGS = { plaidAccountId: 'pa-savings', id: 'acct-savings', inBudget: false, isCredit: false };
const ACCOUNTS = [CHECKING, VISA, SAVINGS];
const DINING = 'cat-dining';
const GROCERIES = 'cat-groceries';
const PAY = 'cat-pay';

const tx = (o: Partial<PlaidTransaction> & { transaction_id: string; amount: number }): PlaidTransaction => ({
  account_id: 'pa-visa', date: '2026-12-10', pending: false, name: "LUIGI'S", merchant_name: "Luigi's", ...o,
});
const emptyPage = { added: [], modified: [], removed: [] } as ApplyInput['page'];

/** The rows of one test, kept as the database holds them. */
class World {
  rows = new Map<string, CtxRow & { name: string }>();
  n = 0;
  input(page: Partial<ApplyInput['page']>, o: Partial<ApplyInput> = {}): ApplyInput {
    const full = { ...emptyPage, ...page };
    // The importer reads only the rows the page names: its own ids, the pending ids it points at, and removed ids.
    const named = new Set([...full.added, ...full.modified].flatMap((t) => [t.transaction_id, t.pending_transaction_id ?? '']).concat(full.removed.map((r) => r.transaction_id)));
    return {
      page: full, connectionId: 'conn-1', accounts: ACCOUNTS, rows: [...this.rows.values()].filter((r) => r.plaidTransactionId && named.has(r.plaidTransactionId)).map((r) => ({ ...r, parts: r.parts.map((p) => ({ ...p })) })), rules: [],
      incomeCategoryIds: new Set([PAY]), startMonth: '2026-12', now: '2026-12-10T12:00:00.000Z', newId: () => `id-${++this.n}`, ...o,
    };
  }
  apply(page: Partial<ApplyInput['page']>, o: Partial<ApplyInput> = {}): PagePlan {
    const plan = applyPage(this.input(page, o));
    this.write(plan);
    return plan;
  }
  write(plan: PagePlan) {
    for (const r of plan.removals) {
      if (r.kind === 'delete') this.rows.delete(r.id);
      else this.rows.get(r.id)!.removedAt = '2026-12-10T12:00:00.000Z';
    }
    for (const i of plan.inserts) {
      this.rows.set(i.id, {
        id: i.id, accountId: i.accountId, plaidTransactionId: i.plaidTransactionId, plaidConnectionId: i.plaidConnectionId, pending: i.pending, removedAt: null, amountCents: i.amountCents, date: i.date,
        authorizedDate: i.authorizedDate, budgetMonth: i.budgetMonth, monthMoved: false, pfcPrimary: i.pfcPrimary, pfcDetailed: i.pfcDetailed, state: i.state, sortedBy: i.sortedBy, ruleId: i.ruleId,
        hint: i.hint, needsReview: false, linkId: i.linkId, linkKind: i.linkKind, version: 1, parts: i.parts, name: i.name,
      });
    }
    const camel: Record<string, string> = {
      plaid_transaction_id: 'plaidTransactionId', plaid_connection_id: 'plaidConnectionId', pending: 'pending', removed_at: 'removedAt', amount_cents: 'amountCents', date: 'date', authorized_date: 'authorizedDate',
      budget_month: 'budgetMonth', pfc_primary: 'pfcPrimary', pfc_detailed: 'pfcDetailed', state: 'state', sorted_by: 'sortedBy', rule_id: 'ruleId', hint: 'hint', needs_review: 'needsReview', link_id: 'linkId', link_kind: 'linkKind',
    };
    for (const u of plan.updates) {
      const row = this.rows.get(u.id)!;
      for (const [k, v] of Object.entries(u.set)) (row as any)[camel[k]] = k === 'pending' || k === 'needs_review' ? v === 1 : v;
      if (u.words) row.name = u.words.name;
      if (u.splits && 'follow' in u.splits) row.parts = [{ categoryId: row.parts[0].categoryId, amountCents: u.splits.follow }];
      else if (u.splits) row.parts = u.splits.add;
      row.version++;
    }
    for (const e of plan.externalLinks) {
      const row = this.rows.get(e.id)!;
      Object.assign(row, { state: 'excluded', sortedBy: 'transfer', linkId: e.linkId, linkKind: e.kind, version: row.version + 1 });
    }
  }
  /** Puts a row in as if a person had sorted it. */
  seed(r: Partial<CtxRow> & { id: string; plaidTransactionId: string; amountCents: number }): CtxRow {
    const row = {
      accountId: 'acct-visa', plaidConnectionId: 'conn-1', pending: false, removedAt: null, date: '2026-12-10', authorizedDate: null, budgetMonth: '2026-12', monthMoved: false, pfcPrimary: null, pfcDetailed: null,
      state: 'uncategorized' as const, sortedBy: null, ruleId: null, hint: null, needsReview: false, linkId: null, linkKind: null, version: 1, parts: [], name: 'x', ...r,
    };
    this.rows.set(row.id, row);
    return row;
  }
  byPlaid = (id: string) => [...this.rows.values()].find((r) => r.plaidTransactionId === id);
  /** The month view from the rows, the way the 4 reads in the design add them up. */
  view(month = '2026-12') {
    const parts = new Map<string, PartSum>();
    const open = new Map<string, OpenSum>();
    for (const r of this.rows.values()) {
      if (r.removedAt || r.budgetMonth !== month) continue;
      if (r.state === 'categorized') for (const p of r.parts) {
        const key = `${p.categoryId}|${r.pending}`;
        const e = parts.get(key) ?? { categoryId: p.categoryId, pending: r.pending ? 1 : 0, cents: 0 };
        e.cents += p.amountCents; parts.set(key, e);
      }
      if (r.state !== 'excluded') {
        const key = `${r.pending}|${r.state}|${r.needsReview}`;
        const e = open.get(key) ?? { pending: r.pending ? 1 : 0, state: r.state, needsReview: r.needsReview ? 1 : 0, count: 0, cents: 0, diffCents: 0 };
        e.count++; e.cents += r.amountCents; e.diffCents += r.amountCents - r.parts.reduce((n, p) => n + p.amountCents, 0); open.set(key, e);
      }
    }
    const v = monthView({
      month, hasPlan: true,
      groups: [{ id: 'g-in', kind: 'income', sort: 0, archived: 0 }, { id: 'g-sp', kind: 'spending', sort: 1, archived: 0 }],
      categories: [{ id: PAY, groupId: 'g-in', sort: 0, archived: 0 }, { id: DINING, groupId: 'g-sp', sort: 0, archived: 0 }, { id: GROCERIES, groupId: 'g-sp', sort: 1, archived: 0 }],
      plans: [{ categoryId: DINING, plannedCents: 20000, version: 1 }, { categoryId: GROCERIES, plannedCents: 60000, version: 1 }],
      parts: [...parts.values()], open: [...open.values()],
    });
    const cat = (id: string) => v.groups.flatMap((g) => g.categories).find((c) => c.id === id)!;
    return { v, dining: cat(DINING), groceries: cat(GROCERIES), toSort: v.toSort, needsReview: v.needsReview, pending: v.pendingCents };
  }
}

const rule = (o: Partial<Rule> & { id: string }): Rule => ({ field: 'merchant', match: 'is', pattern: "Luigi's", outcome: 'category', categoryId: DINING, accountId: null, ...o });

test('AP-01: a new posted row with no rule is stored Uncategorized and counts in To sort', () => {
  const w = new World();
  const plan = w.apply({ added: [tx({ transaction_id: 'q1', amount: 12.34 })] });
  assert.equal(plan.inserts.length, 1);
  const row = w.byPlaid('q1')!;
  assert.deepEqual([row.state, row.sortedBy, row.amountCents, row.budgetMonth, row.accountId, row.pending], ['uncategorized', null, 1234, '2026-12', 'acct-visa', false]);
  assert.deepEqual(w.view().toSort, { count: 1, cents: 1234 });
});

test('amounts become whole cents once, and a bad amount is skipped', () => {
  assert.equal(centsOf(0.1 + 0.2), 30);
  assert.equal(centsOf(-45.67), -4567);
  assert.equal(centsOf('12'), null);
  assert.equal(centsOf(NaN), null);
  const w = new World();
  w.apply({ added: [tx({ transaction_id: 'q1', amount: 19.99 }), tx({ transaction_id: 'q2', amount: Number.NaN })] });
  assert.equal(w.rows.size, 1);
  assert.equal(w.byPlaid('q1')!.amountCents, 1999);
});

test('AP-02: the same page applied twice gives the same rows and the second plan is empty', () => {
  const w = new World();
  const page = { added: [tx({ transaction_id: 'q1', amount: 12.34 }), tx({ transaction_id: 'q2', amount: -50, account_id: 'pa-checking', name: 'PAYCHECK', merchant_name: null })], removed: [{ transaction_id: 'gone' }] };
  w.apply(page);
  const before = JSON.stringify([...w.rows.values()]);
  const again = w.apply(page);
  assert.deepEqual([again.inserts, again.updates, again.removals, again.externalLinks], [[], [], [], []]);
  assert.equal(JSON.stringify([...w.rows.values()]), before);
});

test('AP-03: a new row that matches a rule is sorted by it, and rules never put money out into income', () => {
  const w = new World();
  const plan = w.apply({ added: [tx({ transaction_id: 'q1', amount: 40 })] }, { rules: [rule({ id: 'r-pay', categoryId: PAY }), rule({ id: 'r-dining' })] });
  const row = w.byPlaid('q1')!;
  assert.deepEqual([row.state, row.sortedBy, row.ruleId, row.parts], ['categorized', 'rule', 'r-dining', [{ categoryId: DINING, amountCents: 4000 }]]);
  assert.deepEqual(plan.ruleHits, [{ ruleId: 'r-dining', count: 1 }]);
  assert.equal(w.view().dining.spentCents, 4000);
});

test('a rule that says Not in budget excludes the row, with no parts', () => {
  const w = new World();
  w.apply({ added: [tx({ transaction_id: 'q1', amount: 40 })] }, { rules: [rule({ id: 'r-out', outcome: 'excluded', categoryId: null })] });
  assert.deepEqual([w.byPlaid('q1')!.state, w.byPlaid('q1')!.parts], ['excluded', []]);
});

// --- Pending rows posting (Appendix A) ---------------------------------------------------------------

/** A pending $40.00 Luigi's charge a person put in Dining out. */
function pendingInDining(w: World, o: Partial<Omit<CtxRow, 'plaidTransactionId' | 'id'>> = {}) {
  return w.seed({ id: 'row-1', plaidTransactionId: 'p1', pending: true, amountCents: 4000, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: DINING, amountCents: 4000 }], ...o });
}
const posted = (amount: number, o: Partial<PlaidTransaction> = {}) => tx({ transaction_id: 'q1', pending_transaction_id: 'p1', amount, ...o });

test('a pending charge is shown but not counted, whatever it is sorted into', () => {
  const w = new World();
  pendingInDining(w);
  const s = w.view();
  assert.deepEqual([s.dining.spentCents, s.dining.remainingCents, s.dining.pendingCents, s.toSort.count, s.pending], [0, 20000, 4000, 0, 4000]);
});

for (const [label, removedFirst] of [['removed handled after added', false], ['removed handled before added', true]] as const) {
  for (const [name, amount, spent] of [['AP-04 (same amount)', 40, 4000], ['AP-05 (a tip, $48.00)', 48, 4800]] as const) {
    test(`${name}: a pending row posts on the same page as its removal (${label})`, () => {
      const w = new World();
      pendingInDining(w);
      w.apply({ added: [posted(amount)], removed: [{ transaction_id: 'p1' }] }, { removedFirst });
      assert.equal(w.rows.size, 1, 'one row');
      const row = w.byPlaid('q1')!;
      assert.deepEqual([row.id, row.pending, row.removedAt, row.state, row.sortedBy, row.needsReview, row.amountCents], ['row-1', false, null, 'categorized', 'person', false, spent]);
      const s = w.view();
      assert.deepEqual([s.dining.spentCents, s.dining.remainingCents, s.dining.pendingCents, s.toSort.count, s.needsReview.count, s.pending], [spent, 20000 - spent, 0, 0, 0, 0]);
    });
  }
}

test('AP-06: a split pending charge posting at $52.30 keeps its parts and the $4.30 difference needs review', () => {
  const w = new World();
  w.seed({ id: 'row-1', plaidTransactionId: 'p1', pending: true, amountCents: 4800, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: GROCERIES, amountCents: 3000 }, { categoryId: DINING, amountCents: 1800 }] });
  const before = w.view();
  assert.deepEqual([before.groceries.spentCents, before.dining.spentCents], [0, 0]);
  w.apply({ added: [posted(52.3)], removed: [{ transaction_id: 'p1' }] });
  const row = w.byPlaid('q1')!;
  assert.deepEqual([row.needsReview, row.parts, row.amountCents], [true, [{ categoryId: GROCERIES, amountCents: 3000 }, { categoryId: DINING, amountCents: 1800 }], 5230]);
  const s = w.view();
  assert.deepEqual([s.groceries.spentCents, s.dining.spentCents, s.needsReview], [3000, 1800, { count: 1, cents: 430 }]);
  assert.equal(s.toSort.count, 0);
});

test('AP-07: a split pending charge posting at exactly its amount is not in review', () => {
  const w = new World();
  w.seed({ id: 'row-1', plaidTransactionId: 'p1', pending: true, amountCents: 4800, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: GROCERIES, amountCents: 3000 }, { categoryId: DINING, amountCents: 1800 }] });
  w.apply({ added: [posted(48)], removed: [{ transaction_id: 'p1' }] });
  assert.equal(w.byPlaid('q1')!.needsReview, false);
  assert.equal(w.view().needsReview.count, 0);
});

test('AP-08: a pending row marked Not in budget is still Not in budget when it posts', () => {
  const w = new World();
  w.seed({ id: 'row-1', plaidTransactionId: 'p1', pending: true, amountCents: 4000, state: 'excluded', sortedBy: 'person' });
  w.apply({ added: [posted(48)], removed: [{ transaction_id: 'p1' }] });
  const row = w.byPlaid('q1')!;
  assert.deepEqual([row.state, row.amountCents, row.pending], ['excluded', 4800, false]);
  const s = w.view();
  assert.deepEqual([s.toSort.count, s.dining.spentCents], [0, 0]);
});

test('AP-09: a row moved to the next month keeps that month when it posts (the note and the rest are never touched)', () => {
  const w = new World();
  pendingInDining(w, { monthMoved: true, budgetMonth: '2027-01', date: '2026-12-30' });
  const plan = w.apply({ added: [posted(40, { date: '2026-12-31' })], removed: [{ transaction_id: 'p1' }] });
  const row = w.byPlaid('q1')!;
  assert.deepEqual([row.budgetMonth, row.monthMoved, row.date], ['2027-01', true, '2026-12-31']);
  for (const u of plan.updates) assert.ok(!('note' in u.set) && !('month_moved' in u.set));
});

test('AP-10: removed on page 1 leaves a tombstone that counts nothing; posted on page 2 takes the row over', () => {
  const w = new World();
  pendingInDining(w);
  const p1 = w.apply({ removed: [{ transaction_id: 'p1' }] });
  assert.deepEqual(p1.removals, [{ id: 'row-1', kind: 'tombstone', linkId: null }]);
  const s = w.view();
  assert.deepEqual([s.dining.spentCents, s.dining.pendingCents, s.pending, s.toSort.count], [0, 0, 0, 0]);
  w.apply({ added: [posted(48)] });
  const row = w.byPlaid('q1')!;
  assert.deepEqual([w.rows.size, row.id, row.removedAt, row.pending, row.state, row.amountCents], [1, 'row-1', null, false, 'categorized', 4800]);
  assert.equal(w.view().dining.spentCents, 4800);
});

test('AP-11: posted on page 1 (carried over), the old pending id removed on page 2: nothing changes', () => {
  const w = new World();
  pendingInDining(w);
  w.apply({ added: [posted(48)] });
  const before = JSON.stringify([...w.rows.values()]);
  const plan = w.apply({ removed: [{ transaction_id: 'p1' }] });
  assert.deepEqual([plan.removals, plan.updates, plan.inserts], [[], [], []]);
  assert.equal(JSON.stringify([...w.rows.values()]), before);
  assert.equal(w.view().dining.spentCents, 4800);
});

test('AP-12: a pending row removed with no posted row stays a tombstone that never counted; the importer purges it', () => {
  const w = new World();
  pendingInDining(w);
  const plan = w.apply({ removed: [{ transaction_id: 'p1' }] });
  assert.equal(plan.removals[0].kind, 'tombstone');
  assert.deepEqual([w.view().dining.spentCents, w.view().dining.remainingCents, w.view().dining.pendingCents, w.view().toSort.count], [0, 20000, 0, 0]);
  assert.equal(w.rows.get('row-1')!.removedAt !== null, true);
});

test('AP-13: a pending row nobody sorted gets the rules when it posts, like a new row', () => {
  const w = new World();
  w.seed({ id: 'row-1', plaidTransactionId: 'p1', pending: true, amountCents: 4000 });
  w.apply({ added: [posted(40)], removed: [{ transaction_id: 'p1' }] }, { rules: [rule({ id: 'r-dining' })] });
  const row = w.byPlaid('q1')!;
  assert.deepEqual([row.state, row.sortedBy, row.ruleId, row.parts], ['categorized', 'rule', 'r-dining', [{ categoryId: DINING, amountCents: 4000 }]]);
});

test('a row a person sorted is never re-sorted by a rule when it posts or changes', () => {
  const w = new World();
  w.seed({ id: 'row-1', plaidTransactionId: 'q1', amountCents: 4000, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: GROCERIES, amountCents: 4000 }] });
  w.apply({ modified: [tx({ transaction_id: 'q1', amount: 40 })] }, { rules: [rule({ id: 'r-dining' })] });
  assert.deepEqual(w.byPlaid('q1')!.parts, [{ categoryId: GROCERIES, amountCents: 4000 }]);
  assert.equal(w.byPlaid('q1')!.sortedBy, 'person');
});

// --- Modified and removed -----------------------------------------------------------------------------

test('AP-14: a modified description with the same amount updates the words and keeps every choice', () => {
  const w = new World();
  w.seed({ id: 'row-1', plaidTransactionId: 'q1', amountCents: 4000, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: DINING, amountCents: 4000 }] });
  const plan = w.apply({ modified: [tx({ transaction_id: 'q1', amount: 40, name: 'LUIGIS PIZZA #12', merchant_name: 'Luigi’s Pizza' })] });
  assert.deepEqual(plan.updates[0].words, { name: 'LUIGIS PIZZA #12', merchant: 'Luigi’s Pizza' });
  assert.deepEqual([w.byPlaid('q1')!.state, w.byPlaid('q1')!.sortedBy, w.byPlaid('q1')!.parts], ['categorized', 'person', [{ categoryId: DINING, amountCents: 4000 }]]);
});

test('AP-15: a modified amount: a single part follows it, several parts stay and the difference needs review', () => {
  const single = new World();
  single.seed({ id: 'row-1', plaidTransactionId: 'q1', amountCents: 4000, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: DINING, amountCents: 4000 }] });
  const plan = single.apply({ modified: [tx({ transaction_id: 'q1', amount: 45 })] });
  assert.deepEqual(plan.updates[0].splits, { follow: 4500 });
  assert.deepEqual([single.byPlaid('q1')!.parts, single.byPlaid('q1')!.needsReview], [[{ categoryId: DINING, amountCents: 4500 }], false]);

  const several = new World();
  several.seed({ id: 'row-1', plaidTransactionId: 'q1', amountCents: 4800, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: GROCERIES, amountCents: 3000 }, { categoryId: DINING, amountCents: 1800 }] });
  several.apply({ modified: [tx({ transaction_id: 'q1', amount: 50 })] });
  assert.deepEqual([several.byPlaid('q1')!.needsReview, several.byPlaid('q1')!.parts.length], [true, 2]);
  assert.deepEqual(several.view().needsReview, { count: 1, cents: 200 });
  several.apply({ modified: [tx({ transaction_id: 'q1', amount: 48 })] });
  assert.equal(several.byPlaid('q1')!.needsReview, false, 'back to the parts total: no longer in review');
});

test('a modified amount on a row nobody sorted, or marked Not in budget, only changes the amount', () => {
  const w = new World();
  w.seed({ id: 'a', plaidTransactionId: 'q1', amountCents: 1000 });
  w.seed({ id: 'b', plaidTransactionId: 'q2', amountCents: 1000, state: 'excluded', sortedBy: 'person' });
  w.apply({ modified: [tx({ transaction_id: 'q1', amount: 11 }), tx({ transaction_id: 'q2', amount: 11 })] });
  assert.deepEqual([w.byPlaid('q1')!.amountCents, w.byPlaid('q1')!.state, w.byPlaid('q2')!.amountCents, w.byPlaid('q2')!.state], [1100, 'uncategorized', 1100, 'excluded']);
});

test('AP-16: a removed posted row is deleted', () => {
  const w = new World();
  w.seed({ id: 'row-1', plaidTransactionId: 'q1', amountCents: 4000, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: DINING, amountCents: 4000 }] });
  const plan = w.apply({ removed: [{ transaction_id: 'q1' }] });
  assert.deepEqual(plan.removals, [{ id: 'row-1', kind: 'delete', linkId: null }]);
  assert.equal(w.rows.size, 0);
  assert.equal(w.view().dining.spentCents, 0);
});

test('a row added and removed on the same page is never stored', () => {
  const w = new World();
  const plan = w.apply({ added: [tx({ transaction_id: 'q1', amount: 5, pending: true })], removed: [{ transaction_id: 'q1' }] });
  assert.deepEqual([plan.inserts, plan.removals], [[], []]);
});

// --- Start month (D20) --------------------------------------------------------------------------------

test('AP-17: a row before the start month is never stored', () => {
  const w = new World();
  const plan = w.apply({ added: [tx({ transaction_id: 'q1', amount: 5, date: '2026-11-30' }), tx({ transaction_id: 'q2', amount: 6, date: '2026-12-01' })] });
  assert.deepEqual(plan.inserts.map((i) => i.plaidTransactionId), ['q2']);
  assert.equal(plan.dropped, 1);
});

test('the month comes from the authorized date: authorized Nov 30, posted Dec 2 is November, so before a December start it is dropped', () => {
  const w = new World();
  const plan = w.apply({ added: [tx({ transaction_id: 'q1', amount: 5, date: '2026-12-02', authorized_date: '2026-11-30' })] });
  assert.equal(plan.inserts.length, 0);
});

test('AP-18: a modified row that moves before the start month is deleted', () => {
  const w = new World();
  w.seed({ id: 'row-1', plaidTransactionId: 'q1', amountCents: 500, date: '2026-12-02' });
  const plan = w.apply({ modified: [tx({ transaction_id: 'q1', amount: 5, date: '2026-12-02', authorized_date: '2026-11-30' })] });
  assert.deepEqual(plan.removals, [{ id: 'row-1', kind: 'delete', linkId: null }]);
});

test('a modified row we never stored is added (and dropped when it is too early), and unknown accounts are left out', () => {
  const w = new World();
  const plan = w.apply({
    modified: [tx({ transaction_id: 'q1', amount: 5 }), tx({ transaction_id: 'q2', amount: 5, date: '2026-10-01' })],
    added: [tx({ transaction_id: 'q3', amount: 5, account_id: 'pa-loan' })],
  });
  assert.deepEqual(plan.inserts.map((i) => i.plaidTransactionId), ['q1']);
});

// --- Accounts, adoption -------------------------------------------------------------------------------

test('rows of an account that is not in the budget are stored only when they look like a transfer', () => {
  const w = new World();
  w.apply({
    added: [
      tx({ transaction_id: 'q1', amount: -2, account_id: 'pa-savings', name: 'INTEREST' }),
      tx({ transaction_id: 'q2', amount: -75, account_id: 'pa-savings', name: 'TRANSFER FROM CHECKING', personal_finance_category: { primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_SAVINGS' } }),
    ],
  });
  assert.deepEqual([...w.rows.values()].map((r) => r.plaidTransactionId), ['q2']);
  assert.equal(w.byPlaid('q2')!.hint, 'transfer');
});

test('AP-21: a restored row with the same account, date, amount and description is adopted, not duplicated', () => {
  const w = new World();
  const restored = w.seed({ id: 'row-1', plaidTransactionId: 'x', amountCents: 4000, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: DINING, amountCents: 4000 }] });
  const plan = w.apply({ added: [tx({ transaction_id: 'q1', amount: 40 })] }, { adoptable: [{ ...restored, plaidTransactionId: null, plaidConnectionId: null, detailsMac: 'mac-luigi' }], macOf: (n) => (n === "LUIGI'S" ? 'mac-luigi' : undefined) });
  assert.equal(plan.inserts.length, 0);
  assert.equal(plan.updates[0].id, 'row-1');
  assert.deepEqual([plan.updates[0].set.plaid_transaction_id, plan.updates[0].set.plaid_connection_id], ['q1', 'conn-1']);
  assert.equal(plan.updates[0].words?.name, "LUIGI'S");
  // A different date or amount is not adopted.
  const other = new World();
  const p2 = other.apply({ added: [tx({ transaction_id: 'q1', amount: 41 })] }, { adoptable: [{ ...restored, plaidTransactionId: null, plaidConnectionId: null, detailsMac: 'mac-luigi' }], macOf: () => 'mac-luigi' });
  assert.equal(p2.inserts.length, 1);
});

// --- Transfers (D11) ------------------------------------------------------------------------------------

const card = { personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } };

test('TR-01: a card payment out of checking and in on the Visa, on one page, are both Not in budget and linked; no category changes', () => {
  const w = new World();
  w.seed({ id: 'row-0', plaidTransactionId: 'old', amountCents: 50000, state: 'categorized', sortedBy: 'person', parts: [{ categoryId: GROCERIES, amountCents: 50000 }] });
  const before = w.view();
  w.apply({
    added: [
      tx({ transaction_id: 'q1', amount: 500, account_id: 'pa-checking', name: 'CHASE CARD PAYMENT', merchant_name: null, date: '2026-12-08', ...card }),
      tx({ transaction_id: 'q2', amount: -500, account_id: 'pa-visa', name: 'PAYMENT THANK YOU', merchant_name: null, date: '2026-12-10' }),
    ],
  });
  const [a, b] = [w.byPlaid('q1')!, w.byPlaid('q2')!];
  assert.deepEqual([a.state, b.state, a.sortedBy, a.linkKind, b.linkKind], ['excluded', 'excluded', 'transfer', 'card_payment', 'card_payment']);
  assert.ok(a.linkId && a.linkId === b.linkId);
  assert.deepEqual([w.view().groceries, w.view().toSort], [before.groceries, before.toSort]);
});

test('TR-05: the other side arrives on a later page (an earlier unsorted row is the counterpart)', () => {
  const w = new World();
  const first = w.apply({ added: [tx({ transaction_id: 'q1', amount: 120, account_id: 'pa-checking', name: 'TRANSFER TO SAVINGS', date: '2026-12-06', personal_finance_category: { primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_SAVINGS' } })] });
  assert.equal(w.byPlaid('q1')!.state, 'uncategorized', 'no counterpart yet');
  assert.equal(w.byPlaid('q1')!.hint, 'transfer');
  const pool: PoolRow[] = [{ id: w.byPlaid('q1')!.id, accountId: 'acct-checking', isCredit: false, amountCents: 12000, date: '2026-12-06', hint: 'transfer', version: 1 }];
  const second = w.apply({ added: [tx({ transaction_id: 'q2', amount: -120, account_id: 'pa-savings', name: 'TRANSFER FROM CHECKING', date: '2026-12-09', personal_finance_category: { primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_SAVINGS' } })] }, { pool });
  assert.equal(first.externalLinks.length, 0);
  assert.equal(second.externalLinks.length, 1);
  assert.deepEqual([w.byPlaid('q1')!.state, w.byPlaid('q2')!.state, w.byPlaid('q1')!.linkKind], ['excluded', 'excluded', 'transfer']);
  assert.equal(second.inserts[0].partner?.id, w.byPlaid('q1')!.id);
});

test('TR-03 and TR-11: equal amounts with no hint stay Uncategorized and unlinked', () => {
  const w = new World();
  const wells = { ...CHECKING, plaidAccountId: 'pa-wells', id: 'acct-wells' };
  w.apply({ added: [tx({ transaction_id: 'q1', amount: 50, account_id: 'pa-checking', name: 'VENMO' }), tx({ transaction_id: 'q2', amount: -50, account_id: 'pa-wells', name: 'DEPOSIT', date: '2026-12-13' })] }, { accounts: [CHECKING, wells] });
  assert.deepEqual([...w.rows.values()].map((r) => [r.state, r.linkId]), [['uncategorized', null], ['uncategorized', null]]);
});

test('TR-04: a card payment to a card that is not connected stays Uncategorized with the hint and counts in To sort', () => {
  const w = new World();
  w.apply({ added: [tx({ transaction_id: 'q1', amount: 300, account_id: 'pa-checking', name: 'AMEX EPAYMENT', merchant_name: null, ...card })] });
  const row = w.byPlaid('q1')!;
  assert.deepEqual([row.state, row.hint, row.linkId], ['uncategorized', 'card_payment', null]);
  assert.deepEqual(w.view().toSort, { count: 1, cents: 30000 });
});

test('TR-08: a counterpart a person already sorted is not used', () => {
  const w = new World();
  const pool: PoolRow[] = [];
  w.seed({ id: 'sorted', plaidTransactionId: 'old', amountCents: 50000, accountId: 'acct-checking', state: 'categorized', sortedBy: 'person', parts: [{ categoryId: GROCERIES, amountCents: 50000 }] });
  w.apply({ added: [tx({ transaction_id: 'q2', amount: -500, account_id: 'pa-visa', name: 'PAYMENT' })] }, { pool });
  assert.equal(w.byPlaid('q2')!.state, 'uncategorized');
});

test('a row sorted by a rule is not a transfer candidate', () => {
  const w = new World();
  w.apply({
    added: [
      tx({ transaction_id: 'q1', amount: 500, account_id: 'pa-checking', name: 'CARD PAYMENT', merchant_name: 'Card', ...card }),
      tx({ transaction_id: 'q2', amount: -500, account_id: 'pa-visa', name: 'PAYMENT', merchant_name: null }),
    ],
  }, { rules: [rule({ id: 'r', pattern: 'Card', categoryId: DINING })] });
  assert.deepEqual([w.byPlaid('q1')!.state, w.byPlaid('q2')!.state], ['categorized', 'uncategorized']);
});

test('removing one side of a matched pair says to unlink the other', () => {
  const w = new World();
  w.seed({ id: 'a', plaidTransactionId: 'q1', amountCents: 500, state: 'excluded', sortedBy: 'transfer', linkId: 'L1', linkKind: 'transfer' });
  const plan = w.apply({ removed: [{ transaction_id: 'q1' }] });
  assert.deepEqual(plan.removals, [{ id: 'a', kind: 'delete', linkId: 'L1' }]);
});
