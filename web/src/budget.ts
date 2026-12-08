// Budget's pure helpers: month names and steps, who sees the Budget tab, the words for money in the
// plan (left, over, back, pending, "Needs review"), recent categories and splits. No React, so
// node tests load it. The month math the server also does (Left to budget, spent) belongs in
// budget-math.ts (a copy of the server's math.ts); until that file lands, `plannedLeft` below does
// the one sum the Plan tab needs while a plan is typed.
import { formatDate, money, t, tn } from './i18n.ts'
import { ApiError } from './apiError.ts'
import type { BudgetCategory, BudgetGroup, GroupsAnswer, MonthView, Split, Transaction } from './budget-api.ts'

// --- Months -----------------------------------------------------------------------------------------

/** "2026-12-07" -> "2026-12". */
export const monthOf = (day: string): string => day.slice(0, 7)

/** `month` moved by `n` months ("2026-12", 1 -> "2027-01"). Plain arithmetic on the numbers: no Date, so no timezone shifts. */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number)
  const index = y * 12 + (m - 1) + n
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
}

/** "December 2026" in the family's language. */
export const monthLabel = (month: string): string => {
  const [y, m] = month.split('-').map(Number)
  return formatDate(new Date(Date.UTC(y, m - 1, 15)), { month: 'long', year: 'numeric' }, 'UTC')
}

/** Whether the month switcher may go back from `month`: not before the budget's start month. */
export const canGoBack = (month: string, startMonth: string | null): boolean => !startMonth || month > startMonth

// --- Who sees the Budget tab ------------------------------------------------------------------------

/** `open`: a grown-up's own device. `locked`: a shared device, shown with a lock and "Locked". `hidden`: no entry. */
export type BudgetNav = 'open' | 'locked' | 'hidden'
export type AccessHint = { nav: BudgetNav; setOwner: boolean }
type MeInfo = { scope: string; kind?: string; owner?: string | null; deviceKind?: string | null }
type Person = { id: string; grownUp?: boolean }

/** What the app can tell about Budget from /api/me and the members list (the server stays the
 * authority: GET /api/budget/access). `setOwner`: a full-access sign-in that belongs to nobody, so
 * Budget asks for the grown-up sign-in and says how to make this a grown-up's own device. */
export function budgetAccessHint(me: MeInfo | null, members: Person[]): AccessHint {
  if (!me || me.kind === 'oauth') return { nav: 'hidden', setOwner: false }
  const owner = members.find(m => m.id === me.owner)
  if (me.scope === 'admin') {
    if (owner?.grownUp) return { nav: 'open', setOwner: false }
    return { nav: 'locked', setOwner: !me.owner || (!!owner && !owner.grownUp) }
  }
  // A display key: the wall (or one with no owner, from before owners) opens with a grown-up sign-in; a kid's, a grown-up's everyday one and the widget keys never do.
  const kind = me.deviceKind ?? (owner ? (owner.grownUp ? 'grownup' : 'kid') : me.owner === 'shared' || !me.owner ? 'wall' : 'kid')
  return { nav: kind === 'wall' ? 'locked' : 'hidden', setOwner: false }
}

// --- Money in words ---------------------------------------------------------------------------------

export type LeftState = 'left' | 'over' | 'zero'
/** "Left to budget" in words (R8.4): above $0, below $0, or exactly $0. Never only a color. */
export function leftToBudget(cents: number): { state: LeftState; text: string } {
  if (cents > 0) return { state: 'left', text: t('{amount} left to budget', { amount: money(cents) }) }
  if (cents < 0) return { state: 'over', text: t('{amount} over budget', { amount: money(-cents) }) }
  return { state: 'zero', text: t('Every dollar has a job') }
}

export type RemainingKind = 'left' | 'over' | 'back'
/** A category's line: "$40 left", "$12 over" (R9.3), or "$8 back" when refunds made spent negative (R13.3). */
export function remainingStatus(c: { spentCents: number; remainingCents: number }): { kind: RemainingKind; text: string } {
  if (c.remainingCents < 0) return { kind: 'over', text: t('{amount} over', { amount: money(-c.remainingCents) }) }
  if (c.spentCents < 0) return { kind: 'back', text: t('{amount} back', { amount: money(-c.spentCents) }) }
  return { kind: 'left', text: t('{amount} left', { amount: money(c.remainingCents) }) }
}

