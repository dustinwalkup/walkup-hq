// The database side of the budget plan (tasks 4.1 to 4.4): the start month, the starter list, and the
// month view's reads. Routes in routes/budget-plan.ts stay thin and call these. Every write is one
// budgetBatch (so the change counter moves once) and nothing here emits an event or logs a body.
import type { KinwallDb } from '../db.ts';
import type { Env } from '../env.ts';
import { todayInTz } from '../routes/members.ts';
import { hostTimezone } from '../env.ts';
import { tm, type Lang } from '../i18n.ts';
import { budgetBatch } from './db.ts';
import { addMonths, compareMonths, monthView, type MonthViewResult } from './math.ts';
import { EMPTY_START, STARTER } from './starter.ts';
import type { CategoryRow, GroupRow } from './types.ts';

const KEY_START = 'budgetStartMonth';
const KEY_FIRST = 'budgetTurnedOnMonth';

/** The family's current month (YYYY-MM) in its timezone. */
export async function currentMonth(db: KinwallDb, at = new Date()): Promise<string> {
  const tz = (await db.prepare("SELECT value FROM settings WHERE key = 'timezone'").first<{ value: string }>())?.value ?? hostTimezone();
  return todayInTz(tz, at).slice(0, 7);
}

/** The start month, set the first time Budget is used to the month it was turned on (R7.7). Returns it
 * with the month it was turned on (the earliest it may be moved to is one month before that). */
export async function ensureStartMonth(db: KinwallDb, now = new Date()): Promise<{ startMonth: string; turnedOnMonth: string }> {
  const read = async () => {
    const rows = (await db.prepare(`SELECT key, value FROM settings WHERE key IN ('${KEY_START}', '${KEY_FIRST}')`).all<{ key: string; value: string }>()).results;
    return { start: rows.find((r) => r.key === KEY_START)?.value, first: rows.find((r) => r.key === KEY_FIRST)?.value };
  };
  let { start, first } = await read();
  if (!start) {
    const month = first ?? (await currentMonth(db, now));
    // Not budgetBatch: filling in a default is not a change other screens need to reload for.
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('${KEY_START}', ?)`).bind(month),
      db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('${KEY_FIRST}', ?)`).bind(month),
    ]);
    ({ start, first } = await read());
  } else if (!first) {
    await db.prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('${KEY_FIRST}', ?)`).bind(start).run();
    first = start;
  }
  return { startMonth: start!, turnedOnMonth: first! };
}

/** GET /settings: start month, connection slots, and whether Plaid has credentials. */
export async function readBudgetSettings(env: Env) {
  const { startMonth } = await ensureStartMonth(env.DB);
  const used = await env.DB.prepare("SELECT value FROM settings WHERE key = 'budgetConnectionsCreated'").first<{ value: string }>();
  // PLAID_* and BUDGET_CONNECTION_LIMIT join env.ts in the Plaid task; read here without touching that shared file.
  const e = env as unknown as Record<string, unknown>;
  const limit = Number(e.BUDGET_CONNECTION_LIMIT);
  return {
    startMonth,
    connectionsUsed: Number(used?.value) || 0,
    connectionLimit: Number.isInteger(limit) && limit > 0 ? limit : 10,
    plaidConfigured: !!(e.PLAID_CLIENT_ID && e.PLAID_SECRET),
  };
}

/** The start month may be at most one month before the month Budget was turned on, and not in the future. */
export async function setStartMonth(db: KinwallDb, month: string, now = new Date()): Promise<'ok' | 'too-early' | 'future'> {
  const { turnedOnMonth } = await ensureStartMonth(db, now);
  if (compareMonths(month, addMonths(turnedOnMonth, -1)) < 0) return 'too-early';
  if (compareMonths(month, await currentMonth(db, now)) > 0) return 'future';
  await budgetBatch(db, [db.prepare(`INSERT INTO settings (key, value) VALUES ('${KEY_START}', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(month)]);
  return 'ok';
}

// --- Groups and categories -----------------------------------------------------------------------

