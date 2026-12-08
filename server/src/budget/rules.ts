// The database side of merchant rules (task 5.4): the rule as the API shows it (its pattern is sealed
// at rest), the checks on a new or edited rule, and "apply": which rows a rule would sort, and the
// writes that sort them. Preview and apply share one function (`rulesToApply`), so the count a person
// is shown is the number of rows apply changes. Apply never touches a row a person sorted (R11.3).
// Nothing here emits an event or logs a body.
import type { EncryptionEnv } from '../crypto.ts';
import type { KinwallDb, KinwallStatement } from '../db.ts';
import { stored } from '../i18n.ts';
import { activeRules, classifyByRules, normalizeText, type Rule } from './classify.ts';
import { budgetAad, openText, sealText } from './seal.ts';
import { BudgetInputError, openWords, splitsFor, categoryFacts } from './transactions.ts';
import type { RuleDraft } from './transactions.ts';
import type { RuleField, RuleMatch, RuleOutcome, RuleRow, TransactionRow } from './types.ts';

type Env = { DB: KinwallDb } & EncryptionEnv;
const CHUNK = 50; // D1 allows 100 bound values in a statement

export type OpenRule = Rule & { enabled: boolean; sort: number; hits: number; lastHitAt: string | null; version: number; createdBy: string | null };

export async function openRule(env: EncryptionEnv, row: RuleRow): Promise<OpenRule> {
  return {
    id: row.id, field: row.field, match: row.match, pattern: await openText(env, row.pattern, budgetAad('budget_rules', row.id, 'pattern')), outcome: row.outcome,
    categoryId: row.category_id, accountId: row.account_id, enabled: !!row.enabled, sort: row.sort, hits: row.hits, lastHitAt: row.last_hit_at, version: row.version, createdBy: row.created_by,
  };
}

export const ruleDto = (r: OpenRule) => ({
  id: r.id, field: r.field, match: r.match, pattern: r.pattern, outcome: r.outcome, categoryId: r.categoryId, accountId: r.accountId, sort: r.sort, enabled: r.enabled, hits: r.hits,
  lastHitAt: r.lastHitAt, version: r.version,
  // Turned off by its category being removed: it keeps its text and asks for a new category (R11.6).
  needsCategory: !r.enabled && r.outcome === 'category', createdBy: r.createdBy,
});

export async function readRules(env: Env): Promise<OpenRule[]> {
  const rows = (await env.DB.prepare('SELECT * FROM budget_rules ORDER BY sort, created_at, id').all<RuleRow>()).results;
  return Promise.all(rows.map((r) => openRule(env, r)));
}
export async function getRule(env: Env, id: string): Promise<OpenRule | null> {
  const row = await env.DB.prepare('SELECT * FROM budget_rules WHERE id = ?').bind(id).first<RuleRow>();
  return row ? openRule(env, row) : null;
}

/** Checks the outcome's category and account (400, or 404 for an account that isn't there). */
export async function checkRuleTargets(db: KinwallDb, outcome: RuleOutcome, categoryId: string | null, accountId: string | null): Promise<void> {
  if (outcome === 'category') {
    if (!categoryId) throw new BudgetInputError(stored('error', 'Pick a category for this rule.'));
    if (!(await categoryFacts(db)).active.has(categoryId)) throw new BudgetInputError(stored('error', "That category isn't there any more. Pick another one."));
  }
  if (accountId && !(await db.prepare('SELECT 1 AS x FROM budget_accounts WHERE id = ?').bind(accountId).first())) throw new BudgetInputError(stored('error', 'Not found'), 404);
}

/** The statement that adds a rule at the end of the order. `guard` (SQL and values) makes it run only
 * when another statement in the batch went through. */
export async function insertRuleStatement(env: Env, r: { id: string; field: RuleField; match: RuleMatch; pattern: string; outcome: RuleOutcome; categoryId: string | null; accountId: string | null }, by: string | null, guard?: { sql: string; values: unknown[] }): Promise<KinwallStatement> {
  const pattern = await sealText(env, r.pattern, budgetAad('budget_rules', r.id, 'pattern'));
  const now = new Date().toISOString();
  return env.DB.prepare(`INSERT INTO budget_rules (id, field, match, pattern, outcome, category_id, account_id, sort, created_by, created_at, updated_at, updated_by)
    SELECT ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort), -1) + 1 FROM budget_rules), ?, ?, ?, ? ${guard ? `WHERE ${guard.sql}` : ''}`)
    .bind(r.id, r.field, r.match, pattern, r.outcome, r.categoryId, r.accountId, by, now, now, by, ...(guard?.values ?? []));
}

/** What "Always put X in Y" does: an existing rule with the same text is pointed at the new outcome
 * (a second one would never fire, the first match wins); otherwise a new rule goes last. Returns the
 * statement, built under the same guard as the sort it came from. */
