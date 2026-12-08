// Budget in the family export and import (task 11.1, design D8 and "Export", R15). `exportBudget` builds the `budget`
// section of GET /api/export; `prepareBudgetImport` builds the statements POST /api/import adds to its one batch.
//
// What goes in: the groups, categories, month plans, rules, accounts (name, type, last 4 digits, in the budget or not),
// transactions with their parts and notes, and the start month. The words (descriptions, merchants, notes, rule
// patterns) are OPENED, like the other private data in the family's own backup; the file warns about it on the export
// screen. What never goes in: bank access tokens, Plaid ids of any kind (item, account, transaction), the connection
// rows and their cursors, the Plaid settings, the Budget PIN hash and the connection-slot counter. The ids that are
// left are Kinwall's own random ids, which tie a part to its category and a transaction to its account.
//
// On the way in everything is sealed again under this server's key, and each account lands on a placeholder
// "disconnected" connection (one per bank name), so the Budget screen lists it as disconnected and Reconnect can
// match it (R3.8a, R15.5). The rows keep no Plaid id, so a later import from the same bank adopts them by account,
// date, amount and description (sync.ts, R15.6). Nothing here emits an event or logs a body.
import type { Context } from 'hono';
import type { KinwallDb, KinwallStatement } from '../db.ts';
import type { Env } from '../env.ts';
import { z } from '@hono/zod-openapi';
import { stored } from '../i18n.ts';
import { accessFor, budgetSessionOk } from './guard.ts';
import { requestKey } from '../auth.ts';
import { bumpRev } from './db.ts';
import { budgetAad, openText, sealText } from './seal.ts';
import { openWords, sealDetails, sealNote } from './transactions.ts';
import { DaySchema, GROUP_KINDS, MonthSchema, RULE_FIELDS, RULE_MATCHES, RULE_OUTCOMES, SORTED_BY, TRANSACTION_SOURCES, TRANSACTION_STATES } from './types.ts';
import type { TransactionRow } from './types.ts';

const Id = z.string().min(1).max(100);
const Text = z.string().max(2000);
const Cents = z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000);

export const BudgetExportSchema = z.object({
  startMonth: MonthSchema.nullable(),
  groups: z.array(z.object({ id: Id, name: Text, kind: z.enum(GROUP_KINDS), sort: z.number().int(), archived: z.boolean() })),
  categories: z.array(z.object({ id: Id, groupId: Id, name: Text, emoji: Text.nullable(), sort: z.number().int(), archived: z.boolean() })),
  months: z.array(z.object({ month: MonthSchema, started: z.enum(['copied', 'zero']) })),
  plans: z.array(z.object({ month: MonthSchema, categoryId: Id, plannedCents: z.number().int().min(0).max(1_000_000_000) })),
  rules: z.array(z.object({
    id: Id, field: z.enum(RULE_FIELDS), match: z.enum(RULE_MATCHES), pattern: Text, outcome: z.enum(RULE_OUTCOMES), categoryId: Id.nullable(), accountId: Id.nullable(),
    sort: z.number().int(), enabled: z.boolean(),
  })),
  accounts: z.array(z.object({
    id: Id, institutionName: Text.nullable(), name: Text, mask: Text.nullable(), type: Text.nullable(), subtype: Text.nullable(), inBudget: z.boolean(), sort: z.number().int(),
  })),
  transactions: z.array(z.object({
    id: Id, accountId: Id.nullable(), source: z.enum(TRANSACTION_SOURCES), pending: z.boolean(), amountCents: Cents, date: DaySchema, authorizedDate: DaySchema.nullable(),
    budgetMonth: MonthSchema, monthMoved: z.boolean(), name: Text, merchant: Text.nullable(), note: Text.nullable(), pfcPrimary: Text.nullable(), pfcDetailed: Text.nullable(),
    state: z.enum(TRANSACTION_STATES), sortedBy: z.enum(SORTED_BY).nullable(), ruleId: Id.nullable(), linkId: Id.nullable(), linkKind: Text.nullable(), hint: Text.nullable(),
    needsReview: z.boolean(), createdAt: z.string(), updatedAt: z.string(),
    splits: z.array(z.object({ id: Id, categoryId: Id, amountCents: Cents.refine((n) => n !== 0) })),
  })),
}).openapi('BudgetExport');
export type BudgetExport = z.infer<typeof BudgetExportSchema>;

