// Budget math: pure, exact and shared (design D15, D19, "Month view accounting"). This file has no
// imports, so it is copied as it is to web/src/budget-math.ts (budget-math.test.ts fails when the two
// differ, the way upkeep-rules.ts is checked). Amounts are integer cents in Plaid's sign: positive =
// money out, negative = money in. Nothing here uses a float for money; a non-whole number is refused.

export type GroupKindName = 'income' | 'spending';
export type StateName = 'uncategorized' | 'categorized' | 'excluded';
type Flag = boolean | 0 | 1;

export type MathGroup = { id: string; kind: GroupKindName; sort: number; archived: Flag };
export type MathCategory = { id: string; groupId: string; sort: number; archived: Flag };
export type MathPlan = { categoryId: string; plannedCents: number; version: number };
/** Read 3 of the month view: the sum of the parts per category, split by pending (posted `pending: 0`). */
export type PartSum = { categoryId: string; pending: Flag; cents: number };
/** Read 4: rows (not removed, not Not in budget) grouped by pending, state and needs_review. `cents` is
 * the sum of their amounts; `diffCents` the sum of amount minus its parts. */
export type OpenSum = { pending: Flag; state: StateName; needsReview: Flag; count: number; cents: number; diffCents: number };

export type MonthViewInput = {
  month: string;
  /** A `budget_months` row exists: "no plan yet" is different from "all zero" (R8.5). */
  hasPlan: boolean;
  groups: MathGroup[];
  categories: MathCategory[];
  plans: MathPlan[];
  parts: PartSum[];
  open: OpenSum[];
};

export type MonthCategoryView = { id: string; plannedCents: number; spentCents: number; remainingCents: number; pendingCents: number; planVersion: number | null };
export type MonthGroupView = { id: string; plannedCents: number; spentCents: number; remainingCents: number; pendingCents: number; categories: MonthCategoryView[] };
export type MonthViewResult = {
  month: string;
  hasPlan: boolean;
  groups: MonthGroupView[];
  incomePlannedCents: number;
  incomeReceivedCents: number;
  leftToBudgetCents: number;
  pendingCents: number;
  toSort: { count: number; cents: number };
  needsReview: { count: number; cents: number };
};

const whole = (n: number, what: string): number => {
  if (!Number.isSafeInteger(n)) throw new Error(`budget math: ${what} must be whole cents`);
  return n;
};
const on = (f: Flag) => f === true || f === 1;
const byOrder = <T extends { sort: number }>(items: T[]): T[] => items.map((x, i) => ({ x, i })).sort((a, b) => a.x.sort - b.x.sort || a.i - b.i).map((e) => e.x);

/** The month view (R6, R9, R13), from the 4 reads. Rules, in order:
 * 1. Pending rows count zero in every total. They feed only the pending lines, per category and for
 *    the month, and are never "to sort".
 * 2. A posted row counts once: each part in its category; on a row in review (D19) the difference
 *    between the amount and its parts is Needs review; an unsorted row is Uncategorized ("to sort").
 * 3. Spending categories: spent = posted money out minus posted refunds (it can go below zero,
 *    shown as "[amount] back"). Income categories: "spent" is the money received (money in, positive),
 *    "remaining" is planned minus received and the pending line is money coming in.
 * 4. Left to budget = planned income minus planned spending.
 * An archived category or group shows only in a month where it has a plan or money. */