/** "$40 pending": information only, never part of a total (R6.3). Null when there's none. */
export const pendingText = (cents: number): string | null => (cents > 0 ? t('{amount} pending', { amount: money(cents) }) : null)

/** The share of a plan already spent, 0 to 100, for the progress bar. A plan of $0 with spending counts as full. */
export const spentPercent = (plannedCents: number, spentCents: number): number =>
  plannedCents <= 0 ? (spentCents > 0 ? 100 : 0) : Math.max(0, Math.min(100, Math.round((spentCents / plannedCents) * 100)))

/** "To sort: 3". */
export const toSortText = (n: number): string => t('To sort: {n}', { n })
/** "Needs review: 2". */
export const needsReviewText = (n: number): string => t('Needs review: {n}', { n })

/** Money in shows a plus, money out none; the amount is always shown without a minus sign (amounts are Plaid's: positive = out). */
export const amountText = (cents: number): string => (cents < 0 ? `+${money(-cents)}` : money(cents))
export const directionText = (cents: number): string => (cents < 0 ? t('Money in') : t('Money out'))

/** Dollars as typed ("12", "12.5", "$1,200.00") to whole cents; null when it isn't an amount. */
export function parseAmount(text: string): number | null {
  const v = text.trim().replace(/^\$/, '').replace(/,/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(v)) return null
  return Math.round(Number(v) * 100)
}

/** Whole cents as the plain number a field shows: 1250 -> "12.50", 1200 -> "12". */
export const amountField = (cents: number): string => (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100))

// --- Left to budget while a plan is typed -----------------------------------------------------------

/** Planned income minus planned spending for a month, with `overrides` (category id -> cents)
 * standing in for what is typed. Temporary stand-in for budget-math.ts. */
export function plannedLeft(view: MonthView, kindOf: (groupId: string) => 'income' | 'spending' | undefined, overrides: Record<string, number> = {}): number {
  let income = 0
  let spending = 0
  for (const g of view.groups) {
    const planned = g.categories.reduce((sum, c) => sum + (overrides[c.id] ?? c.plannedCents), 0)
    if (kindOf(g.id) === 'income') income += planned
    else spending += planned
  }
  return income - spending
}

/** The month with typed plan amounts (category id -> cents) standing in, so planned, remaining and the group totals
 * follow a change at once, before the server has answered. Temporary stand-in for budget-math.ts. */
export function withPlans(view: MonthView, overrides: Record<string, number>): MonthView {
  if (!Object.keys(overrides).length) return view
  const groups = view.groups.map(g => {
    const categories = g.categories.map(c => (c.id in overrides ? { ...c, plannedCents: overrides[c.id], remainingCents: overrides[c.id] - c.spentCents } : c))
    return { ...g, categories, plannedCents: categories.reduce((n, c) => n + c.plannedCents, 0), remainingCents: categories.reduce((n, c) => n + c.remainingCents, 0) }
  })
  return { ...view, groups }
}

// --- Transactions -----------------------------------------------------------------------------------

export type Badge = { key: 'pending' | 'review' | 'hand' | 'added-by' | 'hint' | 'not-in-budget'; text: string }

/** The words beside a transaction, so nothing depends on color (R6.1, R20.6). `addedBy`: the grown-up's name, when known. */
export function transactionBadges(tx: Transaction, addedBy?: string | null): Badge[] {
  const out: Badge[] = []
  if (tx.pending) out.push({ key: 'pending', text: t('Pending') })
  if (tx.needsReview) out.push({ key: 'review', text: t('Needs review') })
  if (tx.state === 'excluded') out.push({ key: 'not-in-budget', text: t('Not in budget') })
  if (tx.source === 'manual') out.push(addedBy ? { key: 'added-by', text: t('Added by {name}', { name: addedBy }) } : { key: 'hand', text: t('Added by hand') })
  if (tx.hint && tx.state === 'uncategorized') out.push({ key: 'hint', text: t('Looks like a transfer or card payment') })
  return out
}

