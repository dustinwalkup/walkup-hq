// Budget transactions and merchant rules (tasks 5.1 to 5.4). The guard (routes/budget.ts) runs before
// every handler here; none of them checks access itself. Every write is one budgetBatch or
// updateVersioned (the change counter moves once), none emits an event, and none logs a body. Words a
// person typed (description, merchant, note, rule text) are sealed before anything is stored.
import { createRoute, z } from '@hono/zod-openapi';
import { createRouter } from '../router.ts';
import { ErrorSchema } from '../schemas.ts';
import { stored } from '../i18n.ts';
import { budgetActor } from '../budget/actor.ts';
import { budgetBatch, conflictBody, updateVersioned } from '../budget/db.ts';
import { ensureStartMonth } from '../budget/plan.ts';
import { budgetAad, sealText } from '../budget/seal.ts';
import { applyStatements, checkRuleTargets, getRule, insertRuleStatement, readRules, ruleDto, ruleFromSort, rulesToApply } from '../budget/rules.ts';
import {
  BudgetInputError, dtoFor, getTransaction, listTransactions, planCreate, planPatch, splitsFor, validCursor,
} from '../budget/transactions.ts';
import {
  BudgetConflictSchema, BudgetLockedSchema, RuleApplyResultSchema, RuleInputSchema, RuleOrderInputSchema, RulePatchSchema, RulePreviewSchema, RuleSchema, RulesResponseSchema,
  TransactionInputSchema, TransactionListQuerySchema, TransactionListSchema, TransactionPatchSchema, TransactionRowSchema,
} from '../budget/types.ts';

export const budgetTransactionsRoutes = createRouter();

/** The answers the guard can give, repeated here so routes/budget.ts and this file don't import each other. */
const guarded = {
  401: { description: 'A Budget session is needed on this device (`locked: true`)', content: { 'application/json': { schema: BudgetLockedSchema } } },
  403: { description: "Budget isn't open to this device", content: { 'application/json': { schema: ErrorSchema } } },
  404: { description: 'Budget is turned off in Settings, or the item does not exist', content: { 'application/json': { schema: ErrorSchema } } },
};
const bad = { description: 'The request is not valid (the message says why)', content: { 'application/json': { schema: ErrorSchema } } };
const conflict = { description: 'Someone saved first: the current row and who changed it', content: { 'application/json': { schema: BudgetConflictSchema } } };
const json = <T extends z.ZodType>(schema: T, description = 'ok') => ({ description, content: { 'application/json': { schema } } });
const noContent = { description: 'Done' };
const security = [{ Bearer: [] }];
const IdParam = z.object({ id: z.string().min(1) });
const notFound = { error: 'Not found' };

/** Runs `fn`; a refused input becomes its 400, 403 or 404 with a plain message. Anything else is a real error. */
async function refusing<T>(fn: () => Promise<T>): Promise<T | { refused: { error: string; status: 400 | 403 | 404 } }> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof BudgetInputError) return { refused: { error: e.message, status: e.status } };
    throw e;
  }
}
const isRefused = <T>(r: T | { refused: { error: string; status: 400 | 403 | 404 } }): r is { refused: { error: string; status: 400 | 403 | 404 } } => typeof r === 'object' && r !== null && 'refused' in r;