export function monthView(input: MonthViewInput): MonthViewResult {
  const plans = new Map<string, MathPlan>();
  for (const p of input.plans) plans.set(p.categoryId, { ...p, plannedCents: whole(p.plannedCents, 'a plan') });
  const posted = new Map<string, number>();
  const pending = new Map<string, number>();
  for (const s of input.parts) {
    const map = on(s.pending) ? pending : posted;
    map.set(s.categoryId, (map.get(s.categoryId) ?? 0) + whole(s.cents, 'a part'));
  }

  let incomePlanned = 0;
  let spendingPlanned = 0;
  let incomeReceived = 0;
  const groups: MonthGroupView[] = [];
  for (const g of byOrder(input.groups)) {
    const income = g.kind === 'income';
    const sign = income ? -1 : 1; // money in is negative in Plaid's sign: income shows it as a positive amount received
    const categories: MonthCategoryView[] = [];
    for (const c of byOrder(input.categories.filter((x) => x.groupId === g.id))) {
      const plan = plans.get(c.id);
      const planned = plan?.plannedCents ?? 0;
      const spent = sign * (posted.get(c.id) ?? 0);
      const pend = sign * (pending.get(c.id) ?? 0);
      if (on(c.archived) && !plan && spent === 0 && pend === 0 && !posted.has(c.id) && !pending.has(c.id)) continue;
      categories.push({ id: c.id, plannedCents: planned, spentCents: spent, remainingCents: planned - spent, pendingCents: pend, planVersion: plan?.version ?? null });
    }
    if (on(g.archived) && !categories.length) continue;
    const sum = (f: (c: MonthCategoryView) => number) => categories.reduce((n, c) => n + f(c), 0);
    const plannedCents = sum((c) => c.plannedCents);
    const spentCents = sum((c) => c.spentCents);
    if (income) { incomePlanned += plannedCents; incomeReceived += spentCents; } else spendingPlanned += plannedCents;
    groups.push({ id: g.id, plannedCents, spentCents, remainingCents: plannedCents - spentCents, pendingCents: sum((c) => c.pendingCents), categories });
  }

  const toSort = { count: 0, cents: 0 };
  const needsReview = { count: 0, cents: 0 };
  let pendingCents = 0;
  for (const o of input.open) {
    whole(o.cents, 'a total');
    whole(o.diffCents, 'a difference');
    if (on(o.pending)) pendingCents += o.cents;
    else if (o.state === 'uncategorized') { toSort.count += o.count; toSort.cents += o.cents; }
    else if (o.state === 'categorized' && on(o.needsReview)) { needsReview.count += o.count; needsReview.cents += o.diffCents; }
  }
  return {
    month: input.month, hasPlan: input.hasPlan, groups,
    incomePlannedCents: incomePlanned, incomeReceivedCents: incomeReceived, leftToBudgetCents: incomePlanned - spendingPlanned,
    pendingCents, toSort, needsReview,
  };
}

/** Left to budget as the screen words it (R8.4): money to give a job, nothing left, or too much planned. */
export type LeftToBudgetState = 'left' | 'balanced' | 'over';
export const leftToBudgetState = (cents: number): LeftToBudgetState => (cents > 0 ? 'left' : cents < 0 ? 'over' : 'balanced');

/** "[amount] over" (R9.3) or "[amount] back" (R13.3); otherwise ok. `cents` is the amount to show. */
export function categoryStatus(plannedCents: number, spentCents: number): { kind: 'ok' | 'over' | 'back'; cents: number } {
  if (spentCents < 0) return { kind: 'back', cents: -spentCents };
  if (spentCents > plannedCents) return { kind: 'over', cents: spentCents - plannedCents };
  return { kind: 'ok', cents: 0 };
}

/** The view with one category's plan changed and every total that depends on it recomputed, so the
 * screen can update "Left to budget" before the server answers (R8.3). `kinds` maps group id to kind.
 * Returns a new view; the given one is not changed. A category that isn't in the view changes nothing. */
