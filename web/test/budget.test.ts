import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BudgetCategory, GroupsAnswer, MonthView, Transaction } from '../src/budget-api.ts'
import { ApiError } from '../src/apiError.ts'
import {
  categoryOptions, usableCategories, waitText, addDifference, addDifferenceLabel, addMonths, amountField, amountText, budgetAccessHint, canGoBack, categoryLabel, differenceText, directionText, kindsOf, leftToBudget, monthLabel,
  monthOf, withPlans, needsReviewText, parseAmount, pendingText, plannedLeft, recentCategories, remainingStatus, reviewText, splitDifference, spentPercent, toSortText, transactionBadges,
} from '../src/budget.ts'

const members = [{ id: 'alex', grownUp: true }, { id: 'sam', grownUp: true }, { id: 'maya' }, { id: 'leo' }]

test('WB-01: a grown-up\'s own full-access device opens Budget directly', () => {
  assert.deepEqual(budgetAccessHint({ scope: 'admin', owner: 'alex' }, members), { nav: 'open', setOwner: false })
})

test('WB-01: a shared device shows the lock', () => {
  assert.deepEqual(budgetAccessHint({ scope: 'admin', owner: 'shared' }, members), { nav: 'locked', setOwner: false })
  assert.deepEqual(budgetAccessHint({ scope: 'display', owner: 'shared', deviceKind: 'wall' }, members), { nav: 'locked', setOwner: false })
  assert.deepEqual(budgetAccessHint({ scope: 'display', owner: null }, members), { nav: 'locked', setOwner: false }, 'paired before owners existed')
})

test('WB-01: a full-access sign-in that belongs to nobody gets the set-whose-device hint', () => {
  assert.deepEqual(budgetAccessHint({ scope: 'admin', owner: null }, members), { nav: 'locked', setOwner: true })
  assert.deepEqual(budgetAccessHint({ scope: 'admin', owner: 'maya' }, members), { nav: 'locked', setOwner: true })
})

test('WB-01: kids\' and everyday-access devices get no entry', () => {
  assert.equal(budgetAccessHint({ scope: 'display', owner: 'leo', deviceKind: 'kid' }, members).nav, 'hidden')
  assert.equal(budgetAccessHint({ scope: 'display', owner: 'leo' }, members).nav, 'hidden')
  assert.equal(budgetAccessHint({ scope: 'display', owner: 'alex', deviceKind: 'grownup' }, members).nav, 'hidden')
  assert.equal(budgetAccessHint({ scope: 'display', owner: 'alex' }, members).nav, 'hidden')
  assert.equal(budgetAccessHint({ scope: 'display', owner: 'ghost' }, members).nav, 'hidden')
  assert.equal(budgetAccessHint({ scope: 'display', deviceKind: 'widgets' }, members).nav, 'hidden')
  assert.equal(budgetAccessHint({ scope: 'admin', kind: 'oauth' }, members).nav, 'hidden')
  assert.equal(budgetAccessHint(null, members).nav, 'hidden')
})

test('months step and read in the family\'s language, with no timezone drift', () => {
  assert.equal(addMonths('2026-12', 1), '2027-01')
  assert.equal(addMonths('2026-01', -1), '2025-12')
  assert.equal(addMonths('2026-05', 0), '2026-05')
  assert.equal(monthOf('2026-12-31'), '2026-12')
  assert.equal(monthLabel('2026-12'), 'December 2026')
  assert.equal(monthLabel('2027-01'), 'January 2027')
  assert.equal(canGoBack('2026-12', '2026-11'), true)
  assert.equal(canGoBack('2026-11', '2026-11'), false)
  assert.equal(canGoBack('2020-01', null), true)
})

test('WB-03: Left to budget has three states, each in words', () => {
  assert.deepEqual(leftToBudget(25000), { state: 'left', text: '$250 left to budget' })
  assert.deepEqual(leftToBudget(-1250), { state: 'over', text: '$12.50 over budget' })
  assert.deepEqual(leftToBudget(0), { state: 'zero', text: 'Every dollar has a job' })
})

test('WB-03: a category says left, over or back; pending is a separate line', () => {
  assert.deepEqual(remainingStatus({ spentCents: 6000, remainingCents: 4000 }), { kind: 'left', text: '$40 left' })
  assert.deepEqual(remainingStatus({ spentCents: 11200, remainingCents: -1200 }), { kind: 'over', text: '$12 over' })
  assert.deepEqual(remainingStatus({ spentCents: -800, remainingCents: 5800 }), { kind: 'back', text: '$8 back' }, 'refunds below zero are shown, not hidden')
  assert.equal(pendingText(4000), '$40 pending')
  assert.equal(pendingText(0), null)
  assert.equal(toSortText(3), 'To sort: 3')
  assert.equal(needsReviewText(2), 'Needs review: 2')
})