export async function readGroups(db: KinwallDb): Promise<{ groups: GroupRow[]; categories: CategoryRow[] }> {
  const [g, c] = await db.batch<GroupRow & CategoryRow>([
    db.prepare('SELECT * FROM budget_groups ORDER BY sort, created_at, id'),
    db.prepare('SELECT * FROM budget_categories ORDER BY sort, created_at, id'),
  ]);
  return { groups: g.results as unknown as GroupRow[], categories: c.results as unknown as CategoryRow[] };
}

/** First-run setup (R7.1): the starter list, or one income group. Does nothing once any group exists.
 * Two grown-ups tapping at once can't double it: every row after the first only goes in if the first
 * group went in. Returns whether this call created it. */
export async function runSetup(db: KinwallDb, lang: Lang, starter: boolean, by: string | null): Promise<boolean> {
  if (await db.prepare('SELECT 1 AS x FROM budget_groups LIMIT 1').first()) return false; // already set up: write nothing
  const list = starter ? STARTER : EMPTY_START;
  const now = new Date().toISOString();
  const first = crypto.randomUUID();
  const statements = [];
  let sort = 0;
  for (const [i, g] of list.entries()) {
    const id = i === 0 ? first : crypto.randomUUID();
    statements.push(
      i === 0
        ? db.prepare('INSERT INTO budget_groups (id, name, kind, sort, created_at, updated_at, updated_by) SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM budget_groups)').bind(id, tm(lang, g.name), g.kind, sort++, now, now, by)
        : db.prepare('INSERT INTO budget_groups (id, name, kind, sort, created_at, updated_at, updated_by) SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM budget_groups WHERE id = ?)').bind(id, tm(lang, g.name), g.kind, sort++, now, now, by, first),
    );
    for (const [j, name] of g.categories.entries()) {
      statements.push(db.prepare('INSERT INTO budget_categories (id, group_id, name, sort, created_at, updated_at, updated_by) SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM budget_groups WHERE id = ?)').bind(crypto.randomUUID(), id, tm(lang, name), j, now, now, by, first));
    }
  }
  await ensureStartMonth(db);
  await budgetBatch(db, statements);
  return !!(await db.prepare('SELECT 1 AS x FROM budget_groups WHERE id = ?').bind(first).first());
}

// --- The month view ------------------------------------------------------------------------------

/** The month view's reads (design, "Queries that must stay cheap"): all in ONE batch, no decryption.
 * Exported so the query-plan test reads the same text. */
export const MONTH_READS = {
  groups: 'SELECT id, kind, sort, archived FROM budget_groups',
  categories: 'SELECT id, group_id AS groupId, sort, archived FROM budget_categories',
  plans: 'SELECT category_id AS categoryId, planned_cents AS plannedCents, version FROM budget_plans WHERE month = ?',
  started: 'SELECT 1 AS x FROM budget_months WHERE month = ?',
  parts: `SELECT s.category_id AS categoryId, t.pending AS pending, SUM(s.amount_cents) AS cents
    FROM budget_splits s JOIN budget_transactions t ON t.id = s.transaction_id
    WHERE t.budget_month = ? AND t.removed_at IS NULL AND t.state = 'categorized' GROUP BY 1, 2`,
  open: `SELECT t.pending AS pending, t.state AS state, t.needs_review AS needsReview, COUNT(*) AS count, SUM(t.amount_cents) AS cents,
      SUM(t.amount_cents - (SELECT COALESCE(SUM(amount_cents), 0) FROM budget_splits WHERE transaction_id = t.id)) AS diffCents
    FROM budget_transactions t WHERE t.budget_month = ? AND t.removed_at IS NULL AND t.state != 'excluded' GROUP BY 1, 2, 3`,
} as const;

export async function loadMonthView(db: KinwallDb, month: string): Promise<MonthViewResult> {
  const r = await db.batch<any>([
    db.prepare(MONTH_READS.groups),
    db.prepare(MONTH_READS.categories),
    db.prepare(MONTH_READS.plans).bind(month),
    db.prepare(MONTH_READS.started).bind(month),
    db.prepare(MONTH_READS.parts).bind(month),
    db.prepare(MONTH_READS.open).bind(month),
  ]);
  return monthView({ month, hasPlan: r[3].results.length > 0, groups: r[0].results, categories: r[1].results, plans: r[2].results, parts: r[4].results, open: r[5].results });
}
