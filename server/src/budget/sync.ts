// Running the bank import (tasks 9.3 to 9.5; design D7, D9, Risk 1, Risk 4, "Import (sync) lifecycle" and the
// connection status machine). One scheduled run claims ONE due connection and applies ONE page:
//   claim (one statement) -> Plaid /transactions/sync -> read the context (one batch) -> apply.ts (pure)
//   -> seal -> ONE write batch holding the rows, parts, balances, rule hits, cursor and the `budgetRev` bump.
// The cursor moves in the same batch as the rows, so a stop in the middle loses nothing: the next run redoes the
// page, and applying a page twice is harmless. No `bus.emit()`, and no log line holds a body, an amount, a name
// or a token: failures are logged as the connection's id and Plaid's error code only.
import type { KinwallDb, KinwallStatement } from '../db.ts';
import type { Env } from '../env.ts';
import { stored } from '../i18n.ts';
import { checkRate } from '../ratelimit.ts';
import { applyPage, nameOf, type ApplyInput, type CtxRow, type PagePlan, type PoolRow } from './apply.ts';
import { activeRules, type Rule } from './classify.ts';
import { ConnectError } from './connect.ts';
import { budgetBatch } from './db.ts';
import { addMonths } from './math.ts';
import { PlaidError, budgetPageSize, plaidConfigured, syncTransactions, type SyncPage } from './plaid.ts';
import { openRule } from './rules.ts';
import { budgetAad, openText, textMac } from './seal.ts';
import { sealDetails } from './transactions.ts';
import type { Hint } from './transfers.ts';
import type { RuleRow, SortedBy, TransactionState } from './types.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** When a connection is checked again once it is up to date (D7). */
export const SYNC_INTERVAL_MS = 6 * HOUR;
/** How long one run owns a connection (Risk 4). */
export const CLAIM_MS = MINUTE;
/** "Refresh" is allowed once per connection in this long (R5.3). */
export const REFRESH_COOLDOWN_MS = 15 * MINUTE;
/** The wait after the 1st, 2nd and 3rd (or later) temporary failure in a row (R4.4). */
export const BACKOFF_MS = [10 * MINUTE, HOUR, 6 * HOUR] as const;
/** A tombstone nobody claimed is purged after this long, whatever happens to its connection (D10). */
const TOMBSTONE_MAX_MS = 7 * 24 * HOUR;
const CHUNK = 80; // D1 allows 100 bound values in a statement

/** What Plaid's error codes mean for a connection (R4.1, R4.2). */
export const NEEDS_SIGN_IN = new Set(['ITEM_LOGIN_REQUIRED', 'INVALID_CREDENTIALS', 'INSUFFICIENT_CREDENTIALS', 'ACCESS_NOT_GRANTED']);
export const ACCESS_GONE = new Set(['USER_PERMISSION_REVOKED', 'ITEM_NOT_FOUND']);
const MUTATION = 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION';
const NOT_READY = 'PRODUCT_NOT_READY';
/** Connections in these statuses are imported; the others wait for a person (Reconnect) or are finished. */
const IMPORTING = `(${['importing', 'ok', 'trouble'].map((x) => `'${x}'`).join(', ')})`;

export type ConnStatus = 'importing' | 'ok' | 'needs_login' | 'revoked' | 'trouble';
export type Health = {
  kind: 'sign_in' | 'gone' | 'mutation' | 'not_ready' | 'environment' | 'temporary';
  status: string; statusCode: string | null; failures: number; nextSyncAt: string | null;
};

