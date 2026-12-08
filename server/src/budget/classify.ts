// Budget classification, pure (design, "Applying one page"). This file holds the merchant rules (task
// 3.2). The import steps (carry-over, tombstones, transfers) are added by the import task and use the
// functions here. Never touches a database and never logs.
import { stored } from '../i18n.ts';
import { formatCents, type SplitCheck } from './math.ts';
import type { RuleField, RuleMatch, RuleOutcome, SortedBy, TransactionState } from './types.ts';

/** A rule with its pattern already opened (the stored pattern is sealed). */
export type Rule = { id: string; field: RuleField; match: RuleMatch; pattern: string; outcome: RuleOutcome; categoryId: string | null; accountId: string | null };
/** What a rule looks at on a transaction, with its text already opened. */
export type RuleTarget = { accountId: string | null; name: string; merchant: string | null; amountCents: number; state: TransactionState; sortedBy: SortedBy | null };
export type RuleResult = { ruleId: string; state: 'categorized' | 'excluded'; categoryId: string | null; sortedBy: 'rule' };

/** The text to compare: trimmed, spacing collapsed, lower case (R11.1). */
export const normalizeText = (s: string): string => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

/** Whether one rule's text and account fit a transaction. Money in and out alike (R11.7). */
export function ruleMatches(rule: Rule, t: Pick<RuleTarget, 'accountId' | 'name' | 'merchant'>): boolean {
  if (rule.accountId && rule.accountId !== t.accountId) return false;
  const pattern = normalizeText(rule.pattern);
  if (!pattern) return false;
  const text = rule.field === 'merchant' ? t.merchant : t.name;
  if (!text) return false;
  const have = normalizeText(text);
  return rule.match === 'is' ? have === pattern : have.includes(pattern);
}

/** Whether a rule may sort this row: only rows nobody chose (R11.3). A row sorted by a person, carried
 * over from a pending choice or matched as a transfer is never touched. `onlyUncategorized` (the import)
 * leaves even the rows a rule sorted earlier alone; "apply" may re-sort those. */
export function canRuleSort(t: Pick<RuleTarget, 'state' | 'sortedBy'>, o: { onlyUncategorized?: boolean } = {}): boolean {
  if (t.state === 'uncategorized') return true;
  return !o.onlyUncategorized && t.sortedBy === 'rule';
}

/** The rules that can fire, in their order: not turned off, and whose category (when the outcome is a
 * category) exists and isn't archived (R11.6). */
export function activeRules<T extends Rule & { enabled: boolean | 0 | 1 }>(rules: T[], archivedCategoryIds: ReadonlySet<string> = new Set()): T[] {
  return rules.filter((r) => !!r.enabled && (r.outcome === 'excluded' || (!!r.categoryId && !archivedCategoryIds.has(r.categoryId))));
}

/** The first matching rule in order (R11.2), or null. A rule that would put money out into an income
 * category is passed over (R13.5), so the next rule can still fire. */
export function classifyByRules(rules: Rule[], t: RuleTarget, o: { onlyUncategorized?: boolean; incomeCategoryIds?: ReadonlySet<string> } = {}): RuleResult | null {
  if (!canRuleSort(t, o)) return null;
  for (const r of rules) {
    if (!ruleMatches(r, t)) continue;
    if (r.outcome === 'excluded') return { ruleId: r.id, state: 'excluded', categoryId: null, sortedBy: 'rule' };
    if (!r.categoryId) continue;
    if (t.amountCents > 0 && o.incomeCategoryIds?.has(r.categoryId)) continue;
    return { ruleId: r.id, state: 'categorized', categoryId: r.categoryId, sortedBy: 'rule' };
  }
  return null;
}

/** The 400 text for a failed split check (R10.3, R13.5), in English: app.ts translates it on the way out. */
export function splitErrorText(check: Extract<SplitCheck, { ok: false }>, amountCents: number): string {
  if (check.code === 'income') return stored('error', 'Income categories only take money coming in.');
  if (check.code === 'part') return stored('error', 'Every part needs an amount.');
  if (check.code === 'empty') return stored('error', 'Pick at least one category.');
  const parts = formatCents(check.partsCents);
  const amount = formatCents(amountCents);
  return check.differenceCents > 0
    ? stored('error', 'The parts add up to {parts}; the purchase is {amount} ({rest} left).', { parts, amount, rest: formatCents(check.differenceCents) })
    : stored('error', 'The parts add up to {parts}; the purchase is {amount} ({rest} too much).', { parts, amount, rest: formatCents(-check.differenceCents) });
}
