// The database side of Budget transactions (tasks 5.1 to 5.3): sealing and opening a row's words, the
// transaction as the API shows it, the list and search, and working out a sort (a category, parts,
// Not in budget, a note, another month). Routes in routes/budget-transactions.ts stay thin and call
// these. Descriptions, merchants and notes are sealed at rest (seal.ts); a search opens them for that
// one request and keeps no copy. Nothing here emits an event or logs a body.
import type { EncryptionEnv } from '../crypto.ts';
import type { KinwallDb, KinwallStatement } from '../db.ts';
import { stored } from '../i18n.ts';
import { normalizeText, splitErrorText } from './classify.ts';
import { budgetMonthOf, checkSplits, compareMonths, monthsBetween, type SplitPart } from './math.ts';
import { budgetAad, openText, sealText, textMac } from './seal.ts';
import type { SplitRow, TransactionDto, TransactionInput, TransactionPatch, TransactionRow } from './types.ts';

export const PAGE_SIZE = 50;
/** How many rows one search request opens at most; a longer search answers with a cursor to go on. */
const SEARCH_SCAN_LIMIT = 1000;
const SCAN_CHUNK = 100;

export class BudgetInputError extends Error {
  readonly status: 400 | 403 | 404;
  constructor(message: string, status: 400 | 403 | 404 = 400) {
    super(message);
    this.name = 'BudgetInputError';
    this.status = status;
  }
}

// --- Sealed words ----------------------------------------------------------------------------------

export type Words = { name: string; merchant: string | null; note: string | null };

/** `details` is sealed JSON `{ name, merchant }`; `details_mac` is the HMAC of the name, for adopting a
 * row later (design D9). The import task seals its rows the same way. */
export async function sealDetails(env: EncryptionEnv, id: string, name: string, merchant: string | null) {
  return {
    details: await sealText(env, JSON.stringify({ name, merchant }), budgetAad('budget_transactions', id, 'details')),
    detailsMac: await textMac(env, name),
  };
}
export const sealNote = async (env: EncryptionEnv, id: string, note: string | null | undefined) =>
  note?.trim() ? sealText(env, note.trim(), budgetAad('budget_transactions', id, 'note')) : null;

export async function openWords(env: EncryptionEnv, row: Pick<TransactionRow, 'id' | 'details' | 'note'>): Promise<Words> {
  let name = '';
  let merchant: string | null = null;
  if (row.details) {
    const d = JSON.parse(await openText(env, row.details, budgetAad('budget_transactions', row.id, 'details'))) as { name?: string; merchant?: string | null };
    name = d.name ?? '';
    merchant = d.merchant ?? null;
  }
  const note = row.note ? await openText(env, row.note, budgetAad('budget_transactions', row.id, 'note')) : null;
  return { name, merchant, note };
}

// --- Reading ---------------------------------------------------------------------------------------

export const getTransaction = (db: KinwallDb, id: string) =>
  db.prepare('SELECT * FROM budget_transactions WHERE id = ? AND removed_at IS NULL').bind(id).first<TransactionRow>();

const placeholders = (n: number) => new Array(n).fill('?').join(', ');

export async function splitsFor(db: KinwallDb, ids: string[]): Promise<Map<string, SplitRow[]>> {
  const out = new Map<string, SplitRow[]>();
  if (!ids.length) return out;
  const rows = (await db.prepare(`SELECT * FROM budget_splits WHERE transaction_id IN (${placeholders(ids.length)}) ORDER BY rowid`).bind(...ids).all<SplitRow>()).results;
  for (const s of rows) out.set(s.transaction_id, [...(out.get(s.transaction_id) ?? []), s]);
  return out;
}

export function toDto(row: TransactionRow, words: Words, splits: SplitRow[]): TransactionDto {
  return {
    id: row.id, accountId: row.account_id, source: row.source, pending: !!row.pending, amountCents: row.amount_cents, date: row.date, budgetMonth: row.budget_month,
    name: words.name, merchant: words.merchant, note: words.note, state: row.state, sortedBy: row.sorted_by,
    splits: splits.map((s) => ({ id: s.id, categoryId: s.category_id, amountCents: s.amount_cents })),
    needsReview: !!row.needs_review, hint: row.hint, version: row.version, createdBy: row.created_by,
    linkKind: row.link_id && (row.link_kind === 'transfer' || row.link_kind === 'card_payment') ? row.link_kind : null,
  };
}

export async function dtoFor(env: { DB: KinwallDb } & EncryptionEnv, id: string): Promise<TransactionDto | null> {
  const row = await getTransaction(env.DB, id);
  if (!row) return null;
  return toDto(row, await openWords(env, row), (await splitsFor(env.DB, [id])).get(id) ?? []);
}