/** The state machine's arrows for a failed call (9.4). `prior` is the connection as it was; `nowMs` the run's time. */
export function healthAfterFailure(code: string, prior: { status: string; failures: number }, nowMs: number): Health {
  const at = (ms: number) => new Date(nowMs + ms).toISOString();
  if (code === MUTATION) return { kind: 'mutation', status: prior.status, statusCode: null, failures: prior.failures, nextSyncAt: at(0) }; // data changed mid-update: start over, no failure
  if (NEEDS_SIGN_IN.has(code)) return { kind: 'sign_in', status: 'needs_login', statusCode: code, failures: 0, nextSyncAt: null };
  if (ACCESS_GONE.has(code)) return { kind: 'gone', status: 'revoked', statusCode: code, failures: 0, nextSyncAt: null };
  if (code === NOT_READY) return { kind: 'not_ready', status: prior.status, statusCode: null, failures: prior.failures, nextSyncAt: at(2 * MINUTE) }; // a new bank still fetching its first days
  if (code === 'ENVIRONMENT_MISMATCH') return { kind: 'environment', status: prior.status, statusCode: code, failures: prior.failures, nextSyncAt: at(SYNC_INTERVAL_MS) };
  const failures = prior.failures + 1;
  return { kind: 'temporary', status: failures >= 3 ? 'trouble' : prior.status, statusCode: code, failures, nextSyncAt: at(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1]) };
}

/** The status after a page was applied: more to fetch is "importing", done is up to date ("ok"). */
export const statusAfterSuccess = (hasMore: boolean): ConnStatus => (hasMore ? 'importing' : 'ok');

// --- The connection row a run works with ----------------------------------------------------------------

export type SyncConn = {
  id: string; env: string; access_token: string | null; cursor: string | null; update_start_cursor: string | null; status: string; failures: number;
  first_import_done: number; last_synced_at: string | null; last_refresh_at: string | null;
};

/** Claims one due connection: one statement, so two runs at the same moment can't both get it (Risk 4). `only` claims
 * that connection (Refresh) whatever its schedule says. Returns null when nothing is due or it is already claimed. */
export async function claimConnection(db: KinwallDb, now: Date, only?: string): Promise<SyncConn | null> {
  const at = now.toISOString();
  const until = new Date(now.getTime() + CLAIM_MS).toISOString();
  const pick = only
    ? `SELECT id FROM budget_connections WHERE id = ? AND status IN ${IMPORTING} AND access_token IS NOT NULL AND next_sync_at IS NOT NULL AND (claimed_until IS NULL OR claimed_until < ?)`
    : `SELECT id FROM budget_connections WHERE status IN ${IMPORTING} AND access_token IS NOT NULL AND next_sync_at IS NOT NULL AND next_sync_at <= ? AND (claimed_until IS NULL OR claimed_until < ?) ORDER BY next_sync_at, id LIMIT 1`;
  const bind = only ? [until, only, at] : [until, at, at];
  return db.prepare(`UPDATE budget_connections SET claimed_until = ? WHERE id = (${pick}) AND (claimed_until IS NULL OR claimed_until < ?)
    RETURNING id, env, access_token, cursor, update_start_cursor, status, failures, first_import_done, last_synced_at, last_refresh_at`)
    .bind(...bind, at).first<SyncConn>();
}

// --- Reading the context (one batch) ---------------------------------------------------------------------

const ROW_COLS = 'id, account_id, plaid_transaction_id, plaid_connection_id, pending, removed_at, amount_cents, date, authorized_date, budget_month, month_moved, pfc_primary, pfc_detailed, state, sorted_by, rule_id, hint, needs_review, link_id, link_kind, version';
type RawRow = Record<string, unknown>;
type RawSplit = { transaction_id: string; category_id: string; amount_cents: number };