/** The categories most recently used on `transactions` (newest first), at most `limit`, never an archived one (R20.3). */
export function recentCategories(transactions: Transaction[], categories: BudgetCategory[], limit = 5): string[] {
  const usable = new Set(categories.filter(c => !c.archived).map(c => c.id))
  const sorted = transactions.map((tx, i) => ({ tx, i })).sort((a, b) => (a.tx.date < b.tx.date ? 1 : a.tx.date > b.tx.date ? -1 : a.i - b.i))
  const seen: string[] = []
  for (const { tx } of sorted) {
    if (tx.sortedBy !== 'person') continue
    for (const s of tx.splits) if (usable.has(s.categoryId) && !seen.includes(s.categoryId)) seen.push(s.categoryId)
  }
  return seen.slice(0, limit)
}

/** The amount of a transaction not yet in a part: positive means some is left, negative means the parts add up to too much. */
export const splitDifference = (amountCents: number, parts: Pick<Split, 'amountCents'>[]): number => amountCents - parts.reduce((sum, p) => sum + p.amountCents, 0)

/** The live line under a parts editor (R10.3): "$4.30 left to sort", "$1 too much" or "The parts add up". */
export function differenceText(amountCents: number, parts: Pick<Split, 'amountCents'>[]): string {
  const left = splitDifference(amountCents, parts)
  const sign = amountCents < 0 ? -1 : 1
  if (left === 0) return t('The parts add up')
  return left * sign > 0 ? t('{amount} left to sort', { amount: money(Math.abs(left)) }) : t('{amount} too much', { amount: money(Math.abs(left)) })
}

/** What a row in review says (R6.7): the posted amount, what the parts add up to, and what isn't in a category. Null when the parts add up. */
export function reviewText(amountCents: number, parts: Pick<Split, 'amountCents'>[]): string | null {
  const left = splitDifference(amountCents, parts)
  if (left === 0) return null
  const posted = money(Math.abs(amountCents))
  const had = money(Math.abs(amountCents - left))
  return (left < 0) === (amountCents < 0)
    ? t("Posted at {posted}, not {had}. {amount} isn't in a category yet.", { posted, had, amount: money(Math.abs(left)) })
    : t('Posted at {posted}, not {had}. The parts add up to {amount} too much.', { posted, had, amount: money(Math.abs(left)) })
}

/** The one-tap fix for a row in review: "Add $4.30 to Groceries". */
export const addDifferenceLabel = (differenceCents: number, category: string): string => t('Add {amount} to {category}', { amount: money(Math.abs(differenceCents)), category })

/** `parts` with the difference added to the part in `categoryId` (R6.7's one-tap fix). */
export const addDifference = (amountCents: number, parts: Split[], categoryId: string): Split[] => {
  const left = splitDifference(amountCents, parts)
  return parts.map(p => (p.categoryId === categoryId ? { ...p, amountCents: p.amountCents + left } : p))
}

// --- Categories to pick from

/** Active categories a sum of this sign may go into: money out can't go into an income group (R13.5). */
export function usableCategories(data: GroupsAnswer, cents: number): BudgetCategory[] {
  const income = new Set(data.groups.filter(g => g.kind === 'income').map(g => g.id))
  return data.categories.filter(c => !c.archived && !data.groups.find(g => g.id === c.groupId)?.archived && (cents < 0 || !income.has(c.groupId)))
}

export function categoryOptions(data: GroupsAnswer, list: BudgetCategory[]) {
  const group = (id: string) => data.groups.find(g => g.id === id)
  return [...list].sort((a, b) => (group(a.groupId)?.sort ?? 0) - (group(b.groupId)?.sort ?? 0) || a.sort - b.sort)
    .map(c => ({ value: c.id, label: categoryLabel(c), detail: group(c.groupId)?.name }))
}

// --- Lookups ----------------------------------------------------------------------------------------

/** "🛒 Groceries", or just the name when it has no emoji. */
export const categoryLabel = (c: Pick<BudgetCategory, 'name' | 'emoji'>): string => (c.emoji ? `${c.emoji} ${c.name}` : c.name)

/** The kind of each group by id, for plannedLeft. */
export const kindsOf = (groups: BudgetGroup[]) => (id: string) => groups.find(g => g.id === id)?.kind

/** "Too many tries. Try again in 15 minutes." from the server's 429 (its body carries waitMinutes), else null. */
export function waitText(e: unknown): string | null {
  const wait = e instanceof ApiError && e.status === 429 ? (e.body as { waitMinutes?: number } | undefined)?.waitMinutes : undefined
  return typeof wait === 'number' ? tn(wait, 'Too many tries. Try again in {n} minute.', 'Too many tries. Try again in {n} minutes.') : null
}