// --- The list and search (5.3) -----------------------------------------------------------------------

export type ListQuery = { month?: string; filter?: 'all' | 'to-sort' | 'needs-review' | 'pending' | 'not-in-budget'; accountId?: string; categoryId?: string; q?: string; cursor?: string };

const CURSOR = /^(\d{4}-\d{2}-\d{2})\|([\w-]{1,64})$/;
export const validCursor = (c: string) => CURSOR.test(c);

function where(q: ListQuery): { sql: string; params: unknown[] } {
  const parts = ['t.removed_at IS NULL'];
  const params: unknown[] = [];
  if (q.month) { parts.push('t.budget_month = ?'); params.push(q.month); }
  // Pending rows are never "to sort" or "needs review": they count zero until they post (R6.4).
  if (q.filter === 'to-sort') parts.push("t.state = 'uncategorized' AND t.pending = 0 AND t.removed_at IS NULL");
  else if (q.filter === 'needs-review') parts.push("t.state = 'categorized' AND t.needs_review = 1 AND t.pending = 0");
  else if (q.filter === 'pending') parts.push('t.pending = 1 AND t.removed_at IS NULL');
  else if (q.filter === 'not-in-budget') parts.push("t.state = 'excluded'");
  if (q.accountId) { parts.push('t.account_id = ?'); params.push(q.accountId); }
  if (q.categoryId) { parts.push('EXISTS (SELECT 1 FROM budget_splits s WHERE s.transaction_id = t.id AND s.category_id = ?)'); params.push(q.categoryId); }
  const m = q.cursor ? CURSOR.exec(q.cursor) : null;
  if (m) { parts.push('t.budget_month IS NOT NULL AND (t.date < ? OR (t.date = ? AND t.id < ?))'); params.push(m[1], m[1], m[2]); }
  return { sql: parts.join(' AND '), params };
}

/** Newest first, a page of 50. The text search (`q`) opens each candidate row's words for this request
 * only and compares in memory: no copy, no index (R10.1, R18.2). A search that has to open more than
 * 1000 rows answers with what it found so far and a cursor to go on. */
export async function listTransactions(env: { DB: KinwallDb } & EncryptionEnv, query: ListQuery): Promise<{ transactions: TransactionDto[]; cursor: string | null }> {
  const db = env.DB;
  const needle = query.q ? normalizeText(query.q) : '';
  const select = (cursor: string | undefined, limit: number) => {
    const w = where({ ...query, cursor });
    return db.prepare(`SELECT t.* FROM budget_transactions t WHERE ${w.sql} ORDER BY t.date DESC, t.id DESC LIMIT ?`).bind(...w.params, limit).all<TransactionRow>();
  };
  const keyOf = (r: TransactionRow) => `${r.date}|${r.id}`;
  let found: { row: TransactionRow; words: Words }[] = [];
  let next: string | null = null;

  if (!needle) {
    const rows = (await select(query.cursor, PAGE_SIZE + 1)).results;
    if (rows.length > PAGE_SIZE) { rows.length = PAGE_SIZE; next = keyOf(rows[PAGE_SIZE - 1]); }
    found = await Promise.all(rows.map(async (row) => ({ row, words: await openWords(env, row) })));
  } else {
    const matches: { row: TransactionRow; words: Words }[] = [];
    let cursor = query.cursor;
    let scanned = 0;
    let more = true;
    scan: while (more) {
      const rows = (await select(cursor, SCAN_CHUNK)).results;
      more = rows.length === SCAN_CHUNK;
      for (const row of rows) {
        scanned++;
        cursor = keyOf(row);
        const words = await openWords(env, row);
        if ([words.name, words.merchant, words.note].some((t) => t && normalizeText(t).includes(needle))) {
          matches.push({ row, words });
          if (matches.length > PAGE_SIZE) break scan;
        }
      }
      if (scanned >= SEARCH_SCAN_LIMIT) break;
    }
    if (matches.length > PAGE_SIZE) { found = matches.slice(0, PAGE_SIZE); next = keyOf(found[PAGE_SIZE - 1].row); }
    else { found = matches; next = more ? cursor ?? null : null; }
  }
  const splits = await splitsFor(db, found.map((f) => f.row.id));
  return { transactions: found.map((f) => toDto(f.row, f.words, splits.get(f.row.id) ?? [])), cursor: next };
}

// --- Categories the parts may use --------------------------------------------------------------------