test('the progress bar stays between 0 and 100', () => {
  assert.equal(spentPercent(10000, 2500), 25)
  assert.equal(spentPercent(10000, 25000), 100)
  assert.equal(spentPercent(10000, -500), 0)
  assert.equal(spentPercent(0, 500), 100)
  assert.equal(spentPercent(0, 0), 0)
})

test('amounts: money in shows a plus and a word; typed amounts become whole cents', () => {
  assert.equal(amountText(1250), '$12.50')
  assert.equal(amountText(-210000), '+$2,100')
  assert.equal(directionText(-5), 'Money in')
  assert.equal(directionText(5), 'Money out')
  assert.equal(parseAmount('12.5'), 1250)
  assert.equal(parseAmount('$1,200.00'), 120000)
  assert.equal(parseAmount(' 0.07 '), 7)
  assert.equal(parseAmount('1.234'), null)
  assert.equal(parseAmount('abc'), null)
  assert.equal(parseAmount(''), null)
  assert.equal(amountField(1250), '12.50')
  assert.equal(amountField(1200), '12')
})

const tx = (p: Partial<Transaction>): Transaction => ({
  id: 'x', accountId: 'a1', source: 'plaid', pending: false, amountCents: 1000, date: '2026-12-01', budgetMonth: '2026-12', name: 'Store', merchant: null, note: null,
  state: 'uncategorized', sortedBy: null, splits: [], needsReview: false, hint: null, version: 1, ...p,
})

test('WB-03: the words beside a transaction, none of them only a color', () => {
  assert.deepEqual(transactionBadges(tx({ pending: true })).map(b => b.text), ['Pending'])
  assert.deepEqual(transactionBadges(tx({ needsReview: true, state: 'categorized' })).map(b => b.text), ['Needs review'])
  assert.deepEqual(transactionBadges(tx({ source: 'manual' })).map(b => b.text), ['Added by hand'])
  assert.deepEqual(transactionBadges(tx({ source: 'manual' }), 'Alex').map(b => b.text), ['Added by Alex'])
  assert.deepEqual(transactionBadges(tx({ state: 'excluded' })).map(b => b.text), ['Not in budget'])
  assert.deepEqual(transactionBadges(tx({ hint: 'transfer' })).map(b => b.text), ['Looks like a transfer or card payment'])
  assert.deepEqual(transactionBadges(tx({ hint: 'transfer', state: 'excluded' })).map(b => b.text), ['Not in budget'], 'the hint goes once it is decided')
  assert.deepEqual(transactionBadges(tx({})), [])
})

const cat = (id: string, archived = false): BudgetCategory => ({ id, groupId: 'g', name: id, emoji: null, sort: 0, archived, version: 1 })

test('WB-02: recent categories are the five last used, newest first, never archived', () => {
  const done = (id: string, date: string, ...ids: string[]) => tx({ id, date, state: 'categorized', sortedBy: 'person', splits: ids.map(c => ({ categoryId: c, amountCents: 1 })) })
  const list = [
    done('1', '2026-12-06', 'food'), done('2', '2026-12-05', 'gas'), done('3', '2026-12-05', 'food'), done('4', '2026-12-04', 'fun', 'kids'),
    done('5', '2026-12-03', 'old'), done('6', '2026-12-02', 'gym'), done('7', '2026-12-01', 'pets'),
    tx({ id: '8', date: '2026-12-07', state: 'categorized', sortedBy: 'rule', splits: [{ categoryId: 'rule-only', amountCents: 1 }] }),
  ]
  const all = ['food', 'gas', 'fun', 'kids', 'old', 'gym', 'pets', 'rule-only'].map(id => cat(id, id === 'old'))
  assert.deepEqual(recentCategories(list, all), ['food', 'gas', 'fun', 'kids', 'gym'])
  assert.deepEqual(recentCategories(list, all, 2), ['food', 'gas'])
  assert.deepEqual(recentCategories([], all), [])
})

test('WB-04: a row in review says what posted and what is not in a category yet', () => {
  assert.equal(reviewText(5230, [{ amountCents: 4800 }]), "Posted at $52.30, not $48. $4.30 isn't in a category yet.")
  assert.equal(reviewText(4000, [{ amountCents: 4800 }]), 'Posted at $40, not $48. The parts add up to $8 too much.')
  assert.equal(reviewText(4800, [{ amountCents: 4800 }]), null)
  assert.equal(addDifferenceLabel(430, 'Groceries'), 'Add $4.30 to Groceries')
})