export async function ruleFromSort(env: Env, draft: RuleDraft, by: string | null, guard: { sql: string; values: unknown[] }): Promise<KinwallStatement> {
  const same = (await readRules(env)).find((r) => r.field === draft.field && r.match === 'is' && !r.accountId && normalizeText(r.pattern) === normalizeText(draft.pattern));
  if (!same) return insertRuleStatement(env, { id: crypto.randomUUID(), field: draft.field, match: 'is', pattern: draft.pattern, outcome: draft.outcome, categoryId: draft.categoryId, accountId: null }, by, guard);
  return env.DB.prepare(`UPDATE budget_rules SET outcome = ?, category_id = ?, enabled = 1, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND ${guard.sql}`)
    .bind(draft.outcome, draft.categoryId, new Date().toISOString(), by, same.id, ...guard.values);
}

// --- Apply -------------------------------------------------------------------------------------------

/** The rows this rule would sort now, and how. A candidate is a row nobody chose (still Uncategorized)
 * or one this rule sorted before; it changes when this rule is the first one in order to match it
 * (R11.2) and it isn't already where the rule puts it. Never a row a person, a transfer match or a
 * pending choice sorted (R11.3). A turned-off rule changes nothing. */
export async function rulesToApply(env: Env, rule: OpenRule): Promise<{ ids: string[]; state: 'categorized' | 'excluded'; categoryId: string | null }> {
  const outcome = { ids: [] as string[], state: rule.outcome === 'excluded' ? ('excluded' as const) : ('categorized' as const), categoryId: rule.categoryId };
  if (!rule.enabled) return outcome;
  const db = env.DB;
  const [all, facts, rows] = await Promise.all([
    readRules(env),
    categoryFacts(db),
    db.prepare("SELECT * FROM budget_transactions WHERE removed_at IS NULL AND (state = 'uncategorized' OR (rule_id = ? AND sorted_by = 'rule'))").bind(rule.id).all<TransactionRow>(),
  ]);
  const archived = new Set<string>();
  for (const r of all) if (r.categoryId && !facts.active.has(r.categoryId)) archived.add(r.categoryId);
  const rules = activeRules(all, archived);
  const sorted = rows.results.filter((r) => r.state !== 'uncategorized');
  const splits = await splitsFor(db, sorted.map((r) => r.id));
  for (const row of rows.results) {
    const words = await openWords(env, row);
    const win = classifyByRules(rules, { accountId: row.account_id, name: words.name, merchant: words.merchant, amountCents: row.amount_cents, state: row.state, sortedBy: row.sorted_by }, { incomeCategoryIds: facts.income });
    if (win?.ruleId !== rule.id) continue;
    if (row.state !== 'uncategorized') {
      const parts = splits.get(row.id) ?? [];
      const already = win.state === 'excluded' ? row.state === 'excluded' : row.state === 'categorized' && parts.length === 1 && parts[0].category_id === win.categoryId && parts[0].amount_cents === row.amount_cents;
      if (already) continue;
    }
    outcome.ids.push(row.id);
  }
  return outcome;
}

/** The writes that sort `ids` as this rule says (a few statements per 50 rows, set-based so the cost
 * doesn't grow with the parts), and the rule's hit count. Each row guards itself, so a row someone sorted
 * in the meantime is left alone. */
export function applyStatements(db: KinwallDb, ruleId: string, plan: { ids: string[]; state: 'categorized' | 'excluded'; categoryId: string | null }, now = new Date().toISOString()): KinwallStatement[] {
  const out: KinwallStatement[] = [];
  for (let i = 0; i < plan.ids.length; i += CHUNK) {
    const ids = plan.ids.slice(i, i + CHUNK);
    const inIds = new Array(ids.length).fill('?').join(', ');
    out.push(db.prepare(`UPDATE budget_transactions SET state = ?, sorted_by = 'rule', rule_id = ?, needs_review = 0, version = version + 1, updated_at = ?, updated_by = NULL
      WHERE id IN (${inIds}) AND removed_at IS NULL AND (state = 'uncategorized' OR (rule_id = ? AND sorted_by = 'rule'))`).bind(plan.state, ruleId, now, ...ids, ruleId));
    // Only the rows the UPDATE just changed carry this rule and this exact time.
    const mine = `SELECT id FROM budget_transactions WHERE id IN (${inIds}) AND rule_id = ? AND sorted_by = 'rule' AND updated_at = ?`;
    out.push(db.prepare(`DELETE FROM budget_splits WHERE transaction_id IN (${mine})`).bind(...ids, ruleId, now));
    if (plan.state === 'categorized') {
      out.push(db.prepare(`INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) SELECT lower(hex(randomblob(16))), id, ?, amount_cents FROM budget_transactions WHERE id IN (${inIds}) AND rule_id = ? AND sorted_by = 'rule' AND updated_at = ?`)
        .bind(plan.categoryId, ...ids, ruleId, now));
    }
  }
  out.push(db.prepare('UPDATE budget_rules SET hits = hits + ?, last_hit_at = ? WHERE id = ?').bind(plan.ids.length, now, ruleId));
  return out;
}