type CategoryFacts = { active: ReadonlySet<string>; income: ReadonlySet<string> };
/** Which categories exist and are in use, and which are income (money in only, R13.5). */
export async function categoryFacts(db: KinwallDb): Promise<CategoryFacts> {
  const rows = (await db.prepare('SELECT c.id AS id, c.archived AS archived, g.kind AS kind FROM budget_categories c JOIN budget_groups g ON g.id = c.group_id').all<{ id: string; archived: number; kind: string }>()).results;
  return { active: new Set(rows.filter((r) => !r.archived).map((r) => r.id)), income: new Set(rows.filter((r) => r.kind === 'income').map((r) => r.id)) };
}

/** Checks the parts of a sort; throws the 400 the route sends. They must add up exactly (R10.3): a row in
 * review is fixed only when they do, so this never allows a difference (D19). */
export function checkParts(amountCents: number, splits: SplitPart[], facts: CategoryFacts, o: { skipActive?: boolean } = {}): void {
  if (!o.skipActive && splits.some((s) => !facts.active.has(s.categoryId))) throw new BudgetInputError(stored('error', "That category isn't there any more. Pick another one."));
  const check = checkSplits({ amountCents, splits, incomeCategoryIds: facts.income });
  if (!check.ok) throw new BudgetInputError(splitErrorText(check, amountCents));
}

// --- Start month and moving a row's month -----------------------------------------------------------

/** A row can count in a month before or after the one its date falls in, and no further (R9.7). */
export function checkMonthMove(natural: string, wanted: string): void {
  if (Math.abs(monthsBetween(natural, wanted)) > 1) throw new BudgetInputError(stored('error', 'A purchase can move to the month before or after its date, and no further.'));
}
export function checkAfterStart(month: string, startMonth: string): void {
  if (compareMonths(month, startMonth) < 0) throw new BudgetInputError(stored('error', "Budget doesn't show months before its start month."));
}

// --- Adding by hand (5.1) ----------------------------------------------------------------------------

export type NewTransaction = { id: string; statements: KinwallStatement[] };