/** Whether this request may carry Budget in or out of an export: a grown-up's own device, or a shared screen with a live
 * Budget session. A connected app, a kid's tablet and a shared screen without a session never do (R15.3, R15.7). */
export async function budgetDataAllowed(c: Context<{ Bindings: Env }>): Promise<boolean> {
  const { access } = await accessFor(c);
  if (access === 'direct') return true;
  return access === 'session-required' && (await budgetSessionOk(c, (await requestKey(c))?.id));
}

const bool = (n: unknown) => n === 1;
type Raw = Record<string, unknown>;

/** The `budget` section, or null when Budget holds nothing yet (so the file says nothing about it). */
export async function exportBudget(env: Env): Promise<BudgetExport | null> {
  const db = env.DB;
  // Explicit columns, never SELECT *: a token or an id from Plaid can't come along by accident.
  const [start, groups, categories, months, plans, rules, accounts, txns, splits] = await db.batch<Raw>([
    db.prepare("SELECT value FROM settings WHERE key = 'budgetStartMonth'"),
    db.prepare('SELECT id, name, kind, sort, archived FROM budget_groups ORDER BY sort, created_at, id'),
    db.prepare('SELECT id, group_id, name, emoji, sort, archived FROM budget_categories ORDER BY group_id, sort, created_at, id'),
    db.prepare('SELECT month, started FROM budget_months ORDER BY month'),
    db.prepare('SELECT month, category_id, planned_cents FROM budget_plans ORDER BY month, category_id'),
    db.prepare('SELECT id, field, match, pattern, outcome, category_id, account_id, sort, enabled FROM budget_rules ORDER BY sort, created_at, id'),
    db.prepare('SELECT id, institution_name, name, mask, type, subtype, in_budget, sort FROM budget_accounts ORDER BY sort, created_at, id'),
    db.prepare(`SELECT id, account_id, source, pending, amount_cents, date, authorized_date, budget_month, month_moved, details, note, pfc_primary, pfc_detailed, state, sorted_by,
      rule_id, link_id, link_kind, hint, needs_review, created_at, updated_at FROM budget_transactions WHERE removed_at IS NULL ORDER BY date, created_at, id`),
    db.prepare('SELECT s.id, s.transaction_id, s.category_id, s.amount_cents FROM budget_splits s JOIN budget_transactions t ON t.id = s.transaction_id WHERE t.removed_at IS NULL ORDER BY s.rowid'),
  ]);
  const startMonth = (start.results[0]?.value as string | undefined) ?? null;
  if (!startMonth && ![groups, categories, months, plans, rules, accounts, txns].some((r) => r.results.length)) return null;

  const partsOf = new Map<string, BudgetExport['transactions'][number]['splits']>();
  for (const p of splits.results) {
    const list = partsOf.get(String(p.transaction_id)) ?? partsOf.set(String(p.transaction_id), []).get(String(p.transaction_id))!;
    list.push({ id: String(p.id), categoryId: String(p.category_id), amountCents: Number(p.amount_cents) });
  }
  const transactions = await Promise.all(txns.results.map(async (r) => {
    const w = await openWords(env, r as unknown as Pick<TransactionRow, 'id' | 'details' | 'note'>);
    return {
      id: String(r.id), accountId: (r.account_id as string | null) ?? null, source: r.source as 'plaid' | 'manual', pending: bool(r.pending), amountCents: Number(r.amount_cents), date: String(r.date),
      authorizedDate: (r.authorized_date as string | null) ?? null, budgetMonth: String(r.budget_month), monthMoved: bool(r.month_moved), name: w.name, merchant: w.merchant, note: w.note,
      pfcPrimary: (r.pfc_primary as string | null) ?? null, pfcDetailed: (r.pfc_detailed as string | null) ?? null, state: r.state as 'uncategorized' | 'categorized' | 'excluded',
      sortedBy: (r.sorted_by as 'person' | 'rule' | 'transfer' | 'carried' | null) ?? null, ruleId: (r.rule_id as string | null) ?? null, linkId: (r.link_id as string | null) ?? null,
      linkKind: (r.link_kind as string | null) ?? null, hint: (r.hint as string | null) ?? null, needsReview: bool(r.needs_review), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
      splits: partsOf.get(String(r.id)) ?? [],
    };
  }));
  const patterns = await Promise.all(rules.results.map((r) => openPattern(env, String(r.id), String(r.pattern))));
  return {
    startMonth,
    groups: groups.results.map((r) => ({ id: String(r.id), name: String(r.name), kind: r.kind as 'income' | 'spending', sort: Number(r.sort), archived: bool(r.archived) })),
    categories: categories.results.map((r) => ({ id: String(r.id), groupId: String(r.group_id), name: String(r.name), emoji: (r.emoji as string | null) ?? null, sort: Number(r.sort), archived: bool(r.archived) })),
    months: months.results.map((r) => ({ month: String(r.month), started: r.started as 'copied' | 'zero' })),
    plans: plans.results.map((r) => ({ month: String(r.month), categoryId: String(r.category_id), plannedCents: Number(r.planned_cents) })),
    rules: rules.results.map((r, i) => ({
      id: String(r.id), field: r.field as 'merchant' | 'description', match: r.match as 'is' | 'contains', pattern: patterns[i], outcome: r.outcome as 'category' | 'excluded',
      categoryId: (r.category_id as string | null) ?? null, accountId: (r.account_id as string | null) ?? null, sort: Number(r.sort), enabled: bool(r.enabled),
    })),
    accounts: accounts.results.map((r) => ({
      id: String(r.id), institutionName: (r.institution_name as string | null) ?? null, name: String(r.name), mask: (r.mask as string | null) ?? null, type: (r.type as string | null) ?? null,
      subtype: (r.subtype as string | null) ?? null, inBudget: bool(r.in_budget), sort: Number(r.sort),
    })),
    transactions,
  };
}