export function applyPlan(view: MonthViewResult, kinds: ReadonlyMap<string, GroupKindName>, categoryId: string, plannedCents: number): MonthViewResult {
  whole(plannedCents, 'a plan');
  if (!view.groups.some((g) => g.categories.some((c) => c.id === categoryId))) return view;
  let incomePlanned = 0;
  let spendingPlanned = 0;
  const groups = view.groups.map((g) => {
    const categories = g.categories.map((c) => (c.id === categoryId ? { ...c, plannedCents, remainingCents: plannedCents - c.spentCents } : c));
    const planned = categories.reduce((n, c) => n + c.plannedCents, 0);
    if (kinds.get(g.id) === 'income') incomePlanned += planned; else spendingPlanned += planned;
    return { ...g, categories, plannedCents: planned, remainingCents: planned - g.spentCents };
  });
  return { ...view, groups, incomePlannedCents: incomePlanned, leftToBudgetCents: incomePlanned - spendingPlanned };
}

// --- Months --------------------------------------------------------------------------------------

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY = /^(\d{4}-(0[1-9]|1[0-2]))-\d{2}$/;

/** The budget month a row counts in: the month of the authorized date, else of the date (R9.7). */
export function budgetMonthOf(authorizedDate: string | null | undefined, date: string): string {
  const day = authorizedDate || date;
  const m = DAY.exec(day);
  if (!m) throw new Error('budget math: not a YYYY-MM-DD day');
  return m[1];
}

export function addMonths(month: string, n: number): string {
  if (!MONTH.test(month)) throw new Error('budget math: not a YYYY-MM month');
  const total = Number(month.slice(0, 4)) * 12 + (Number(month.slice(5)) - 1) + n;
  return `${String(Math.floor(total / 12)).padStart(4, '0')}-${String((total % 12) + 1).padStart(2, '0')}`;
}
/** Negative when `a` is before `b`. */
export const compareMonths = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** How many months from `a` to `b` (negative when `b` is earlier). */
export const monthsBetween = (a: string, b: string): number => Number(b.slice(0, 4)) * 12 + Number(b.slice(5)) - (Number(a.slice(0, 4)) * 12 + Number(a.slice(5)));

/** "$1,234.50", "-$15.00" (US English: the screen formats its own amounts; this is for error text). */
export function formatCents(cents: number): string {
  whole(cents, 'an amount');
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${cents < 0 ? '-' : ''}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

// --- Split checks (R10.3, R13.5, D19) ------------------------------------------------------------

export type SplitPart = { categoryId: string; amountCents: number };
export type SplitCheck =
  | { ok: true; needsReview: boolean }
  | {
    ok: false;
    /** `empty`: no parts; `part`: a part with no amount or fractional cents; `income`: money out into an income category; `sum`: the parts don't add up. */
    code: 'empty' | 'part' | 'income' | 'sum';
    /** amount minus parts: positive = still to put somewhere, negative = too much. */
    differenceCents: number;
    partsCents: number;
  };

/** Checks the parts of a sort. Each part is a whole, non-zero amount; a part in an income category must
 * be money in (a split may still combine both); the parts add up exactly to the amount, except on a
 * row in review (`inReview`), where they may differ and the row stays in review until they add up.
 * Returns codes and amounts, not text: the server words the 400 (classify.ts splitErrorText) and the
 * screen words its own hint. */
export function checkSplits(i: { amountCents: number; splits: SplitPart[]; incomeCategoryIds: ReadonlySet<string>; inReview?: boolean }): SplitCheck {
  const fail = (code: 'empty' | 'part' | 'income' | 'sum', partsCents = 0, differenceCents = 0): SplitCheck => ({ ok: false, code, differenceCents, partsCents });
  if (!i.splits.length) return fail('empty');
  let parts = 0;
  for (const s of i.splits) {
    if (!Number.isSafeInteger(s.amountCents) || s.amountCents === 0) return fail('part');
    if (s.amountCents > 0 && i.incomeCategoryIds.has(s.categoryId)) return fail('income');
    parts += s.amountCents;
  }
  const difference = i.amountCents - parts;
  if (difference === 0) return { ok: true, needsReview: false };
  if (i.inReview) return { ok: true, needsReview: true };
  return fail('sum', parts, difference);
}