const marks = (n: number) => new Array(n).fill('?').join(', ');
function chunks<T>(list: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function ctxRow(r: RawRow, splits: Map<string, RawSplit[]>): CtxRow {
  const id = String(r.id);
  return {
    id, accountId: (r.account_id as string | null) ?? null, plaidTransactionId: (r.plaid_transaction_id as string | null) ?? null, plaidConnectionId: (r.plaid_connection_id as string | null) ?? null,
    pending: r.pending === 1, removedAt: (r.removed_at as string | null) ?? null, amountCents: Number(r.amount_cents), date: String(r.date), authorizedDate: (r.authorized_date as string | null) ?? null,
    budgetMonth: String(r.budget_month), monthMoved: r.month_moved === 1, pfcPrimary: (r.pfc_primary as string | null) ?? null, pfcDetailed: (r.pfc_detailed as string | null) ?? null,
    state: r.state as TransactionState, sortedBy: (r.sorted_by as SortedBy | null) ?? null, ruleId: (r.rule_id as string | null) ?? null, hint: (r.hint as Hint | null) ?? null,
    needsReview: r.needs_review === 1, linkId: (r.link_id as string | null) ?? null, linkKind: (r.link_kind as string | null) ?? null, version: Number(r.version),
    parts: (splits.get(id) ?? []).map((s) => ({ categoryId: s.category_id, amountCents: s.amount_cents })),
  };
}
const groupSplits = (list: RawSplit[]) => {
  const out = new Map<string, RawSplit[]>();
  for (const s of list) out.set(s.transaction_id, [...(out.get(s.transaction_id) ?? []), s]);
  return out;
};

type Context = Omit<ApplyInput, 'page' | 'connectionId' | 'now' | 'rules' | 'newId' | 'macOf' | 'removedFirst'> & { ruleRows: RuleRow[]; archived: ReadonlySet<string> };

/** Everything the pure step needs, read in ONE batch (D7): the connection's accounts, the stored rows the page names with
 * their parts, rows to adopt (first import only), transfer counterparts from earlier pages, the rules and categories. */
async function readContext(env: Env, conn: SyncConn, page: SyncPage): Promise<Context> {
  const db = env.DB;
  const ids = new Set<string>();
  for (const t of [...page.added, ...page.modified]) { ids.add(t.transaction_id); if (t.pending_transaction_id) ids.add(t.pending_transaction_id); }
  for (const r of page.removed) ids.add(r.transaction_id);
  const idChunks = chunks([...ids]);
  const posted = [...page.added, ...page.modified].filter((t) => !t.pending);
  const cents = [...new Set(posted.map((t) => -Math.round(Number(t.amount) * 100)).filter((n) => Number.isFinite(n)))];
  const days = posted.map((t) => t.date).sort();
  const adopt = !conn.first_import_done && page.added.length > 0;

  const st: KinwallStatement[] = [
    db.prepare("SELECT value FROM settings WHERE key = 'budgetStartMonth'"),
    db.prepare('SELECT id, plaid_account_id, in_budget, type FROM budget_accounts WHERE connection_id = ?').bind(conn.id),
    db.prepare('SELECT * FROM budget_rules WHERE enabled = 1 ORDER BY sort, created_at, id'),
    db.prepare('SELECT c.id AS id, c.archived AS archived, g.kind AS kind FROM budget_categories c JOIN budget_groups g ON g.id = c.group_id'),
  ];
  const at = st.length;
  for (const c of idChunks) st.push(db.prepare(`SELECT ${ROW_COLS} FROM budget_transactions WHERE plaid_transaction_id IN (${marks(c.length)})`).bind(...c));
  for (const c of idChunks) {
    st.push(db.prepare(`SELECT s.transaction_id, s.category_id, s.amount_cents FROM budget_splits s JOIN budget_transactions t ON t.id = s.transaction_id WHERE t.plaid_transaction_id IN (${marks(c.length)}) ORDER BY s.rowid`).bind(...c));
  }
  const adoptAt = st.length;
  if (adopt) {
    const where = "t.plaid_transaction_id IS NULL AND t.source = 'plaid' AND t.removed_at IS NULL AND t.account_id IN (SELECT id FROM budget_accounts WHERE connection_id = ?)";
    st.push(db.prepare(`SELECT ${ROW_COLS.split(', ').map((c) => `t.${c}`).join(', ')}, t.details_mac FROM budget_transactions t WHERE ${where} LIMIT 1000`).bind(conn.id));
    st.push(db.prepare(`SELECT s.transaction_id, s.category_id, s.amount_cents FROM budget_splits s JOIN budget_transactions t ON t.id = s.transaction_id WHERE ${where} ORDER BY s.rowid`).bind(conn.id));
  }
  const poolAt = st.length;
  if (posted.length) {
    const from = addMonths(days[0].slice(0, 7), -1);
    const to = addMonths(days[days.length - 1].slice(0, 7), 1);
    for (const c of chunks(cents)) {
      st.push(db.prepare(`SELECT t.id, t.account_id, a.type AS account_type, t.amount_cents, t.date, t.hint, t.version FROM budget_transactions t JOIN budget_accounts a ON a.id = t.account_id
        WHERE t.budget_month >= ? AND t.budget_month <= ? AND t.pending = 0 AND t.state = 'uncategorized' AND t.sorted_by IS NULL AND t.link_id IS NULL AND t.removed_at IS NULL AND t.source = 'plaid'
        AND t.amount_cents IN (${marks(c.length)})`).bind(from, to, ...c));
    }
  }
  const results = await db.batch<RawRow>(st);

  const startMonth = (results[0].results[0]?.value as string | undefined) ?? new Date().toISOString().slice(0, 7);
  const accounts = results[1].results.filter((a) => a.plaid_account_id).map((a) => ({ plaidAccountId: String(a.plaid_account_id), id: String(a.id), inBudget: a.in_budget === 1, isCredit: a.type === 'credit' }));
  const ruleRows = results[2].results as unknown as RuleRow[];
  const cats = results[3].results as { id: string; archived: number; kind: string }[];
  const splits = groupSplits(results.slice(at + idChunks.length, at + 2 * idChunks.length).flatMap((r) => r.results as unknown as RawSplit[]));
  const rows = results.slice(at, at + idChunks.length).flatMap((r) => r.results.map((x) => ctxRow(x, splits)));
  let adoptable: Context['adoptable'];
  if (adopt) {
    const aSplits = groupSplits(results[adoptAt + 1].results as unknown as RawSplit[]);
    adoptable = results[adoptAt].results.map((x) => ({ ...ctxRow(x, aSplits), detailsMac: (x.details_mac as string | null) ?? null }));
  }
  const pool: PoolRow[] = results.slice(poolAt).flatMap((r) => r.results.map((x) => (
    { id: String(x.id), accountId: String(x.account_id), isCredit: x.account_type === 'credit', amountCents: Number(x.amount_cents), date: String(x.date), hint: (x.hint as Hint | null) ?? null, version: Number(x.version) })));
  return {
    startMonth, accounts, rows, adoptable, pool, ruleRows,
    incomeCategoryIds: new Set(cats.filter((c) => c.kind === 'income').map((c) => c.id)),
    archived: new Set(cats.filter((c) => c.archived).map((c) => c.id)),
  };
}

// --- Turning a plan into statements ----------------------------------------------------------------------

const UPDATABLE = new Set([
  'plaid_transaction_id', 'plaid_connection_id', 'account_id', 'pending', 'removed_at', 'amount_cents', 'date', 'authorized_date', 'budget_month', 'pfc_primary', 'pfc_detailed',
  'state', 'sorted_by', 'rule_id', 'hint', 'needs_review', 'link_id', 'link_kind',
]);

type Sealed = Map<string, { details: string; detailsMac: string }>;
export type WriteInput = { connId: string; plan: PagePlan; sealed: Sealed; page: SyncPage; readCursor: string | null; now: string; nowMs: number };

/** Every statement of the page's one write batch, except the one that moves the connection (see `connectionStatement`).
 * Each update of an existing row says which version it read; its parts and links check that the update went through,
 * so a person's edit in between wins (11.3). */
export function pageStatements(db: KinwallDb, w: WriteInput): KinwallStatement[] {
  const { plan, sealed, now } = w;
  const out: KinwallStatement[] = [];
  const mine = (id: string, version: number) => ({ sql: 'EXISTS (SELECT 1 FROM budget_transactions WHERE id = ? AND version = ? AND updated_at = ?)', bind: [id, version + 1, now] });

  for (const n of plan.inserts) {
    const s = sealed.get(n.id)!;
    out.push(db.prepare(`INSERT INTO budget_transactions (id, account_id, source, plaid_transaction_id, plaid_connection_id, pending, amount_cents, date, authorized_date, budget_month, details, details_mac,
      pfc_primary, pfc_detailed, state, sorted_by, rule_id, link_id, link_kind, hint, needs_review, version, created_by, created_at, updated_at, updated_by)
      VALUES (?, ?, 'plaid', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, NULL, ?, ?, NULL) ON CONFLICT(plaid_transaction_id) DO NOTHING`)
      .bind(n.id, n.accountId, n.plaidTransactionId, n.plaidConnectionId, n.pending ? 1 : 0, n.amountCents, n.date, n.authorizedDate, n.budgetMonth, s.details, s.detailsMac,
        n.pfcPrimary, n.pfcDetailed, n.state, n.sortedBy, n.ruleId, n.linkId, n.linkKind, n.hint, now, now));
    for (const p of n.parts) {
      out.push(db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM budget_transactions WHERE id = ?)')
        .bind(crypto.randomUUID(), n.id, p.categoryId, p.amountCents, n.id));
    }
  }

  for (const u of plan.updates) {
    const cols = Object.keys(u.set).filter((c) => UPDATABLE.has(c));
    const sets = [...cols.map((c) => `${c} = ?`), 'version = version + 1, updated_at = ?, updated_by = NULL'];
    const vals: unknown[] = [...cols.map((c) => u.set[c]), now];
    if (u.words) {
      const s = sealed.get(u.id)!;
      sets.push('details = ?, details_mac = ?');
      vals.push(s.details, s.detailsMac);
    }
    out.push(db.prepare(`UPDATE budget_transactions SET ${sets.join(', ')} WHERE id = ? AND version = ?`).bind(...vals, u.id, u.version));
    const g = mine(u.id, u.version);
    if (u.splits && 'follow' in u.splits) out.push(db.prepare(`UPDATE budget_splits SET amount_cents = ? WHERE transaction_id = ? AND ${g.sql}`).bind(u.splits.follow, u.id, ...g.bind));
    else if (u.splits) {
      if (u.splits.clear) out.push(db.prepare(`DELETE FROM budget_splits WHERE transaction_id = ? AND ${g.sql}`).bind(u.id, ...g.bind));
      for (const p of u.splits.add) {
        out.push(db.prepare(`INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) SELECT ?, ?, ?, ? WHERE ${g.sql}`).bind(crypto.randomUUID(), u.id, p.categoryId, p.amountCents, ...g.bind));
      }
    }
  }

  for (const r of plan.removals) {
    if (r.kind === 'tombstone') {
      out.push(db.prepare('UPDATE budget_transactions SET removed_at = ? WHERE id = ? AND removed_at IS NULL').bind(now, r.id));
      continue;
    }
    // The other side of a matched pair goes back to Uncategorized (and isn't matched again by itself).
    if (r.linkId) {
      out.push(db.prepare("UPDATE budget_transactions SET state = 'uncategorized', link_id = NULL, link_kind = NULL, version = version + 1, updated_at = ?, updated_by = NULL WHERE link_id = ? AND id != ? AND state = 'excluded' AND sorted_by = 'transfer'")
        .bind(now, r.linkId, r.id));
      out.push(db.prepare('UPDATE budget_transactions SET link_id = NULL, link_kind = NULL WHERE link_id = ? AND id != ?').bind(r.linkId, r.id));
    }
    out.push(db.prepare('DELETE FROM budget_transactions WHERE id = ?').bind(r.id)); // the parts go with it
  }

  // A match with a row from an earlier page: that row goes first (only if nobody touched it), then this side is undone if it didn't.
  for (const e of plan.externalLinks) {
    out.push(db.prepare(`UPDATE budget_transactions SET state = 'excluded', sorted_by = 'transfer', link_id = ?, link_kind = ?, hint = COALESCE(hint, ?), needs_review = 0, rule_id = NULL, version = version + 1, updated_at = ?, updated_by = NULL
      WHERE id = ? AND version = ? AND state = 'uncategorized' AND sorted_by IS NULL AND link_id IS NULL`).bind(e.linkId, e.kind, e.kind, now, e.id, e.version));
  }
  for (const x of [...plan.inserts.map((n) => ({ id: n.id, partner: n.partner })), ...plan.updates.map((u) => ({ id: u.id, partner: u.partner }))]) {
    if (!x.partner) continue;
    out.push(db.prepare(`UPDATE budget_transactions SET state = 'uncategorized', sorted_by = NULL, link_id = NULL, link_kind = NULL, version = version + 1
      WHERE id = ? AND link_id = ? AND NOT EXISTS (SELECT 1 FROM budget_transactions WHERE id = ? AND link_id = ?)`).bind(x.id, x.partner.linkId, x.partner.id, x.partner.linkId));
  }

  for (const a of w.page.accounts ?? []) {
    const cur = a.balances?.current;
    const avail = a.balances?.available;
    out.push(db.prepare('UPDATE budget_accounts SET balance_cents = ?, available_cents = ?, balance_at = ? WHERE plaid_account_id = ? AND connection_id = ?')
      .bind(typeof cur === 'number' && Number.isFinite(cur) ? Math.round(cur * 100) : null, typeof avail === 'number' && Number.isFinite(avail) ? Math.round(avail * 100) : null, now, a.account_id, w.connId));
  }
  for (const h of plan.ruleHits) out.push(db.prepare('UPDATE budget_rules SET hits = hits + ?, last_hit_at = ? WHERE id = ?').bind(h.count, now, h.ruleId));

  // The connection moves in the same batch. It only moves if nobody else did (the same cursor) and the bank is still connected.
  out.push(db.prepare(`UPDATE budget_connections SET cursor = ?, update_start_cursor = CASE WHEN ? = 1 THEN ? ELSE update_start_cursor END, status = ?, status_code = NULL, failures = 0, next_sync_at = ?, claimed_until = NULL, last_synced_at = ?,
    first_import_done = CASE WHEN ? = 1 THEN 1 ELSE first_import_done END, updated_at = ? WHERE id = ? AND cursor IS ? AND access_token IS NOT NULL AND status IN ${IMPORTING}`)
    .bind(w.page.next_cursor, w.page.has_more ? 0 : 1, w.page.next_cursor, statusAfterSuccess(w.page.has_more), w.page.has_more ? now : new Date(w.nowMs + SYNC_INTERVAL_MS).toISOString(), now, w.page.has_more ? 0 : 1, now, w.connId, w.readCursor));
  if (!w.page.has_more) {
    // The update is complete: a pending row that never posted is gone for good (D10).
    out.push(db.prepare('DELETE FROM budget_transactions WHERE removed_at IS NOT NULL AND (plaid_connection_id = ? OR removed_at < ?) AND EXISTS (SELECT 1 FROM budget_connections WHERE id = ? AND cursor = ? AND updated_at = ?)')
      .bind(w.connId, new Date(w.nowMs - TOMBSTONE_MAX_MS).toISOString(), w.connId, w.page.next_cursor, now));
  }
  return out;
}