async function openPattern(env: Env, id: string, sealed: string): Promise<string> {
  return openText(env, sealed, budgetAad('budget_rules', id, 'pattern'));
}

// --- Import ----------------------------------------------------------------------------------------------------

// Rows are bound as one JSON param per chunk and unpacked with json_each (the same trick as routes/data.ts), so a
// big file is a few statements, all in the import's one all-or-nothing batch.
const CHUNK_BYTES = 512 * 1024;

function chunked(rows: unknown[]): string[] {
  const out: string[] = [];
  let chunk: string[] = [];
  let size = 0;
  for (const row of rows) {
    const json = JSON.stringify(row);
    if (size + json.length > CHUNK_BYTES && chunk.length) { out.push(`[${chunk.join(',')}]`); chunk = []; size = 0; }
    chunk.push(json);
    size += json.length + 1;
  }
  if (chunk.length) out.push(`[${chunk.join(',')}]`);
  return out;
}

type Upsert = { table: string; cols: string[]; conflict: string; rows: unknown[]; expr?: Record<string, string>; set?: string[]; where?: string };
/** INSERT ... SELECT ... FROM json_each(?) ON CONFLICT DO UPDATE. `set` lists the "col = expr" updates (default: every
 * column but the key); `where` filters the incoming rows (a parent that must exist). */
function upsert(db: KinwallDb, u: Upsert): KinwallStatement[] {
  if (!u.rows.length) return [];
  const keys = u.conflict.split(', ');
  const sets = u.set ?? u.cols.filter((c) => !keys.includes(c)).map((c) => `${c} = excluded.${c}`);
  const sql = `INSERT INTO ${u.table} (${u.cols.join(', ')}) SELECT ${u.cols.map((c) => u.expr?.[c] ?? `j.value->>'${c}'`).join(', ')} FROM json_each(?) j ${u.where ? `WHERE ${u.where}` : 'WHERE true'} ` +
    `ON CONFLICT(${u.conflict}) DO UPDATE SET ${sets.join(', ')}`;
  return chunked(u.rows).map((chunk) => db.prepare(sql).bind(chunk));
}

const flag = (b: boolean) => (b ? 1 : 0);
const exists = (table: string, col: string) => `EXISTS (SELECT 1 FROM ${table} WHERE id = j.value->>'${col}')`;
/** A value that must name a row that exists, else NULL (never a dangling reference). */
const refOrNull = (table: string, col: string) => `(SELECT id FROM ${table} WHERE id = j.value->>'${col}')`;

/** The restored bank's placeholder connection: no token, no Plaid id, status "disconnected", never synced. One per bank name. */
const RESTORED_PREFIX = 'restored:';
const placeholderId = (institution: string | null) => `${RESTORED_PREFIX}${(institution ?? '').trim().toLowerCase() || 'accounts'}`;
/** Whether a connection is a restored bank's placeholder (R15.5); the API says it as a plain `restored` flag. */
export const isRestoredConnection = (id: string): boolean => id.startsWith(RESTORED_PREFIX);

