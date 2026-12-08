// Budget plan: setup, groups, categories, the start month, months and plans (tasks 4.1 to 4.4). The
// guard (routes/budget.ts) runs before every handler here; none of them checks access itself. Every
// write is one budgetBatch (the change counter moves once), none emits an event, and none logs a body.
import { createRoute, z } from '@hono/zod-openapi';
import { createRouter } from '../router.ts';
import { actorOf } from '../auth.ts';
import { requestLang } from '../i18n.ts';
import { ErrorSchema } from '../schemas.ts';
import { budgetBatch, updateVersioned, conflictBody } from '../budget/db.ts';
import { compareMonths } from '../budget/math.ts';
import { ensureStartMonth, loadMonthView, readBudgetSettings, readGroups, runSetup, setStartMonth } from '../budget/plan.ts';
import {
  BudgetConflictSchema, BudgetLockedSchema, BudgetSettingsPatchSchema, BudgetSettingsSchema, CategoryInputSchema, CategoryPatchSchema, CategorySchema, DeleteResultSchema, GroupInputSchema,
  GroupPatchSchema, GroupSchema, GroupsResponseSchema, MonthSchema, MonthStartInputSchema, MonthViewSchema, PlanInputSchema, SetupInputSchema,
  type CategoryRow, type GroupRow,
} from '../budget/types.ts';
import type { KinwallDb } from '../db.ts';

export const budgetPlanRoutes = createRouter();

/** The answers the guard can give, repeated here so routes/budget.ts and this file don't import each other. */
const guarded = {
  401: { description: 'A Budget session is needed on this device (`locked: true`)', content: { 'application/json': { schema: BudgetLockedSchema } } },
  403: { description: "Budget isn't open to this device", content: { 'application/json': { schema: ErrorSchema } } },
  404: { description: 'Budget is turned off in Settings, or the item does not exist', content: { 'application/json': { schema: ErrorSchema } } },
};
const bad = { description: 'The request is not valid (the message says why)', content: { 'application/json': { schema: ErrorSchema } } };
const conflict = { description: 'Someone saved first: the current row and who changed it', content: { 'application/json': { schema: BudgetConflictSchema } } };
const json = <T extends z.ZodType>(schema: T, description = 'ok') => ({ description, content: { 'application/json': { schema } } });
const security = [{ Bearer: [] }];
const IdParam = z.object({ id: z.string().min(1) });

const groupDto = (g: GroupRow) => ({ id: g.id, name: g.name, kind: g.kind, sort: g.sort, archived: !!g.archived, version: g.version });
const categoryDto = (c: CategoryRow) => ({ id: c.id, groupId: c.group_id, name: c.name, emoji: c.emoji, sort: c.sort, archived: !!c.archived, version: c.version });
const listing = async (db: KinwallDb) => {
  const { groups, categories } = await readGroups(db);
  return { groups: groups.map(groupDto), categories: categories.map(categoryDto) };
};
const isUnique = (e: unknown) => /UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e));

async function group(db: KinwallDb, id: string) {
  return db.prepare('SELECT * FROM budget_groups WHERE id = ?').bind(id).first<GroupRow>();
}
async function category(db: KinwallDb, id: string) {
  return db.prepare('SELECT * FROM budget_categories WHERE id = ?').bind(id).first<CategoryRow>();
}
/** True when this group is the only active income group (R7.3). */
async function lastIncomeGroup(db: KinwallDb, g: GroupRow) {
  if (g.kind !== 'income' || g.archived) return false;
  return !(await db.prepare("SELECT 1 AS x FROM budget_groups WHERE kind = 'income' AND archived = 0 AND id != ?").bind(g.id).first());
}
async function nameTaken(db: KinwallDb, groupId: string, name: string, exceptId: string | null) {
  return !!(await db.prepare('SELECT 1 AS x FROM budget_categories WHERE group_id = ? AND archived = 0 AND lower(name) = lower(?) AND id != ?').bind(groupId, name, exceptId ?? '').first());
}

// --- Start month and setup -----------------------------------------------------------------------