// --- Transactions --------------------------------------------------------------------------------

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'get', path: '/api/budget/transactions', tags: ['Budget'], security,
    summary: 'List and search transactions, newest first',
    description: 'A page is 50 transactions; `cursor` (from the last answer) gets the next page. `filter`: `to-sort` (Uncategorized, posted), `needs-review`, `pending`, `not-in-budget`. `q` searches the description, merchant and note, ignoring case: the server opens the sealed text for this request only and keeps no copy. A search over a very long history may answer with a short page and a cursor to go on.',
    request: { query: TransactionListQuerySchema },
    responses: { 200: json(TransactionListSchema), 400: bad, ...guarded },
  }),
  async (c) => {
    const q = c.req.valid('query');
    if (q.cursor !== undefined && !validCursor(q.cursor)) return c.json({ error: stored('error', 'That page is not valid. Start again from the top.') }, 400);
    return c.json(await listTransactions(c.env, q), 200);
  },
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/transactions', tags: ['Budget'], security,
    summary: 'Add a transaction by hand',
    description: 'Amounts are cents in the bank\'s sign: positive is money out, negative is money in. With `splits` the transaction is sorted by a person and must add up exactly; without, it starts Uncategorized. Shown as "Added by hand", with who added it. The description, merchant and note are sealed in the database.',
    request: { body: { content: { 'application/json': { schema: TransactionInputSchema } }, required: true } },
    responses: { 201: json(TransactionRowSchema, 'created'), 400: bad, ...guarded },
  }),
  async (c) => {
    const input = c.req.valid('json');
    const by = await budgetActor(c);
    const { startMonth } = await ensureStartMonth(c.env.DB);
    const made = await refusing(() => planCreate(c.env, input, by, startMonth));
    if (isRefused(made)) return c.json({ error: made.refused.error }, made.refused.status === 400 ? 400 : 404);
    await budgetBatch(c.env.DB, made.statements);
    return c.json((await dtoFor(c.env, made.id))!, 201);
  },
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'patch', path: '/api/budget/transactions/{id}', tags: ['Budget'], security,
    summary: 'Sort, split, mark Not in budget, add a note, move the month or edit a row added by hand',
    description: 'Checked against `version`: a stale one answers 409 with the current row and who changed it. `splits` sorts it by a person; the parts must add up exactly to the amount (the 400 says the difference), which also clears "Needs review". `state: "excluded"` is Not in budget; `state: "uncategorized"` puts it back. `budgetMonth` may be the month before or after the date\'s own. `makeRule: true` also makes the rule "Always put [merchant] in [category]" (one category, or Not in budget). Pending rows can be sorted ahead of time and still count zero. `date`, `amountCents`, `name` and `merchant` are only for a row added by hand (a bank row answers 403).',
    request: { params: IdParam, body: { content: { 'application/json': { schema: TransactionPatchSchema } }, required: true } },
    responses: { 200: json(TransactionRowSchema), 400: bad, 409: conflict, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { id } = c.req.valid('param');
    const p = c.req.valid('json');
    const row = await getTransaction(db, id);
    if (!row) return c.json(notFound, 404);
    const existing = (await splitsFor(db, [id])).get(id) ?? [];
    const { startMonth } = await ensureStartMonth(db);
    const planned = await refusing(() => planPatch(c.env, row, existing, p, startMonth));
    if (isRefused(planned)) return c.json({ error: planned.refused.error }, planned.refused.status === 403 ? 403 : planned.refused.status === 404 ? 404 : 400);
    const by = await budgetActor(c);
    const now = new Date().toISOString();
    // The parts and the rule go in the same batch as the row, and only when the row's own update went through.
    const guard = { sql: 'EXISTS (SELECT 1 FROM budget_transactions WHERE id = ? AND version = ? AND updated_at = ?)', values: [id, p.version + 1, now] };
    const after = [];
    if (planned.splits) {
      after.push(db.prepare(`DELETE FROM budget_splits WHERE transaction_id = ? AND ${guard.sql}`).bind(id, ...guard.values));
      for (const s of planned.splits) {
        after.push(db.prepare(`INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) SELECT ?, ?, ?, ? WHERE ${guard.sql}`).bind(crypto.randomUUID(), id, s.categoryId, s.amountCents, ...guard.values));
      }
    }
    if (planned.rule) after.push(await ruleFromSort(c.env, planned.rule, by, guard));
    const set = Object.keys(planned.set).length ? planned.set : { needs_review: row.needs_review };
    // A version already stale goes through without the parts and the rule. The guard on them covers a save that lands in between.
    const r = await updateVersioned(db, { table: 'budget_transactions', where: { id }, version: p.version, set, updatedBy: by, now, after: row.version === p.version ? after : undefined });
    // The screen shows the row as it is now, so the conflict carries it the way the API shows rows.
    if (!r.ok) return r.missing ? c.json(notFound, 404) : c.json({ ...conflictBody(r), current: await dtoFor(c.env, id) }, 409);
    return c.json((await dtoFor(c.env, id))!, 200);
  },
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'delete', path: '/api/budget/transactions/{id}', tags: ['Budget'], security,
    summary: 'Delete a transaction added by hand',
    description: 'Only rows added by hand can be deleted. A transaction from the bank answers 403: mark it Not in budget instead.',
    request: { params: IdParam },
    responses: { 204: noContent, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { id } = c.req.valid('param');
    const row = await getTransaction(db, id);
    if (!row) return c.json(notFound, 404);
    if (row.source !== 'manual') return c.json({ error: stored('error', "A transaction from the bank can't be deleted. Mark it Not in budget instead.") }, 403);
    await budgetBatch(db, [
      db.prepare('DELETE FROM budget_splits WHERE transaction_id = ?').bind(id),
      db.prepare("DELETE FROM budget_transactions WHERE id = ? AND source = 'manual'").bind(id),
    ]);
    return c.body(null, 204);
  },
);