// --- One run ---------------------------------------------------------------------------------------------

export type SyncResult = { connectionId: string; outcome: 'applied' | 'failed' | 'busy'; hasMore?: boolean; rows?: number; status?: string };

/** Applies one page of one claimed connection. Never throws for a bank problem: it is recorded on the connection. */
export async function syncClaimed(env: Env, conn: SyncConn, now: Date): Promise<SyncResult> {
  const db = env.DB;
  const at = now.toISOString();
  try {
    const accessToken = await openText(env, conn.access_token!, budgetAad('budget_connections', conn.id, 'access_token'));
    const page = await syncTransactions(env, { accessToken, connectionEnv: conn.env, cursor: conn.cursor, count: budgetPageSize(env) });
    const ctx = await readContext(env, conn, page);
    const rules: Rule[] = activeRules(await Promise.all(ctx.ruleRows.map((r) => openRule(env, r))), ctx.archived);
    const macOf = ctx.adoptable?.length ? await macsFor(env, page) : undefined;
    const plan = applyPage({ page, connectionId: conn.id, accounts: ctx.accounts, rows: ctx.rows, adoptable: ctx.adoptable, macOf, pool: ctx.pool, rules, incomeCategoryIds: ctx.incomeCategoryIds, startMonth: ctx.startMonth, now: at });
    const sealed: Sealed = new Map();
    for (const n of plan.inserts) sealed.set(n.id, await sealDetails(env, n.id, n.name, n.merchant));
    for (const u of plan.updates) if (u.words) sealed.set(u.id, await sealDetails(env, u.id, u.words.name, u.words.merchant));
    await budgetBatch(db, pageStatements(db, { connId: conn.id, plan, sealed, page, readCursor: conn.cursor, now: at, nowMs: now.getTime() }));
    return { connectionId: conn.id, outcome: 'applied', hasMore: page.has_more, rows: plan.inserts.length + plan.updates.length + plan.removals.length, status: statusAfterSuccess(page.has_more) };
  } catch (e) {
    const code = e instanceof PlaidError ? e.code : 'INTERNAL';
    if (code !== MUTATION) console.error(`budget: import failed for connection ${conn.id}:`, code); // the id and the code, never a body
    try {
      await recordFailure(db, conn, code, now);
    } catch { /* the claim runs out on its own in a minute */ }
    return { connectionId: conn.id, outcome: 'failed', status: healthAfterFailure(code, conn, now.getTime()).status };
  }
}