/**
 * The statements that bring `data` in (merge by id: importing the same file twice changes nothing more). Sealing happens
 * here, before anything is written, so a missing ENCRYPTION_KEY fails the whole import with nothing stored. Parts whose
 * category or transaction isn't in the file or here, and rows pointing at a missing parent, are dropped, never dangling.
 */
export async function prepareBudgetImport(env: Env, data: BudgetExport): Promise<KinwallStatement[]> {
  const db = env.DB;
  const at = new Date().toISOString();
  const known = new Set((await db.prepare('SELECT id FROM budget_accounts').all<{ id: string }>()).results.map((r) => r.id));
  const fresh = data.accounts.filter((a) => !known.has(a.id));
  const banks = [...new Map(fresh.map((a) => [placeholderId(a.institutionName), a.institutionName ?? stored('name', 'Restored accounts')])).entries()];
  const sealedRules = await Promise.all(data.rules.map(async (r) => ({ ...r, pattern: await sealText(env, r.pattern, budgetAad('budget_rules', r.id, 'pattern')) })));
  const sealedTxns = await Promise.all(data.transactions.map(async (t) => {
    const s = await sealDetails(env, t.id, t.name, t.merchant);
    return { ...t, details: s.details, detailsMac: s.detailsMac, note: await sealNote(env, t.id, t.note) };
  }));

  const st: KinwallStatement[] = [];
  if (data.startMonth) {
    st.push(db.prepare("INSERT INTO settings (key, value) VALUES ('budgetStartMonth', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(data.startMonth));
    st.push(db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('budgetTurnedOnMonth', ?)").bind(data.startMonth));
  }
  const env0 = env.PLAID_ENV === 'sandbox' ? 'sandbox' : 'production';
  st.push(...upsert(db, {
    table: 'budget_groups', cols: ['id', 'name', 'kind', 'sort', 'archived', 'created_at', 'updated_at'], conflict: 'id',
    rows: data.groups.map((g) => ({ ...g, archived: flag(g.archived), created_at: at, updated_at: at })),
    set: ['name = excluded.name', 'kind = excluded.kind', 'sort = excluded.sort', 'archived = excluded.archived', 'version = budget_groups.version + 1', 'updated_at = excluded.updated_at'],
  }));
  st.push(...upsert(db, {
    table: 'budget_categories', cols: ['id', 'group_id', 'name', 'emoji', 'sort', 'archived', 'created_at', 'updated_at'], conflict: 'id',
    rows: data.categories.map((c) => ({ id: c.id, group_id: c.groupId, name: c.name, emoji: c.emoji, sort: c.sort, archived: flag(c.archived), created_at: at, updated_at: at })),
    // Two active categories in a group can't share a name (R7.6): a clash with a different one here leaves that one out.
    where: `${exists('budget_groups', 'group_id')} AND (j.value->>'archived' = 1 OR NOT EXISTS (SELECT 1 FROM budget_categories x WHERE x.group_id = j.value->>'group_id'
      AND lower(x.name) = lower(j.value->>'name') AND x.archived = 0 AND x.id != j.value->>'id'))`,
    set: ['name = excluded.name', 'emoji = excluded.emoji', 'sort = excluded.sort', 'archived = excluded.archived', 'version = budget_categories.version + 1', 'updated_at = excluded.updated_at'],
  }));
  st.push(...upsert(db, { table: 'budget_months', cols: ['month', 'started', 'created_at'], conflict: 'month', rows: data.months.map((m) => ({ ...m, created_at: at })), set: ['started = excluded.started'] }));
  st.push(...upsert(db, {
    table: 'budget_plans', cols: ['month', 'category_id', 'planned_cents', 'updated_at'], conflict: 'month, category_id',
    rows: data.plans.map((p) => ({ month: p.month, category_id: p.categoryId, planned_cents: p.plannedCents, updated_at: at })), where: exists('budget_categories', 'category_id'),
    set: ['planned_cents = excluded.planned_cents', 'version = budget_plans.version + 1', 'updated_at = excluded.updated_at'],
  }));
  // One placeholder per bank that brings accounts that aren't here yet (INSERT OR IGNORE: a later import reuses it).
  for (const [id, name] of banks) {
    st.push(db.prepare(`INSERT OR IGNORE INTO budget_connections (id, env, plaid_item_id, institution_name, access_token, status, first_import_done, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, 'disconnected', 0, ?, ?)`).bind(id, env0, id, name, at, at));
  }
  st.push(...upsert(db, {
    table: 'budget_accounts', cols: ['id', 'connection_id', 'institution_name', 'name', 'mask', 'type', 'subtype', 'in_budget', 'sort', 'created_at', 'updated_at'], conflict: 'id',
    rows: data.accounts.map((a) => ({ id: a.id, connection_id: placeholderId(a.institutionName), institution_name: a.institutionName, name: a.name, mask: a.mask, type: a.type, subtype: a.subtype, in_budget: flag(a.inBudget), sort: a.sort, created_at: at, updated_at: at })),
    // An account already here keeps its bank connection and balances; only what people can edit comes from the file.
    set: ['name = excluded.name', 'in_budget = excluded.in_budget', 'sort = excluded.sort', 'version = budget_accounts.version + 1', 'updated_at = excluded.updated_at'],
    expr: { connection_id: "(SELECT id FROM budget_connections WHERE id = j.value->>'connection_id')" },
  }));
  st.push(...upsert(db, {
    table: 'budget_rules', cols: ['id', 'field', 'match', 'pattern', 'outcome', 'category_id', 'account_id', 'sort', 'enabled', 'created_at', 'updated_at'], conflict: 'id',
    rows: sealedRules.map((r) => ({ id: r.id, field: r.field, match: r.match, pattern: r.pattern, outcome: r.outcome, category_id: r.categoryId, account_id: r.accountId, sort: r.sort, enabled: flag(r.enabled), created_at: at, updated_at: at })),
    expr: { category_id: refOrNull('budget_categories', 'category_id'), account_id: refOrNull('budget_accounts', 'account_id') },
    set: ['field = excluded.field', 'match = excluded.match', 'pattern = excluded.pattern', 'outcome = excluded.outcome', 'category_id = excluded.category_id', 'account_id = excluded.account_id',
      'sort = excluded.sort', 'enabled = excluded.enabled', 'version = budget_rules.version + 1', 'updated_at = excluded.updated_at'],
  }));
  const tCols = ['id', 'account_id', 'source', 'pending', 'amount_cents', 'date', 'authorized_date', 'budget_month', 'month_moved', 'details', 'details_mac', 'note', 'pfc_primary', 'pfc_detailed',
    'state', 'sorted_by', 'rule_id', 'link_id', 'link_kind', 'hint', 'needs_review', 'created_at', 'updated_at'];
  st.push(...upsert(db, {
    table: 'budget_transactions', cols: tCols, conflict: 'id',
    rows: sealedTxns.map((t) => ({
      id: t.id, account_id: t.accountId, source: t.source, pending: flag(t.pending), amount_cents: t.amountCents, date: t.date, authorized_date: t.authorizedDate, budget_month: t.budgetMonth,
      month_moved: flag(t.monthMoved), details: t.details, details_mac: t.detailsMac, note: t.note, pfc_primary: t.pfcPrimary, pfc_detailed: t.pfcDetailed, state: t.state, sorted_by: t.sortedBy,
      rule_id: t.ruleId, link_id: t.linkId, link_kind: t.linkKind, hint: t.hint, needs_review: flag(t.needsReview), created_at: t.createdAt, updated_at: t.updatedAt,
    })),
    expr: { account_id: refOrNull('budget_accounts', 'account_id'), rule_id: refOrNull('budget_rules', 'rule_id') },
    // The Plaid ids a row already has here stay (they are not in the file); everything a person can change comes from the file.
    set: tCols.filter((c) => !['id', 'account_id', 'source', 'created_at'].includes(c)).map((c) => `${c} = excluded.${c}`).concat('version = budget_transactions.version + 1'),
  }));
  // A transaction's parts are replaced as a set: the ones here that the file doesn't have go.
  for (const ids of chunked(sealedTxns.map((t) => t.id))) {
    st.push(db.prepare('DELETE FROM budget_splits WHERE transaction_id IN (SELECT value FROM json_each(?))').bind(ids));
  }
  st.push(...upsert(db, {
    table: 'budget_splits', cols: ['id', 'transaction_id', 'category_id', 'amount_cents'], conflict: 'id',
    rows: data.transactions.flatMap((t) => t.splits.map((p) => ({ id: p.id, transaction_id: t.id, category_id: p.categoryId, amount_cents: p.amountCents }))),
    where: [exists('budget_transactions', 'transaction_id'), exists('budget_categories', 'category_id')].join(' AND '),
    set: ['transaction_id = excluded.transaction_id', 'category_id = excluded.category_id', 'amount_cents = excluded.amount_cents'],
  }));
  st.push(bumpRev(db));
  return st;
}