budgetPlanRoutes.openapi(
  createRoute({
    method: 'patch', path: '/api/budget/settings', tags: ['Budget'], security,
    summary: 'Set the Budget start month',
    description: 'The first month Budget shows. It defaults to the month Budget was turned on and can be at most one month earlier than that, and not in the future. Months before it are not offered. Moving it earlier later on does not bring back transactions that were never imported.',
    request: { body: { content: { 'application/json': { schema: BudgetSettingsPatchSchema } }, required: true } },
    responses: { 200: json(BudgetSettingsSchema), 400: bad, ...guarded },
  }),
  async (c) => {
    const r = await setStartMonth(c.env.DB, c.req.valid('json').startMonth);
    if (r === 'too-early') return c.json({ error: 'Budget can start at most one month before you turned it on.' }, 400);
    if (r === 'future') return c.json({ error: "Budget can't start in a future month." }, 400);
    return c.json(await readBudgetSettings(c.env), 200);
  },
);

budgetPlanRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/setup', tags: ['Budget'], security,
    summary: 'First run: the starter list of groups and categories, or an empty start',
    description: '`starter: true` adds the starter list (Income, Giving, Saving, Housing, Food and more) in the language of the request. `starter: false` adds only one income group. Does nothing once any group exists, so a second tap is harmless (answers 200 instead of 201).',
    request: { body: { content: { 'application/json': { schema: SetupInputSchema } }, required: true } },
    responses: { 201: json(GroupsResponseSchema, 'created'), 200: json(GroupsResponseSchema, 'already set up: nothing changed'), ...guarded },
  }),
  async (c) => {
    const created = await runSetup(c.env.DB, await requestLang(c), c.req.valid('json').starter, (await actorOf(c)).memberId);
    return created ? c.json(await listing(c.env.DB), 201) : c.json(await listing(c.env.DB), 200);
  },
);

// --- Groups --------------------------------------------------------------------------------------

budgetPlanRoutes.openapi(
  createRoute({
    method: 'get', path: '/api/budget/groups', tags: ['Budget'], security,
    summary: 'Groups and categories, archived ones included',
    responses: { 200: json(GroupsResponseSchema), ...guarded },
  }),
  async (c) => {
    await ensureStartMonth(c.env.DB);
    return c.json(await listing(c.env.DB), 200);
  },
);

budgetPlanRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/groups', tags: ['Budget'], security,
    summary: 'Add a group',
    request: { body: { content: { 'application/json': { schema: GroupInputSchema } }, required: true } },
    responses: { 201: json(GroupSchema, 'created'), ...guarded },
  }),
  async (c) => {
    const { name, kind } = c.req.valid('json');
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const by = (await actorOf(c)).memberId;
    await budgetBatch(c.env.DB, [c.env.DB.prepare('INSERT INTO budget_groups (id, name, kind, sort, created_at, updated_at, updated_by) VALUES (?, ?, ?, (SELECT COALESCE(MAX(sort), -1) + 1 FROM budget_groups), ?, ?, ?)').bind(id, name, kind, now, now, by)]);
    return c.json(groupDto((await group(c.env.DB, id))!), 201);
  },
);