// --- Rules ---------------------------------------------------------------------------------------

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'get', path: '/api/budget/rules', tags: ['Budget'], security,
    summary: 'Merchant rules, in the order they are tried',
    description: 'A rule turned off because its category was removed has `enabled: false` and `needsCategory: true`.',
    responses: { 200: json(RulesResponseSchema), ...guarded },
  }),
  async (c) => c.json({ rules: (await readRules(c.env)).map(ruleDto) }, 200),
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/rules', tags: ['Budget'], security,
    summary: 'Add a merchant rule',
    description: 'The first rule that matches (merchant or description, "is" or "contains", ignoring case) sorts a new transaction, money in or out. The new rule goes last. The text is sealed in the database. Use the preview and apply routes to sort what is already there.',
    request: { body: { content: { 'application/json': { schema: RuleInputSchema } }, required: true } },
    responses: { 201: json(RuleSchema, 'created'), 400: bad, ...guarded },
  }),
  async (c) => {
    const r = c.req.valid('json');
    const categoryId = r.outcome === 'excluded' ? null : r.categoryId ?? null;
    const accountId = r.accountId ?? null;
    const checked = await refusing(() => checkRuleTargets(c.env.DB, r.outcome, categoryId, accountId));
    if (isRefused(checked)) return c.json({ error: checked.refused.error }, checked.refused.status === 404 ? 404 : 400);
    const id = crypto.randomUUID();
    await budgetBatch(c.env.DB, [await insertRuleStatement(c.env, { id, field: r.field, match: r.match, pattern: r.pattern, outcome: r.outcome, categoryId, accountId }, await budgetActor(c))]);
    return c.json(ruleDto((await getRule(c.env, id))!), 201);
  },
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'put', path: '/api/budget/rules/order', tags: ['Budget'], security,
    summary: 'Reorder the rules',
    description: '`ids` lists every rule, first to last. A list that is missing a rule or names one that is gone answers 400: reload and try again.',
    request: { body: { content: { 'application/json': { schema: RuleOrderInputSchema } }, required: true } },
    responses: { 200: json(RulesResponseSchema), 400: bad, ...guarded },
  }),
  async (c) => {
    const { ids } = c.req.valid('json');
    const have = (await readRules(c.env)).map((r) => r.id);
    if (ids.length !== have.length || new Set(ids).size !== ids.length || !ids.every((id) => have.includes(id))) {
      return c.json({ error: stored('error', 'The rules changed. Reload and try again.') }, 400);
    }
    const now = new Date().toISOString();
    const by = await budgetActor(c);
    await budgetBatch(c.env.DB, ids.map((id, i) => c.env.DB.prepare('UPDATE budget_rules SET sort = ?, updated_at = ?, updated_by = ? WHERE id = ? AND sort != ?').bind(i, now, by, id, i)));
    return c.json({ rules: (await readRules(c.env)).map(ruleDto) }, 200);
  },
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'patch', path: '/api/budget/rules/{id}', tags: ['Budget'], security,
    summary: 'Edit a rule, turn it on or off',
    description: 'Checked against `version` (409 when stale). Giving a turned-off rule a new category turns it back on. Sorting what is already there is a separate step (preview, then apply).',
    request: { params: IdParam, body: { content: { 'application/json': { schema: RulePatchSchema } }, required: true } },
    responses: { 200: json(RuleSchema), 400: bad, 409: conflict, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { id } = c.req.valid('param');
    const p = c.req.valid('json');
    const cur = await getRule(c.env, id);
    if (!cur) return c.json(notFound, 404);
    const outcome = p.outcome ?? cur.outcome;
    const categoryId = outcome === 'excluded' ? null : p.categoryId !== undefined ? p.categoryId : cur.categoryId;
    const accountId = p.accountId !== undefined ? p.accountId : cur.accountId;
    const retargeted = p.outcome !== undefined || p.categoryId !== undefined || p.accountId !== undefined || p.enabled === true;
    if (retargeted) {
      const checked = await refusing(() => checkRuleTargets(db, outcome, categoryId, accountId));
      if (isRefused(checked)) return c.json({ error: checked.refused.error }, checked.refused.status === 404 ? 404 : 400);
    }
    const set: Record<string, string | number | null> = {};
    if (p.field !== undefined) set.field = p.field;
    if (p.match !== undefined) set.match = p.match;
    if (p.pattern !== undefined) {
      set.pattern = await sealText(c.env, p.pattern, budgetAad('budget_rules', id, 'pattern'));
    }
    if (p.outcome !== undefined) set.outcome = outcome;
    if (p.outcome !== undefined || p.categoryId !== undefined) set.category_id = categoryId;
    if (p.accountId !== undefined) set.account_id = accountId;
    if (p.enabled !== undefined) set.enabled = p.enabled ? 1 : 0;
    else if (p.outcome !== undefined || p.categoryId !== undefined) set.enabled = 1;
    if (!Object.keys(set).length) set.enabled = cur.enabled ? 1 : 0;
    const r = await updateVersioned(db, { table: 'budget_rules', where: { id }, version: p.version, set, updatedBy: await budgetActor(c) });
    if (!r.ok) return r.missing ? c.json(notFound, 404) : c.json({ ...conflictBody(r), current: ruleDto((await getRule(c.env, id))!) }, 409);
    return c.json(ruleDto((await getRule(c.env, id))!), 200);
  },
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'delete', path: '/api/budget/rules/{id}', tags: ['Budget'], security,
    summary: 'Delete a rule',
    description: 'Transactions it already sorted stay where they are.',
    request: { params: IdParam },
    responses: { 204: noContent, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { id } = c.req.valid('param');
    if (!(await db.prepare('SELECT 1 AS x FROM budget_rules WHERE id = ?').bind(id).first())) return c.json(notFound, 404);
    await budgetBatch(db, [
      db.prepare('UPDATE budget_transactions SET rule_id = NULL WHERE rule_id = ?').bind(id),
      db.prepare('DELETE FROM budget_rules WHERE id = ?').bind(id),
    ]);
    return c.body(null, 204);
  },
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'get', path: '/api/budget/rules/{id}/preview', tags: ['Budget'], security,
    summary: 'How many transactions applying this rule would change',
    description: 'The transactions still Uncategorized that this rule is first to match, plus the ones this rule sorted before that it would now sort differently. Never a transaction a person sorted. Changes nothing and does not count as a hit.',
    request: { params: IdParam },
    responses: { 200: json(RulePreviewSchema), ...guarded },
  }),
  async (c) => {
    const rule = await getRule(c.env, c.req.valid('param').id);
    if (!rule) return c.json(notFound, 404);
    return c.json({ count: (await rulesToApply(c.env, rule)).ids.length }, 200);
  },
);

budgetTransactionsRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/rules/{id}/apply', tags: ['Budget'], security,
    summary: 'Sort the transactions the preview counted',
    description: 'Answers how many transactions changed. Applying twice changes nothing the second time. A rule that is turned off answers 400.',
    request: { params: IdParam },
    responses: { 200: json(RuleApplyResultSchema), 400: bad, ...guarded },
  }),
  async (c) => {
    const rule = await getRule(c.env, c.req.valid('param').id);
    if (!rule) return c.json(notFound, 404);
    if (!rule.enabled) return c.json({ error: stored('error', 'This rule is turned off. Turn it on, or pick a category for it, first.') }, 400);
    const plan = await rulesToApply(c.env, rule);
    if (!plan.ids.length) return c.json({ count: 0 }, 200);
    await budgetBatch(c.env.DB, applyStatements(c.env.DB, rule.id, plan));
    return c.json({ count: plan.ids.length }, 200);
  },
);
