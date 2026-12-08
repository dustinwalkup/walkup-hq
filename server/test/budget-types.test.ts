// Task 1.3: the Budget types and zod schemas (design, "API"). Web lanes build their mock on these.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BudgetAccessSchema, BudgetAccessResponseSchema, BudgetConflictSchema, BudgetLockedSchema, MonthSchema, CentsSchema,
  GroupInputSchema, CategoryInputSchema, PlanInputSchema, TransactionPatchSchema, TransactionInputSchema, RuleInputSchema,
  SetupInputSchema, MonthStartInputSchema, TransactionRowSchema, MonthViewSchema, BUDGET_ACCESS,
} from '../src/budget/types.ts';

test('access values are exactly direct, session-required and denied', () => {
  assert.deepEqual([...BUDGET_ACCESS], ['direct', 'session-required', 'denied']);
  for (const a of BUDGET_ACCESS) assert.equal(BudgetAccessSchema.parse(a), a);
  assert.equal(BudgetAccessSchema.safeParse('allowed').success, false);
  assert.ok(BudgetAccessResponseSchema.parse({ access: 'direct', pinSet: false, passkeys: true, enabled: true }));
});

test('error shapes: 409 conflict carries the current row and who changed it; 401 locked says locked', () => {
  const c = BudgetConflictSchema.parse({ error: 'Groceries changed since you opened it.', current: { id: 'c1', version: 3 }, changedBy: 'm1' });
  assert.equal(c.changedBy, 'm1');
  assert.equal(BudgetConflictSchema.parse({ error: 'x', current: null, changedBy: null }).current, null);
  assert.equal(BudgetLockedSchema.parse({ error: 'Locked', locked: true }).locked, true);
  assert.equal(BudgetLockedSchema.safeParse({ error: 'Locked', locked: false }).success, false);
});

test('months and cents are checked', () => {
  assert.equal(MonthSchema.safeParse('2026-12').success, true);
  for (const bad of ['2026-13', '2026-1', '2026-12-01', '26-12', '2026-00']) assert.equal(MonthSchema.safeParse(bad).success, false, bad);
  assert.equal(CentsSchema.safeParse(1.5).success, false);
  assert.equal(CentsSchema.safeParse(10).success, true);
});

test('plan input: whole cents from 0 to $10,000,000 and a version', () => {
  assert.ok(PlanInputSchema.parse({ plannedCents: 0, version: 1 }));
  assert.ok(PlanInputSchema.parse({ plannedCents: 1_000_000_000, version: 1 }));
  assert.equal(PlanInputSchema.safeParse({ plannedCents: -1, version: 1 }).success, false);
  assert.equal(PlanInputSchema.safeParse({ plannedCents: 1_000_000_001, version: 1 }).success, false);
  assert.equal(PlanInputSchema.safeParse({ plannedCents: 100 }).success, true, 'no version: the category has no plan row yet');
  assert.equal(PlanInputSchema.safeParse({ plannedCents: 100, version: 0 }).success, false);
});

test('group, category, setup and month-start inputs', () => {
  assert.ok(GroupInputSchema.parse({ name: 'Home', kind: 'spending' }));
  assert.equal(GroupInputSchema.safeParse({ name: '', kind: 'spending' }).success, false);
  assert.equal(GroupInputSchema.safeParse({ name: 'x', kind: 'other' }).success, false);
  assert.ok(CategoryInputSchema.parse({ groupId: 'g1', name: 'Groceries', emoji: '🛒' }));
  assert.ok(SetupInputSchema.parse({ starter: true }));
  assert.equal(SetupInputSchema.safeParse({}).success, false);
  assert.ok(MonthStartInputSchema.parse({ copyFrom: '2026-11' }));
  assert.ok(MonthStartInputSchema.parse({}));
});

test('transaction input and patch', () => {
  assert.ok(TransactionInputSchema.parse({ date: '2026-12-01', amountCents: 450, name: 'Coffee', accountId: null }));
  assert.equal(TransactionInputSchema.safeParse({ date: 'Dec 1', amountCents: 450, name: 'Coffee' }).success, false);
  assert.equal(TransactionInputSchema.safeParse({ date: '2026-12-01', amountCents: 450, name: '' }).success, false);
  assert.ok(TransactionPatchSchema.parse({ version: 2, splits: [{ categoryId: 'c1', amountCents: 450 }], state: 'categorized', note: null, budgetMonth: '2026-12', makeRule: true }));
  assert.equal(TransactionPatchSchema.safeParse({ splits: [] }).success, false, 'version is required');
  assert.equal(TransactionPatchSchema.safeParse({ version: 1, splits: [{ categoryId: 'c1', amountCents: 0 }] }).success, false, 'a part of 0');
});

test('rule input', () => {
  assert.ok(RuleInputSchema.parse({ field: 'merchant', match: 'contains', pattern: 'luigi', outcome: 'category', categoryId: 'c1', accountId: null }));
  assert.equal(RuleInputSchema.safeParse({ field: 'amount', match: 'is', pattern: 'x', outcome: 'excluded' }).success, false);
  assert.equal(RuleInputSchema.safeParse({ field: 'merchant', match: 'is', pattern: '', outcome: 'excluded' }).success, false);
});

test('response rows: a transaction row never carries sealed text or tokens, a month view has the headline numbers', () => {
  const row = TransactionRowSchema.parse({ id: 't1', accountId: null, source: 'manual', pending: false, amountCents: 450, date: '2026-12-01', budgetMonth: '2026-12', name: 'Coffee', merchant: null, note: null, state: 'uncategorized', sortedBy: null, splits: [], needsReview: false, hint: null, version: 1, createdBy: null });
  assert.equal((row as any).details, undefined);
  const view = MonthViewSchema.parse({ month: '2026-12', hasPlan: true, groups: [], incomePlannedCents: 0, incomeReceivedCents: 0, leftToBudgetCents: 0, pendingCents: 0, toSort: { count: 0, cents: 0 }, needsReview: { count: 0, cents: 0 } });
  assert.equal(view.hasPlan, true);
});