export async function planCreate(env: { DB: KinwallDb } & EncryptionEnv, input: TransactionInput, by: string | null, startMonth: string): Promise<NewTransaction> {
  const db = env.DB;
  if (input.amountCents === 0) throw new BudgetInputError(stored('error', 'The amount can’t be 0.'));
  const budgetMonth = budgetMonthOf(null, input.date);
  checkAfterStart(budgetMonth, startMonth);
  if (input.accountId && !(await db.prepare('SELECT 1 AS x FROM budget_accounts WHERE id = ?').bind(input.accountId).first())) throw new BudgetInputError(stored('error', 'Not found'), 404);
  const splits = input.splits?.length ? input.splits : null;
  if (input.splits && !splits) throw new BudgetInputError(stored('error', 'Pick at least one category.'));
  if (splits) checkParts(input.amountCents, splits, await categoryFacts(db));
  // Seal first: with no ENCRYPTION_KEY this throws and nothing has been written (R18.3).
  const id = crypto.randomUUID();
  const { details, detailsMac } = await sealDetails(env, id, input.name.trim(), input.merchant?.trim() || null);
  const note = await sealNote(env, id, input.note);
  const now = new Date().toISOString();
  const statements: KinwallStatement[] = [
    db.prepare(`INSERT INTO budget_transactions (id, account_id, source, pending, amount_cents, date, budget_month, details, details_mac, note, state, sorted_by, version, created_by, created_at, updated_at, updated_by)
      VALUES (?, ?, 'manual', 0, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
      .bind(id, input.accountId ?? null, input.amountCents, input.date, budgetMonth, details, detailsMac, note, splits ? 'categorized' : 'uncategorized', splits ? 'person' : null, by, now, now, by),
    ...(splits ?? []).map((s) => insertSplit(db, id, s)),
  ];
  return { id, statements };
}

export const insertSplit = (db: KinwallDb, transactionId: string, s: SplitPart) =>
  db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (?, ?, ?, ?)').bind(crypto.randomUUID(), transactionId, s.categoryId, s.amountCents);

// --- Sorting and editing (5.2) -----------------------------------------------------------------------

export type RuleDraft = { field: 'merchant' | 'description'; pattern: string; outcome: 'category' | 'excluded'; categoryId: string | null };
export type PatchPlan = {
  /** Columns to change on the row (snake_case). */
  set: Record<string, string | number | null>;
  /** The new parts, or null to leave them as they are. An empty list removes them. */
  splits: SplitPart[] | null;
  rule: RuleDraft | null;
};

/** Works out what a PATCH changes, or throws the 400 or 403 the route sends. */
export async function planPatch(env: { DB: KinwallDb } & EncryptionEnv, row: TransactionRow, existing: SplitRow[], p: TransactionPatch, startMonth: string): Promise<PatchPlan> {
  const db = env.DB;
  const set: PatchPlan['set'] = {};
  const manualEdit = p.date !== undefined || p.amountCents !== undefined || p.name !== undefined || p.merchant !== undefined;
  if (manualEdit && row.source !== 'manual') throw new BudgetInputError(stored('error', "A transaction from the bank can't be edited. You can sort it, or mark it Not in budget."), 403);

  // Amount, date, words
  const amount = p.amountCents ?? row.amount_cents;
  if (amount === 0) throw new BudgetInputError(stored('error', 'The amount can’t be 0.'));
  const date = p.date ?? row.date;
  const natural = budgetMonthOf(row.authorized_date, date);
  if (p.amountCents !== undefined) set.amount_cents = amount;
  if (p.date !== undefined) set.date = date;
  if (p.budgetMonth !== undefined) {
    checkMonthMove(natural, p.budgetMonth);
    checkAfterStart(p.budgetMonth, startMonth);
    set.budget_month = p.budgetMonth;
    set.month_moved = p.budgetMonth === natural ? 0 : 1;
  } else if (p.date !== undefined && natural !== row.budget_month) {
    checkAfterStart(natural, startMonth);
    set.budget_month = natural; // a new date puts the row back in its own month
    set.month_moved = 0;
  }
  if (p.name !== undefined || p.merchant !== undefined) {
    const words = await openWords(env, row);
    const { details, detailsMac } = await sealDetails(env, row.id, p.name?.trim() ?? words.name, p.merchant === undefined ? words.merchant : p.merchant?.trim() || null);
    set.details = details;
    set.details_mac = detailsMac;
  }
  if (p.note !== undefined) set.note = await sealNote(env, row.id, p.note);

  // Where it counts
  let splits: SplitPart[] | null = null;
  let outcome: 'keep' | 'uncategorized' | 'excluded' | 'categorized' = 'keep';
  if (p.splits !== undefined) {
    if (p.state && p.state !== 'categorized') throw new BudgetInputError(stored('error', 'Pick a category, or Not in budget, not both.'));
    outcome = 'categorized';
    splits = p.splits.map((s) => ({ categoryId: s.categoryId, amountCents: s.amountCents }));
  } else if (p.state === 'uncategorized') outcome = 'uncategorized';
  else if (p.state === 'excluded') outcome = 'excluded';
  else if (p.state === 'categorized' && row.state !== 'categorized') throw new BudgetInputError(stored('error', 'Pick a category.'));

  const facts = await categoryFacts(db);
  if (outcome === 'categorized') {
    checkParts(amount, splits!, facts);
    Object.assign(set, { state: 'categorized', sorted_by: 'person', rule_id: null, needs_review: 0 });
  } else if (outcome === 'excluded') {
    splits = [];
    Object.assign(set, { state: 'excluded', sorted_by: 'person', rule_id: null, needs_review: 0 });
  } else if (outcome === 'uncategorized') {
    splits = [];
    Object.assign(set, { state: 'uncategorized', sorted_by: null, rule_id: null, needs_review: 0 });
  } else if (p.amountCents !== undefined && row.state === 'categorized' && p.amountCents !== row.amount_cents) {
    // The amount of a row added by hand changed: one part follows it, several must still add up.
    const parts = existing.map((s) => ({ categoryId: s.category_id, amountCents: s.amount_cents }));
    if (parts.length === 1) parts[0].amountCents = amount;
    checkParts(amount, parts, facts, { skipActive: true });
    splits = parts;
  }

  // "Always put X in Y" (10.7): only for one category or Not in budget, so the rule is clear.
  let rule: RuleDraft | null = null;
  if (p.makeRule) {
    const state = (set.state as string | undefined) ?? row.state;
    const parts = splits ?? existing.map((s) => ({ categoryId: s.category_id, amountCents: s.amount_cents }));
    if (state === 'excluded' || (state === 'categorized' && parts.length === 1)) {
      const words = await openWords(env, row);
      const merchant = (p.merchant === undefined ? words.merchant : p.merchant)?.trim();
      const text = merchant || (p.name ?? words.name).trim();
      if (!text) throw new BudgetInputError(stored('error', 'There is no merchant or description to make a rule from.'));
      rule = { field: merchant ? 'merchant' : 'description', pattern: text, outcome: state === 'excluded' ? 'excluded' : 'category', categoryId: state === 'excluded' ? null : parts[0].categoryId };
    } else throw new BudgetInputError(stored('error', 'A rule needs one category, or Not in budget.'));
  }
  return { set, splits, rule };
}