test('splits: the live difference and the one-tap fix', () => {
  assert.equal(splitDifference(5230, [{ amountCents: 4800 }]), 430)
  assert.equal(differenceText(5230, [{ amountCents: 4800 }]), '$4.30 left to sort')
  assert.equal(differenceText(5230, [{ amountCents: 5300 }]), '$0.70 too much')
  assert.equal(differenceText(5230, [{ amountCents: 5230 }]), 'The parts add up')
  assert.equal(differenceText(-5000, [{ amountCents: -3000 }]), '$20 left to sort', 'money in works the same way')
  const parts = [{ categoryId: 'a', amountCents: 3000 }, { categoryId: 'b', amountCents: 1800 }]
  assert.deepEqual(addDifference(5230, parts, 'b'), [{ categoryId: 'a', amountCents: 3000 }, { categoryId: 'b', amountCents: 2230 }])
})

test('Left to budget while a plan is typed', () => {
  const view = {
    groups: [
      { id: 'inc', categories: [{ id: 'pay', plannedCents: 300000 }] },
      { id: 'food', categories: [{ id: 'groc', plannedCents: 50000 }, { id: 'out', plannedCents: 20000 }] },
    ],
  } as unknown as MonthView
  const kind = kindsOf([{ id: 'inc', name: 'Income', kind: 'income', sort: 0, archived: false, version: 1 }, { id: 'food', name: 'Food', kind: 'spending', sort: 1, archived: false, version: 1 }])
  assert.equal(plannedLeft(view, kind), 230000)
  assert.equal(plannedLeft(view, kind, { groc: 80000 }), 200000)
})

test('a category with an emoji shows it first', () => {
  assert.equal(categoryLabel({ name: 'Groceries', emoji: '🛒' }), '🛒 Groceries')
  assert.equal(categoryLabel({ name: 'Gas', emoji: null }), 'Gas')
})

test('a typed plan moves the category and its group at once', () => {
  const view = { groups: [{ id: 'food', plannedCents: 70000, spentCents: 30000, remainingCents: 40000, pendingCents: 0, categories: [
    { id: 'groc', plannedCents: 50000, spentCents: 20000, remainingCents: 30000, pendingCents: 0, planVersion: 1 },
    { id: 'out', plannedCents: 20000, spentCents: 10000, remainingCents: 10000, pendingCents: 0, planVersion: 1 }] }] } as unknown as MonthView
  assert.equal(withPlans(view, {}), view)
  const next = withPlans(view, { groc: 15000 })
  assert.equal(next.groups[0].categories[0].remainingCents, -5000)
  assert.deepEqual([next.groups[0].plannedCents, next.groups[0].remainingCents], [35000, 5000])
  assert.equal(view.groups[0].plannedCents, 70000, 'the original is untouched')
})

const data: GroupsAnswer = {
  groups: [{ id: 'inc', name: 'Income', kind: 'income', sort: 0, archived: false, version: 1 }, { id: 'food', name: 'Food', kind: 'spending', sort: 1, archived: false, version: 1 }],
  categories: [
    { id: 'pay', groupId: 'inc', name: 'Paycheck', emoji: null, sort: 0, archived: false, version: 1 },
    { id: 'gro', groupId: 'food', name: 'Groceries', emoji: '🛒', sort: 1, archived: false, version: 1 },
    { id: 'old', groupId: 'food', name: 'Old', emoji: null, sort: 0, archived: true, version: 1 },
  ],
}

test('money out can\'t go into an income category; money in can go anywhere; archived are never offered', () => {
  assert.deepEqual(usableCategories(data, 5000).map(c => c.id), ['gro'])
  assert.deepEqual(usableCategories(data, -5000).map(c => c.id), ['pay', 'gro'])
  assert.deepEqual(categoryOptions(data, usableCategories(data, -1)), [{ value: 'pay', label: 'Paycheck', detail: 'Income' }, { value: 'gro', label: '🛒 Groceries', detail: 'Food' }])
})

test('too many PIN tries says how long to wait', () => {
  assert.equal(waitText(new ApiError(429, 'x', { waitMinutes: 15 })), 'Too many tries. Try again in 15 minutes.')
  assert.equal(waitText(new ApiError(429, 'x', { waitMinutes: 1 })), 'Too many tries. Try again in 1 minute.')
  assert.equal(waitText(new ApiError(400, 'x', { waitMinutes: 1 })), null)
  assert.equal(waitText(new ApiError(429, 'x')), null)
  assert.equal(waitText(new Error('x')), null)
})
