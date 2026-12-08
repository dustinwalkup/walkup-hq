// node --test test/ (npm test). The Budget math copy in web/src/budget-math.ts: identical to the server's
// (task 3.4), and the live "Left to budget" update the Plan tab uses (R8.3).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { applyPlan, categoryStatus, checkSplits, formatCents, leftToBudgetState, monthView, addMonths, budgetMonthOf, compareMonths, monthsBetween } from '../src/budget-math.ts'

test('budget-math: identical to the server copy', () => {
  const here = import.meta.dirname
  const read = (p: string) => readFileSync(path.join(here, p), 'utf8')
  assert.equal(read('../src/budget-math.ts'), read('../../server/src/budget/math.ts'), 'copy server/src/budget/math.ts to web/src/budget-math.ts')
})

const view = () => monthView({
  month: '2026-12', hasPlan: true,
  groups: [{ id: 'gi', kind: 'income', sort: 0, archived: false }, { id: 'gf', kind: 'spending', sort: 1, archived: false }],
  categories: [{ id: 'pay', groupId: 'gi', sort: 0, archived: false }, { id: 'din', groupId: 'gf', sort: 0, archived: false }],
  plans: [{ categoryId: 'pay', plannedCents: 400000, version: 1 }, { categoryId: 'din', plannedCents: 20000, version: 1 }],
  parts: [{ categoryId: 'din', pending: 0, cents: 24550 }, { categoryId: 'pay', pending: 0, cents: -150000 }],
  open: [],
})

test('the plan screen updates Left to budget at once as a plan changes', () => {
  const kinds = new Map([['gi', 'income'], ['gf', 'spending']] as const)
  const v = view()
  assert.equal(v.leftToBudgetCents, 380000)
  const w = applyPlan(v, kinds, 'din', 380000)
  assert.equal(w.leftToBudgetCents, 20000)
  assert.equal(leftToBudgetState(w.leftToBudgetCents), 'left')
  assert.equal(leftToBudgetState(applyPlan(w, kinds, 'din', 400000).leftToBudgetCents), 'balanced')
  assert.equal(leftToBudgetState(applyPlan(w, kinds, 'din', 450000).leftToBudgetCents), 'over')
})

test('spent, over and money received in whole cents', () => {
  const v = view()
  assert.deepEqual(categoryStatus(20000, 24550), { kind: 'over', cents: 4550 })
  assert.equal(v.groups[1].spentCents, 24550)
  assert.equal(v.incomeReceivedCents, 150000)
  assert.equal(formatCents(v.leftToBudgetCents), '$3,800.00')
})

test('months and split checks behave as on the server', () => {
  assert.equal(addMonths('2026-12', 1), '2027-01')
  assert.equal(budgetMonthOf('2026-11-30', '2026-12-02'), '2026-11')
  const r = checkSplits({ amountCents: 4800, splits: [{ categoryId: 'a', amountCents: 4799 }], incomeCategoryIds: new Set() })
  assert.deepEqual(r.ok ? null : [r.code, r.differenceCents, r.partsCents], ['sum', 1, 4799])
})

test('pending money, rows in review and unsorted rows feed the right lines', () => {
  const v = monthView({
    month: '2026-12', hasPlan: false,
    groups: [{ id: 'gi', kind: 'income', sort: 0, archived: false }, { id: 'gf', kind: 'spending', sort: 1, archived: false }, { id: 'ga', kind: 'spending', sort: 2, archived: true }],
    categories: [{ id: 'pay', groupId: 'gi', sort: 0, archived: false }, { id: 'din', groupId: 'gf', sort: 0, archived: false }, { id: 'old', groupId: 'gf', sort: 1, archived: true }, { id: 'gone', groupId: 'ga', sort: 0, archived: true }],
    plans: [{ categoryId: 'old', plannedCents: 100, version: 4 }],
    parts: [{ categoryId: 'din', pending: 1, cents: 4000 }, { categoryId: 'pay', pending: 0, cents: -5000 }, { categoryId: 'old', pending: 0, cents: 25 }],
    open: [
      { pending: 1, state: 'categorized', needsReview: 0, count: 1, cents: 4000, diffCents: 0 },
      { pending: 0, state: 'uncategorized', needsReview: 0, count: 2, cents: 3000, diffCents: 3000 },
      { pending: 0, state: 'categorized', needsReview: 1, count: 1, cents: 5230, diffCents: 430 },
      { pending: 0, state: 'categorized', needsReview: 0, count: 9, cents: 9999, diffCents: 0 },
    ],
  })
  assert.deepEqual([v.hasPlan, v.pendingCents, v.toSort, v.needsReview, v.incomeReceivedCents], [false, 4000, { count: 2, cents: 3000 }, { count: 1, cents: 430 }, 5000])
  assert.deepEqual(v.groups.map(g => g.id), ['gi', 'gf'], 'an archived group with nothing left is dropped')
  assert.deepEqual(v.groups[1].categories.map(c => [c.id, c.planVersion]), [['din', null], ['old', 4]])
  assert.throws(() => monthView({ month: '2026-12', hasPlan: true, groups: [], categories: [], plans: [], parts: [], open: [{ pending: 0, state: 'uncategorized', needsReview: 0, count: 1, cents: 1.5, diffCents: 0 }] }), /whole cents/)
})

test('applyPlan leaves a view alone for an unknown category; category words; money format', () => {
  const v = view()
  const kinds = new Map([['gi', 'income'], ['gf', 'spending']] as const)
  assert.equal(applyPlan(v, kinds, 'nope', 5), v)
  assert.deepEqual(categoryStatus(100, -5), { kind: 'back', cents: 5 })
  assert.deepEqual(categoryStatus(100, 100), { kind: 'ok', cents: 0 })
  assert.equal(formatCents(-1500), '-$15.00')
  assert.equal(formatCents(1), '$0.01')
})

test('split checks: every refusal, and the row in review', () => {
  const income = new Set(['pay'])
  const code = (amountCents: number, splits: { categoryId: string; amountCents: number }[], inReview = false) => {
    const r = checkSplits({ amountCents, splits, incomeCategoryIds: income, inReview })
    return r.ok ? `ok:${r.needsReview}` : r.code
  }
  assert.equal(code(100, []), 'empty')
  assert.equal(code(100, [{ categoryId: 'a', amountCents: 0 }]), 'part')
  assert.equal(code(100, [{ categoryId: 'pay', amountCents: 100 }]), 'income')
  assert.equal(code(-200000, [{ categoryId: 'pay', amountCents: -210000 }, { categoryId: 'a', amountCents: 10000 }]), 'ok:false')
  assert.equal(code(5230, [{ categoryId: 'a', amountCents: 4800 }]), 'sum')
  assert.equal(code(5230, [{ categoryId: 'a', amountCents: 4800 }], true), 'ok:true')
})

test('months: arithmetic across years, ordering, and bad input', () => {
  assert.equal(addMonths('2026-01', -1), '2025-12')
  assert.equal(compareMonths('2026-11', '2026-12'), -1)
  assert.equal(compareMonths('2026-12', '2026-11'), 1)
  assert.equal(compareMonths('2026-12', '2026-12'), 0)
  assert.equal(monthsBetween('2026-10', '2027-01'), 3)
  assert.throws(() => addMonths('soon', 1))
  assert.throws(() => budgetMonthOf(null, 'soon'))
  assert.equal(budgetMonthOf(null, '2026-12-02'), '2026-12')
})