async function macsFor(env: Env, page: SyncPage): Promise<(name: string) => string | undefined> {
  const map = new Map<string, string>();
  for (const t of page.added) {
    const name = nameOf(t);
    if (!map.has(name)) map.set(name, await textMac(env, name));
  }
  return (name) => map.get(name);
}

/** Records a failed run on the connection (9.4): the status, the wait before the next try, and the failure count. */
async function recordFailure(db: KinwallDb, conn: SyncConn, code: string, now: Date): Promise<void> {
  const h = healthAfterFailure(code, conn, now.getTime());
  const at = now.toISOString();
  await budgetBatch(db, [
    db.prepare(`UPDATE budget_connections SET status = ?, status_code = ?, failures = ?, next_sync_at = ?, claimed_until = NULL, updated_at = ?,
      cursor = CASE WHEN ? = 1 THEN update_start_cursor ELSE cursor END WHERE id = ? AND access_token IS NOT NULL AND status IN ${IMPORTING}`)
      .bind(h.status, h.statusCode, h.failures, h.nextSyncAt, at, h.kind === 'mutation' ? 1 : 0, conn.id),
  ]);
}

/** One scheduled run (D5): one due connection, one page. Does nothing without an encryption key. */
export async function runBudgetSync(env: Env, now: Date = new Date()): Promise<SyncResult | null> {
  if (!plaidConfigured(env) || !env.ENCRYPTION_KEY) return null;
  const conn = await claimConnection(env.DB, now);
  return conn ? syncClaimed(env, conn, now) : null;
}