budgetPlanRoutes.openapi(
  createRoute({
    method: 'patch', path: '/api/budget/groups/{id}', tags: ['Budget'], security,
    summary: 'Rename, reorder or archive a group',
    description: 'Checked against `version`: a stale one answers 409 with the current group and who changed it. A group can be archived only when none of its categories is active, and the last income group cannot be.',
    request: { params: IdParam, body: { content: { 'application/json': { schema: GroupPatchSchema } }, required: true } },
    responses: { 200: json(GroupSchema), 400: bad, 409: conflict, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { id } = c.req.valid('param');
    const { version, name, sort, archived } = c.req.valid('json');
    const g = await group(db, id);
    if (!g) return c.json({ error: 'Not found' }, 404);
    if (archived === true && !g.archived) {
      if (await lastIncomeGroup(db, g)) return c.json({ error: 'Keep at least one income group.' }, 400);
      if (await db.prepare('SELECT 1 AS x FROM budget_categories WHERE group_id = ? AND archived = 0').bind(id).first()) return c.json({ error: 'Move or remove its categories first.' }, 400);
    }
    const set: Record<string, string | number | null> = {};
    if (name !== undefined) set.name = name;
    if (sort !== undefined) set.sort = sort;
    if (archived !== undefined) set.archived = archived ? 1 : 0;
    if (!Object.keys(set).length) return c.json({ error: 'Nothing to change.' }, 400);
    const r = await updateVersioned(db, { table: 'budget_groups', where: { id }, version, set, updatedBy: (await actorOf(c)).memberId });
    if (r.ok) return c.json(groupDto((await group(db, id))!), 200);
    return r.missing ? c.json({ error: 'Not found' }, 404) : c.json(conflictBody(r), 409);
  },
);

budgetPlanRoutes.openapi(
  createRoute({
    method: 'delete', path: '/api/budget/groups/{id}', tags: ['Budget'], security,
    summary: 'Remove a group',
    description: 'A group with no categories is deleted; one whose categories are all archived is archived instead. A group with active categories, and the last income group, are refused.',
    request: { params: IdParam },
    responses: { 200: json(DeleteResultSchema), 400: bad, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { id } = c.req.valid('param');
    const g = await group(db, id);
    if (!g) return c.json({ error: 'Not found' }, 404);
    if (await lastIncomeGroup(db, g)) return c.json({ error: 'Keep at least one income group.' }, 400);
    if (await db.prepare('SELECT 1 AS x FROM budget_categories WHERE group_id = ? AND archived = 0').bind(id).first()) return c.json({ error: 'Move or remove its categories first.' }, 400);
    const now = new Date().toISOString();
    const by = (await actorOf(c)).memberId;
    if (await db.prepare('SELECT 1 AS x FROM budget_categories WHERE group_id = ?').bind(id).first()) {
      await budgetBatch(db, [db.prepare('UPDATE budget_groups SET archived = 1, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?').bind(now, by, id)]);
      return c.json({ result: 'archived' as const }, 200);
    }
    await budgetBatch(db, [db.prepare('DELETE FROM budget_groups WHERE id = ?').bind(id)]);
    return c.json({ result: 'deleted' as const }, 200);
  },
);

// --- Categories ----------------------------------------------------------------------------------

budgetPlanRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/categories', tags: ['Budget'], security,
    summary: 'Add a category to a group',
    request: { body: { content: { 'application/json': { schema: CategoryInputSchema } }, required: true } },
    responses: { 201: json(CategorySchema, 'created'), 400: bad, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { groupId, name, emoji } = c.req.valid('json');
    const g = await group(db, groupId);
    if (!g || g.archived) return c.json({ error: 'Pick a group that is still in use.' }, 400);
    if (await nameTaken(db, groupId, name, null)) return c.json({ error: 'A category with that name is already in this group.' }, 400);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    try {
      await budgetBatch(db, [db.prepare('INSERT INTO budget_categories (id, group_id, name, emoji, sort, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(sort), -1) + 1 FROM budget_categories WHERE group_id = ?), ?, ?, ?)').bind(id, groupId, name, emoji ?? null, groupId, now, now, (await actorOf(c)).memberId)]);
    } catch (e) {
      if (isUnique(e)) return c.json({ error: 'A category with that name is already in this group.' }, 400);
      throw e;
    }
    return c.json(categoryDto((await category(db, id))!), 201);
  },
);

/** A rule whose category is archived or deleted is turned off (R11.6); it then shows as needing a new category. */
const switchOffRules = (db: KinwallDb, categoryId: string, now: string) =>
  db.prepare('UPDATE budget_rules SET enabled = 0, version = version + 1, updated_at = ? WHERE category_id = ? AND enabled = 1').bind(now, categoryId);

budgetPlanRoutes.openapi(
  createRoute({
    method: 'patch', path: '/api/budget/categories/{id}', tags: ['Budget'], security,
    summary: 'Rename, reorder, move, give an emoji to, or archive a category',
    description: 'Checked against `version` (409 when stale). Two active categories in one group cannot share a name, ignoring case. Archiving turns off the merchant rules that sort into it. A category with transactions cannot move between an income and a spending group.',
    request: { params: IdParam, body: { content: { 'application/json': { schema: CategoryPatchSchema } }, required: true } },
    responses: { 200: json(CategorySchema), 400: bad, 409: conflict, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { id } = c.req.valid('param');
    const p = c.req.valid('json');
    const cat = await category(db, id);
    if (!cat) return c.json({ error: 'Not found' }, 404);
    const targetId = p.groupId ?? cat.group_id;
    const target = await group(db, targetId);
    if (!target || (targetId !== cat.group_id && target.archived)) return c.json({ error: 'Pick a group that is still in use.' }, 400);
    const archived = p.archived ?? !!cat.archived;
    if (!archived && (await nameTaken(db, targetId, p.name ?? cat.name, id))) return c.json({ error: 'A category with that name is already in this group.' }, 400);
    if (targetId !== cat.group_id) {
      const from = await group(db, cat.group_id);
      if (from && from.kind !== target.kind && (await db.prepare('SELECT 1 AS x FROM budget_splits WHERE category_id = ? LIMIT 1').bind(id).first())) {
        return c.json({ error: "A category with transactions can't move between income and spending." }, 400);
      }
    }
    const set: Record<string, string | number | null> = {};
    if (p.name !== undefined) set.name = p.name;
    if (p.emoji !== undefined) set.emoji = p.emoji;
    if (p.groupId !== undefined) set.group_id = p.groupId;
    if (p.sort !== undefined) set.sort = p.sort;
    if (p.archived !== undefined) set.archived = p.archived ? 1 : 0;
    if (!Object.keys(set).length) return c.json({ error: 'Nothing to change.' }, 400);
    try {
      const r = await updateVersioned(db, { table: 'budget_categories', where: { id }, version: p.version, set, updatedBy: (await actorOf(c)).memberId });
      if (!r.ok) return r.missing ? c.json({ error: 'Not found' }, 404) : c.json(conflictBody(r), 409);
    } catch (e) {
      if (isUnique(e)) return c.json({ error: 'A category with that name is already in this group.' }, 400);
      throw e;
    }
    if (p.archived === true && !cat.archived) await budgetBatch(db, [switchOffRules(db, id, new Date().toISOString())]);
    return c.json(categoryDto((await category(db, id))!), 200);
  },
);

budgetPlanRoutes.openapi(
  createRoute({
    method: 'delete', path: '/api/budget/categories/{id}', tags: ['Budget'], security,
    summary: 'Remove a category: deleted when unused, archived when it has history',
    description: 'A category with no transactions and no plan in any month is deleted. Otherwise it is archived: it leaves new months and the pickers and stays visible in the months where it was used. Either way the rules that sort into it are turned off.',
    request: { params: IdParam },
    responses: { 200: json(DeleteResultSchema), ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { id } = c.req.valid('param');
    if (!(await category(db, id))) return c.json({ error: 'Not found' }, 404);
    const now = new Date().toISOString();
    await budgetBatch(db, [
      switchOffRules(db, id, now),
      db.prepare('DELETE FROM budget_categories WHERE id = ? AND NOT EXISTS (SELECT 1 FROM budget_splits WHERE category_id = ?) AND NOT EXISTS (SELECT 1 FROM budget_plans WHERE category_id = ?)').bind(id, id, id),
    ]);
    if (!(await category(db, id))) return c.json({ result: 'deleted' as const }, 200);
    await budgetBatch(db, [db.prepare('UPDATE budget_categories SET archived = 1, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND archived = 0').bind(now, (await actorOf(c)).memberId, id)]);
    return c.json({ result: 'archived' as const }, 200);
  },
);

// --- Months and plans ----------------------------------------------------------------------------

const MonthParam = z.object({ month: MonthSchema });
const PlanParams = z.object({ month: MonthSchema, categoryId: z.string().min(1) });

budgetPlanRoutes.openapi(
  createRoute({
    method: 'get', path: '/api/budget/months/{month}', tags: ['Budget'], security,
    summary: 'The month view: planned, spent, remaining and pending per category, income, Left to budget, and what is left to sort',
    description: 'Pending transactions count zero in every total and appear only in the pending amounts. A posted transaction counts once (a row in review counts its parts plus the difference as Needs review). Income categories report money received as `spentCents`. `hasPlan` is false until the month is started or a plan is set. Months before the start month answer 400. Computed from 6 indexed reads in one batch, without decrypting anything.',
    request: { params: MonthParam },
    responses: { 200: json(MonthViewSchema), 400: bad, ...guarded },
  }),
  async (c) => {
    const { month } = c.req.valid('param');
    if (compareMonths(month, (await ensureStartMonth(c.env.DB)).startMonth) < 0) return c.json({ error: 'That month is before your budget starts.' }, 400);
    return c.json(await loadMonthView(c.env.DB, month), 200);
  },
);

budgetPlanRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/months/{month}/start', tags: ['Budget'], security,
    summary: "Start a month: copy another month's plan, or start from zero",
    description: "Starting copies the active categories' plans from `copyFrom` (or none). A month that is already started is left as it is and its view is returned, so a second tap does nothing.",
    request: { params: MonthParam, body: { content: { 'application/json': { schema: MonthStartInputSchema } }, required: false } },
    responses: { 200: json(MonthViewSchema), 400: bad, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { month } = c.req.valid('param');
    const copyFrom = c.req.valid('json')?.copyFrom;
    if (compareMonths(month, (await ensureStartMonth(db)).startMonth) < 0) return c.json({ error: 'That month is before your budget starts.' }, 400);
    if (copyFrom === month) return c.json({ error: "Pick a different month to copy from." }, 400);
    const now = new Date().toISOString();
    const by = (await actorOf(c)).memberId;
    const statements = [db.prepare('INSERT OR IGNORE INTO budget_months (month, started, created_at) VALUES (?, ?, ?)').bind(month, copyFrom ? 'copied' : 'zero', now)];
    // changes() is 0 when the month was already started, so a second start copies nothing.
    if (copyFrom) statements.push(db.prepare('INSERT OR IGNORE INTO budget_plans (month, category_id, planned_cents, version, updated_at, updated_by) SELECT ?, p.category_id, p.planned_cents, 1, ?, ? FROM budget_plans p JOIN budget_categories k ON k.id = p.category_id WHERE p.month = ? AND k.archived = 0 AND changes() > 0').bind(month, now, by, copyFrom));
    await budgetBatch(db, statements);
    return c.json(await loadMonthView(db, month), 200);
  },
);

budgetPlanRoutes.openapi(
  createRoute({
    method: 'put', path: '/api/budget/months/{month}/plans/{categoryId}', tags: ['Budget'], security,
    summary: "Set a category's planned amount for a month",
    description: "Send the plan's `version` from the month view (`planVersion`); leave it out when the category has no plan yet. A stale or missing version answers 409 with the current row and who changed it. Past months can be changed. Setting a plan in a month that has none starts it from zero. Answers the month view.",
    request: { params: PlanParams, body: { content: { 'application/json': { schema: PlanInputSchema } }, required: true } },
    responses: { 200: json(MonthViewSchema), 400: bad, 409: conflict, ...guarded },
  }),
  async (c) => {
    const db = c.env.DB;
    const { month, categoryId } = c.req.valid('param');
    const { plannedCents, version } = c.req.valid('json');
    if (compareMonths(month, (await ensureStartMonth(db)).startMonth) < 0) return c.json({ error: 'That month is before your budget starts.' }, 400);
    const cat = await category(db, categoryId);
    if (!cat) return c.json({ error: 'Not found' }, 404);
    const by = (await actorOf(c)).memberId;
    const now = new Date().toISOString();
    const existing = await db.prepare('SELECT version FROM budget_plans WHERE month = ? AND category_id = ?').bind(month, categoryId).first<{ version: number }>();
    if (!existing) {
      if (cat.archived) return c.json({ error: 'That category is archived.' }, 400);
      if (version !== undefined) return c.json({ error: 'That plan changed. Reload the month.' }, 400);
      try {
        await budgetBatch(db, [
          db.prepare("INSERT OR IGNORE INTO budget_months (month, started, created_at) VALUES (?, 'zero', ?)").bind(month, now),
          db.prepare('INSERT INTO budget_plans (month, category_id, planned_cents, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)').bind(month, categoryId, plannedCents, now, by),
        ]);
      } catch (e) {
        if (!isUnique(e)) throw e;
        const row = await db.prepare('SELECT * FROM budget_plans WHERE month = ? AND category_id = ?').bind(month, categoryId).first<Record<string, unknown>>();
        return c.json({ error: 'Someone saved this plan first.', current: row, changedBy: (row?.updated_by as string | null) ?? null }, 409);
      }
    } else {
      if (version === undefined) {
        const row = await db.prepare('SELECT * FROM budget_plans WHERE month = ? AND category_id = ?').bind(month, categoryId).first<Record<string, unknown>>();
        const who = row?.updated_by ? (await db.prepare('SELECT name FROM members WHERE id = ?').bind(row.updated_by).first<{ name: string }>())?.name : null;
        return c.json({ error: `${who ?? 'Someone'} changed this since you opened it.`, current: row, changedBy: (row?.updated_by as string | null) ?? null }, 409);
      }
      const r = await updateVersioned(db, { table: 'budget_plans', where: { month, category_id: categoryId }, version, set: { planned_cents: plannedCents }, updatedBy: by, now });
      if (!r.ok) return r.missing ? c.json({ error: 'Not found' }, 404) : c.json(conflictBody(r), 409);
    }
    return c.json(await loadMonthView(db, month), 200);
  },
);