// --- "Refresh" (9.5) -------------------------------------------------------------------------------------

/** A refresh asked for too soon: when the bank was last checked and when Refresh works again. */
export class RefreshWaitError extends ConnectError {
  readonly lastSyncedAt: string | null;
  readonly availableAt: string;
  constructor(message: string, lastSyncedAt: string | null, availableAt: string) {
    super(message, 429);
    this.lastSyncedAt = lastSyncedAt;
    this.availableAt = availableAt;
  }
}
export type RefreshResult = { status: string; lastSyncedAt: string | null; lastRefreshAt: string; /** The page went through. False when the bank couldn't be reached or another check was running. */ checked: boolean; /** More is still to come: the next scheduled run takes it. */ importing: boolean };

/** `POST /connections/{id}/refresh`: runs one page now, at most once per connection every 15 minutes (R5.3). */
export async function refreshConnection(env: Env, id: string, now: Date = new Date()): Promise<RefreshResult> {
  const db = env.DB;
  if (!plaidConfigured(env)) throw new ConnectError(stored('error', "Bank connections aren't set up on this server. You can still add transactions by hand."), 503);
  if (!(await checkRate(db, 'budget-refresh', 20, MINUTE))) throw new ConnectError(stored('error', 'Too many tries. Wait a minute and try again.'), 429);
  const c = await db.prepare('SELECT id, status, access_token, next_sync_at, last_synced_at, last_refresh_at FROM budget_connections WHERE id = ?').bind(id)
    .first<{ id: string; status: string; access_token: string | null; next_sync_at: string | null; last_synced_at: string | null; last_refresh_at: string | null }>();
  if (!c) throw new ConnectError(stored('error', 'Not found'), 404);
  if (c.status === 'disconnected' || !c.access_token) throw new ConnectError(stored('error', 'This bank was disconnected. Connect it again as a new bank connection.'), 400);
  if (c.status === 'needs_login') throw new ConnectError(stored('error', 'This bank needs you to sign in again. Use Reconnect.'), 409);
  if (c.status === 'revoked') throw new ConnectError(stored('error', "This bank's access was removed. Disconnect it, then connect it again as a new bank connection."), 409);
  if (!c.next_sync_at) throw new ConnectError(stored('error', 'Choose which accounts are which first, then the bank can be checked.'), 409);
  const at = now.toISOString();
  const before = new Date(now.getTime() - REFRESH_COOLDOWN_MS).toISOString();
  // The cooldown is claimed in one statement, so two taps at the same moment run one check.
  const took = await db.batch<{ n: number }>([
    db.prepare('UPDATE budget_connections SET last_refresh_at = ?, next_sync_at = ? WHERE id = ? AND (last_refresh_at IS NULL OR last_refresh_at <= ?)').bind(at, at, id, before),
    db.prepare('SELECT changes() AS n'),
  ]);
  if (!Number(took[1].results[0]?.n)) {
    const availableAt = new Date(Date.parse(c.last_refresh_at ?? at) + REFRESH_COOLDOWN_MS).toISOString();
    const minutes = Math.max(1, Math.ceil((Date.parse(availableAt) - now.getTime()) / MINUTE));
    throw new RefreshWaitError(stored('error', 'This bank was just checked. You can check again in {minutes} min.', { minutes }), c.last_synced_at, availableAt);
  }
  if (!env.ENCRYPTION_KEY) throw new ConnectError(stored('error', 'The server has no encryption key, so nothing can be imported yet.'), 503);
  const conn = await claimConnection(db, now, id);
  const result = conn ? await syncClaimed(env, conn, now) : null;
  const after = await db.prepare('SELECT status, last_synced_at FROM budget_connections WHERE id = ?').bind(id).first<{ status: string; last_synced_at: string | null }>();
  return {
    status: after?.status ?? c.status, lastSyncedAt: after?.last_synced_at ?? null, lastRefreshAt: at,
    checked: result?.outcome === 'applied', importing: !!result?.hasMore || after?.status === 'importing',
  };
}
