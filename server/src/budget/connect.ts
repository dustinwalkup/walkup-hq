// Connecting banks (tasks 8.1 to 8.6; design D1, D8, D12, D20): Hosted Link sessions, finishing a
// connection (exchange, sealing the token, saving the accounts), removing a duplicate bank at once,
// matching new accounts to disconnected ones, and Reconnect (Plaid's update mode).
// The rules it keeps:
// - The link token and the access token are sealed at rest; the API never sees either. A result is read
//   server-to-server from Plaid and belongs to the key or member that started the link (R3.5).
// - The slot counter (`budgetConnectionsCreated`) only goes up, in the same batch that records the
//   Item, so a duplicate, a failure after the exchange and a bank with no usable accounts all count.
// - Every write is one `budgetBatch`. No `bus.emit()`, and no log line holds a body or a token: a failed
//   Plaid call is logged as its error code only.
// Task 9 (sync.ts) imports the saved connections; `next_sync_at` is what it looks at: NULL means "don't
// import yet" (waiting for the grown-up to match accounts), a time means due.
import { checkRate } from '../ratelimit.ts';
import { stored } from '../i18n.ts';
import { todayInTz } from '../routes/members.ts';
import { hostTimezone, type Env } from '../env.ts';
import { EncryptionKeyMissingError } from '../crypto.ts';
import type { KinwallDb, KinwallStatement } from '../db.ts';
import { budgetBatch } from './db.ts';
import { isRestoredConnection } from './export.ts';
import { addMonths, compareMonths } from './math.ts';
import {
  PlaidError, createLinkToken, exchangePublicToken, getAccounts, getLinkToken, plaidConfigured, plaidEnv, removeItem, webhooksOn,
  type ConnectionAuth, type LinkSession, type PlaidAccount,
} from './plaid.ts';
import { readBudgetSettings } from './plan.ts';
import { budgetAad, openText, sealText } from './seal.ts';
import type { z } from '@hono/zod-openapi';
import type { AccountSchema, CheckResponseSchema, ConnectionsResponseSchema } from './types.ts';

export type CheckResponse = z.infer<typeof CheckResponseSchema>;
export type AccountDto = z.infer<typeof AccountSchema>;
export type ConnectionsDto = z.infer<typeof ConnectionsResponseSchema>;

/** Who started or is finishing a link: the sign-in's key, and the grown-up behind it (budgetActor). */
export type Who = { keyId: string | null; memberId: string | null };

/** A refusal with a plain message and the status to answer with. */
export class ConnectError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 429 | 502 | 503;
  constructor(message: string, status: ConnectError['status']) {
    super(message);
    this.name = 'ConnectError';
    this.status = status;
  }
}

const SLOT_BUMP = "INSERT INTO settings (key, value) VALUES ('budgetConnectionsCreated', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1";
const LINK_LIFETIME_MS = 4 * 60 * 60 * 1000; // Plaid's link tokens last 4 hours
const CONNECT_TRIES = 10; // "Connect a bank" per minute for the whole family (R18.6)

const notSetUp = () => new ConnectError(stored('error', "Bank connections aren't set up on this server. You can still add transactions by hand."), 503);
const unreachable = () => new ConnectError(stored('error', "We couldn't reach the bank service just now. Try again in a moment."), 502);

/** A Plaid failure becomes the plain 502, logged by its code only (never a body or a token). Anything else is re-thrown as it is. */
function plaidDown(e: unknown): never {
  if (e instanceof PlaidError) {
    console.error('budget: a bank service call failed:', e.code);
    throw unreachable();
  }
  throw e;
}

// --- Pure rules ------------------------------------------------------------------------------------

/** `transactions.days_requested` (D20): the days since the first of the later of the start month and last month,
 * at least 30 and at most Plaid's 730. It can't be changed after linking, so a bank added months later still
 * asks only for what the budget needs. */
export function daysRequested(startMonth: string, today: string): number {
  const lastMonth = addMonths(today.slice(0, 7), -1);
  const from = compareMonths(startMonth, lastMonth) >= 0 ? startMonth : lastMonth;
  const days = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${from}-01T12:00:00Z`)) / 86_400_000);
  return Math.min(730, Math.max(30, days));
}

const kindOf = (a: { type: string | null; subtype: string | null }) => (a.subtype || a.type || '').toLowerCase();

/** An account kept from Plaid's list: checking, savings and credit card accounts only (R3.6). Checking and credit
 * are budget accounts by default, savings isn't (R3.7). Anything else (loans, investments) is left out. */
export type Kept = {
  plaidAccountId: string; name: string; mask: string | null; type: string; subtype: string | null; inBudget: 0 | 1;
  balanceCents: number | null; availableCents: number | null;
};
const cents = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) : null);
export function keepAccounts(list: PlaidAccount[]): Kept[] {
  const out: Kept[] = [];
  for (const a of list) {
    const type = a.type ?? '';
    const subtype = a.subtype ?? null;
    let inBudget: 0 | 1;
    if (type === 'credit') inBudget = 1;
    else if (type === 'depository' && subtype === 'checking') inBudget = 1;
    else if (type === 'depository' && subtype === 'savings') inBudget = 0;
    else continue;
    const name = (a.name?.trim() || a.official_name?.trim() || stored('account', 'Account')).slice(0, 80);
    out.push({ plaidAccountId: a.account_id, name, mask: a.mask || null, type, subtype, inBudget, balanceCents: cents(a.balances?.current), availableCents: cents(a.balances?.available) });
  }
  return out;
}

type Shape = { mask: string | null; type: string | null; subtype: string | null };
/** The same bank with the same account types and last 4 digits (R3.8): every new account is already among the
 * existing connection's. An account with no digits can't be told apart, so it never makes a duplicate. */
export function isDuplicate(fresh: Shape[], existing: Shape[]): boolean {
  if (!fresh.length || fresh.some((a) => !a.mask)) return false;
  const have = new Set(existing.filter((a) => a.mask).map((a) => `${kindOf(a)}:${a.mask}`));
  return fresh.every((a) => have.has(`${kindOf(a)}:${a.mask}`));
}

export type MatchNew = { plaidAccountId: string; institution: string; mask: string | null; type: string | null; subtype: string | null };
export type MatchOld = { id: string; institution: string | null; mask: string | null; type: string | null; subtype: string | null; name: string };
/** Matches new accounts to disconnected ones (R3.8a): exactly one with the same bank, type and last 4 digits is
 * attached; several, or none exact while the same bank has accounts of that type, ask; nothing to match is new. */
export function matchAccounts(fresh: MatchNew[], disconnected: MatchOld[]) {
  const auto: { plaidAccountId: string; accountId: string }[] = [];
  const asks: { plaidAccountId: string; candidates: MatchOld[] }[] = [];
  const fresher: string[] = [];
  const used = new Set<string>();
  const same = (n: MatchNew, d: MatchOld) => !used.has(d.id) && (d.institution ?? '').toLowerCase() === n.institution.toLowerCase() && kindOf(d) === kindOf(n);
  for (const n of fresh) {
    const exact = n.mask ? disconnected.filter((d) => same(n, d) && d.mask === n.mask) : [];
    if (exact.length === 1) { auto.push({ plaidAccountId: n.plaidAccountId, accountId: exact[0].id }); used.add(exact[0].id); continue; }
    const options = exact.length ? exact : disconnected.filter((d) => same(n, d));
    if (options.length) asks.push({ plaidAccountId: n.plaidAccountId, candidates: options });
    else fresher.push(n.plaidAccountId);
  }
  return { auto, asks, fresh: fresher };
}

// --- Sealed JSON and rows --------------------------------------------------------------------------

type SessionRow = {
  id: string; key_id: string | null; member_id: string | null; purpose: 'new' | 'update'; connection_id: string | null; link_token: string | null;
  status: 'waiting' | 'finished' | 'exited' | 'needs_match'; result: string | null; expires_at: string; created_at: string;
};
type ConnRow = { id: string; env: string; plaid_item_id: string; institution_id: string | null; institution_name: string; access_token: string | null; status: string };
type Decision = { plaidAccountId: string; accountId: string | null };
type Pending = { connectionId: string; kept: Kept[]; auto: Decision[]; asks: { plaidAccountId: string; candidateIds: string[] }[]; institution: string };
type Stored = { response?: CheckResponse; pending?: Pending };

const aad = (table: string, id: string, column: string) => budgetAad(table, id, column);
const sealJson = (env: Env, value: unknown, table: string, id: string, column: string) => sealText(env, JSON.stringify(value), aad(table, id, column));
const PROCESSING = 'processing'; // not sealed: it holds nothing, it only says someone is finishing this link

async function readStored(env: Env, row: SessionRow): Promise<Stored | null> {
  if (!row.result || row.result === PROCESSING) return null;
  return JSON.parse(await openText(env, row.result, aad('budget_link_sessions', row.id, 'result'))) as Stored;
}

const out = (status: CheckResponse['status'], o: Partial<CheckResponse> = {}): CheckResponse => ({ status, message: null, connectionId: null, attached: [], asks: [], ...o });

const todayFor = async (db: KinwallDb, now: Date) => {
  const tz = (await db.prepare("SELECT value FROM settings WHERE key = 'timezone'").first<{ value: string }>())?.value ?? hostTimezone();
  return todayInTz(tz, now);
};

async function plaidUserId(db: KinwallDb): Promise<string> {
  await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('budgetPlaidUserId', ?)").bind(crypto.randomUUID()).run();
  return (await db.prepare("SELECT value FROM settings WHERE key = 'budgetPlaidUserId'").first<{ value: string }>())!.value;
}

// --- 8.1 Start a connection ------------------------------------------------------------------------

/** `POST /connect`: a new Hosted Link, or update mode for a connection that needs signing in again. */
export async function startConnect(env: Env, who: Who, connectionId: string | undefined, now = new Date()): Promise<{ linkId: string; url: string; slotsLeft: number | null }> {
  if (!plaidConfigured(env)) throw notSetUp();
  if (!env.ENCRYPTION_KEY) throw new EncryptionKeyMissingError(); // R18.3: nothing is asked of Plaid or stored
  const db = env.DB;
  if (!(await checkRate(db, 'budget-connect', CONNECT_TRIES, 60_000))) throw new ConnectError(stored('error', 'Too many tries. Wait a minute and try again.'), 429);
  const settings = await readBudgetSettings(env);
  const left = settings.connectionLimit - settings.connectionsUsed;
  let update: ConnectionAuth | undefined;
  if (connectionId) {
    const c = await db.prepare('SELECT id, env, status, access_token FROM budget_connections WHERE id = ?').bind(connectionId).first<ConnRow>();
    if (!c) throw new ConnectError(stored('error', 'Not found'), 404);
    if (c.status === 'disconnected' || !c.access_token) throw new ConnectError(stored('error', 'This bank was disconnected. Connect it again as a new bank connection.'), 400);
    if (c.env !== plaidEnv(env)) throw new ConnectError(stored('error', "This bank was connected with a different set of Plaid keys, so it can't be reconnected here. Connect it again as a new bank connection."), 409);
    update = { accessToken: await openText(env, c.access_token, aad('budget_connections', c.id, 'access_token')), connectionEnv: c.env };
  } else if (left <= 0) {
    throw new ConnectError(stored('error', "You've used all {n} bank connections, and removing a bank doesn't give one back.", { n: settings.connectionLimit }), 409);
  }
  let link: { linkToken: string; hostedLinkUrl: string };
  try {
    link = await createLinkToken(env, {
      clientUserId: await plaidUserId(db),
      daysRequested: update ? undefined : daysRequested(settings.startMonth, await todayFor(db, now)),
      webhook: webhooksOn(env) ? new URL('/api/budget/plaid/webhook', env.PUBLIC_URL).href : undefined,
      update,
    });
  } catch (e) { return plaidDown(e); }
  const id = crypto.randomUUID();
  const at = now.toISOString();
  await db.batch([
    // Link sessions that ended or ran out are cleared; one waiting for account matching is kept until it is answered.
    db.prepare("DELETE FROM budget_link_sessions WHERE expires_at < ? AND status != 'needs_match'").bind(at),
    db.prepare("INSERT INTO budget_link_sessions (id, key_id, member_id, purpose, connection_id, link_token, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)")
      .bind(id, who.keyId, who.memberId, update ? 'update' : 'new', connectionId ?? null, await sealText(env, link.linkToken, aad('budget_link_sessions', id, 'link_token')), new Date(now.getTime() + LINK_LIFETIME_MS).toISOString(), at),
  ]);
  return { linkId: id, url: link.hostedLinkUrl, slotsLeft: !update && left <= 2 ? left : null };
}

const REFRESH_COOLDOWN = 15 * 60_000; // "Refresh" works once per bank every 15 minutes (sync.ts)
const refreshAvailableAt = (lastRefreshAt: string | null, now: Date): string | null => {
  const at = lastRefreshAt ? new Date(Date.parse(lastRefreshAt) + REFRESH_COOLDOWN) : null;
  return at && at > now ? at.toISOString() : null;
};

// --- 8.2 The list ----------------------------------------------------------------------------------

export function accountDto(r: Record<string, unknown>): AccountDto {
  return {
    id: String(r.id), connectionId: (r.connection_id as string | null) ?? null, institutionName: (r.institution_name as string | null) ?? null, name: String(r.name),
    mask: (r.mask as string | null) ?? null, type: (r.type as string | null) ?? null, subtype: (r.subtype as string | null) ?? null, inBudget: r.in_budget === 1,
    balanceCents: (r.balance_cents as number | null) ?? null, availableCents: (r.available_cents as number | null) ?? null, balanceAt: (r.balance_at as string | null) ?? null, version: Number(r.version),
  };
}

/** `GET /connections`: each bank with its accounts, status and who added it. Never the token, the Plaid ids or the cursors. */
export async function listConnections(env: Env, now = new Date()): Promise<ConnectionsDto> {
  const [c, a, m, settings] = await Promise.all([
    env.DB.prepare('SELECT id, institution_name, status, expires_soon, last_synced_at, last_refresh_at, created_by FROM budget_connections ORDER BY created_at, id').all<Record<string, unknown>>(),
    env.DB.prepare('SELECT * FROM budget_accounts WHERE connection_id IS NOT NULL ORDER BY sort, created_at, id').all<Record<string, unknown>>(),
    env.DB.prepare("SELECT id, connection_id FROM budget_link_sessions WHERE status = 'needs_match' AND connection_id IS NOT NULL").all<{ id: string; connection_id: string }>(),
    readBudgetSettings(env),
  ]);
  return {
    connections: c.results.map((r) => ({
      id: String(r.id), institutionName: String(r.institution_name), status: r.status as ConnectionsDto['connections'][number]['status'], expiresSoon: r.expires_soon === 1,
      lastSyncedAt: (r.last_synced_at as string | null) ?? null, createdBy: (r.created_by as string | null) ?? null,
      refreshAvailableAt: refreshAvailableAt(r.last_refresh_at as string | null, now),
      matchLinkId: m.results.find((x) => x.connection_id === r.id)?.id ?? null,
      restored: isRestoredConnection(String(r.id)),
      accounts: a.results.filter((x) => x.connection_id === r.id).map(accountDto),
    })),
    connectionsUsed: settings.connectionsUsed,
    connectionLimit: settings.connectionLimit,
  };
}

// --- 8.3 Finish a connection -----------------------------------------------------------------------

const sameStarter = (row: SessionRow, who: Who) => (row.key_id ?? null) === who.keyId || (!!row.member_id && row.member_id === who.memberId);

async function loadSession(db: KinwallDb, linkId: string, who: Who): Promise<SessionRow> {
  const row = await db.prepare('SELECT * FROM budget_link_sessions WHERE id = ?').bind(linkId).first<SessionRow>();
  if (!row) throw new ConnectError(stored('error', 'Not found'), 404);
  if (!sameStarter(row, who)) throw new ConnectError(stored('error', 'Only the grown-up who started this can finish it.'), 403);
  return row;
}

type Outcome = { kind: 'success'; publicToken: string | null; institution: { name?: string; institution_id?: string } | null } | { kind: 'exit' } | { kind: 'waiting' };
/** What Hosted Link's sessions say. Any success wins over an exit, an exit over waiting. For a new connection a success
 * is a public token; in update mode Plaid gives no new token, so a session that finished without an exit is the success. */
function outcomeOf(sessions: LinkSession[], purpose: 'new' | 'update'): Outcome {
  let exited = false;
  for (const s of sessions) {
    const result = s.results?.item_add_results?.[0];
    const publicToken = result?.public_token ?? s.on_success?.public_token ?? null;
    if (publicToken) return { kind: 'success', publicToken, institution: result?.institution ?? null };
    if (s.exit || s.on_exit) exited = true;
    else if (s.finished_at) { if (purpose === 'update') return { kind: 'success', publicToken: null, institution: null }; exited = true; }
  }
  return exited ? { kind: 'exit' } : { kind: 'waiting' };
}

const EXITED = () => stored('message', "Your bank wasn't connected.");

/** The answer for a link that already has one (or is being finished by another request). */
async function answerFor(env: Env, row: SessionRow): Promise<CheckResponse> {
  if (row.status === 'waiting') return out('waiting');
  const saved = await readStored(env, row);
  if (row.status === 'needs_match') {
    const p = saved?.pending;
    if (!p) return out('needs_match', { connectionId: row.connection_id });
    return out('needs_match', { connectionId: p.connectionId, asks: await asksFor(env.DB, p) });
  }
  if (saved?.response) return saved.response;
  return out('exited', { message: EXITED() });
}

async function asksFor(db: KinwallDb, p: Pending): Promise<CheckResponse['asks']> {
  const ids = [...new Set(p.asks.flatMap((a) => a.candidateIds))];
  const rows = ids.length ? (await db.prepare(`SELECT id, name, mask FROM budget_accounts WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<{ id: string; name: string; mask: string | null }>()).results : [];
  return p.asks.map((a) => {
    const k = p.kept.find((x) => x.plaidAccountId === a.plaidAccountId)!;
    return {
      plaidAccountId: a.plaidAccountId, name: k.name, mask: k.mask, type: k.type,
      candidates: a.candidateIds.flatMap((id) => rows.filter((r) => r.id === id).map((r) => ({ accountId: r.id, name: r.name, mask: r.mask }))),
    };
  });
}

/** `POST /connect/{linkId}/check`: polls Plaid for the Hosted Link result and, once the sign-in finished, finishes the connection. */
export async function checkConnect(env: Env, linkId: string, who: Who, now = new Date()): Promise<CheckResponse> {
  const db = env.DB;
  let row = await loadSession(db, linkId, who);
  if (row.status !== 'waiting') return answerFor(env, row);
  if (row.result === PROCESSING) return out('waiting'); // another request is finishing it
  if (row.expires_at < now.toISOString()) {
    await db.prepare("UPDATE budget_link_sessions SET status = 'exited' WHERE id = ? AND status = 'waiting'").bind(row.id).run();
    return out('exited', { message: stored('message', 'That took too long, so the bank was not connected. Try again.') });
  }
  if (!plaidConfigured(env)) throw notSetUp();
  if (!env.ENCRYPTION_KEY) throw new EncryptionKeyMissingError();
  let outcome: Outcome;
  try {
    outcome = outcomeOf((await getLinkToken(env, await openText(env, row.link_token!, aad('budget_link_sessions', row.id, 'link_token')))).sessions, row.purpose);
  } catch (e) { return plaidDown(e); }
  if (outcome.kind === 'waiting') return out('waiting');
  if (outcome.kind === 'exit') {
    await db.prepare("UPDATE budget_link_sessions SET status = 'exited' WHERE id = ? AND status = 'waiting'").bind(row.id).run();
    return out('exited', { message: EXITED() });
  }
  // One request finishes a link: the claim is a plain UPDATE, so two polls at the same moment can't both exchange the one-time token.
  const claim = await db.batch<{ n: number }>([
    db.prepare("UPDATE budget_link_sessions SET result = ? WHERE id = ? AND status = 'waiting' AND result IS NULL").bind(PROCESSING, row.id),
    db.prepare('SELECT changes() AS n'),
  ]);
  if (!Number(claim[1].results[0]?.n)) return out('waiting');
  row = { ...row, result: PROCESSING };
  try {
    return row.purpose === 'update' ? await finishUpdate(env, row, who, now) : await finishNew(env, row, outcome, who, now);
  } catch (e) {
    try { await db.prepare('UPDATE budget_link_sessions SET result = NULL WHERE id = ? AND result = ?').bind(row.id, PROCESSING).run(); } catch { /* the original error is the one to report */ }
    throw e;
  }
}

/** The statements that save accounts: new ones are inserted, attached ones take over a disconnected account (its name,
 * history and choices stay). `guard` makes every statement a no-op unless it still holds (a second /match changes nothing). */
function accountStatements(db: KinwallDb, o: { connectionId: string; institution: string; kept: Kept[]; decisions: Map<string, string | null>; by: string | null; now: string; guard?: { sql: string; bind: unknown[] } }): KinwallStatement[] {
  const guard = o.guard?.sql ?? '1';
  const gb = o.guard?.bind ?? [];
  return o.kept.map((k) => {
    const attachTo = o.decisions.get(k.plaidAccountId);
    if (attachTo) {
      return db.prepare(`UPDATE budget_accounts SET connection_id = ?, plaid_account_id = ?, institution_name = ?, mask = ?, type = ?, subtype = ?, balance_cents = ?, available_cents = ?, balance_at = ?, version = version + 1, updated_at = ?, updated_by = ?
        WHERE id = ? AND (connection_id IS NULL OR connection_id IN (SELECT id FROM budget_connections WHERE status = 'disconnected')) AND ${guard}`)
        .bind(o.connectionId, k.plaidAccountId, o.institution, k.mask, k.type, k.subtype, k.balanceCents, k.availableCents, o.now, o.now, o.by, attachTo, ...gb);
    }
    return db.prepare(`INSERT INTO budget_accounts (id, connection_id, plaid_account_id, institution_name, name, mask, type, subtype, in_budget, balance_cents, available_cents, balance_at, sort, version, created_at, updated_at, updated_by)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort), -1) + 1 FROM budget_accounts), 1, ?, ?, ? WHERE ${guard}`)
      .bind(crypto.randomUUID(), o.connectionId, k.plaidAccountId, o.institution, k.name, k.mask, k.type, k.subtype, k.inBudget, k.balanceCents, k.availableCents, o.now, o.now, o.now, o.by, ...gb);
  });
}

async function disconnectedAccounts(db: KinwallDb): Promise<MatchOld[]> {
  return (await db.prepare(`SELECT a.id, a.institution_name AS institution, a.mask, a.type, a.subtype, a.name FROM budget_accounts a LEFT JOIN budget_connections c ON c.id = a.connection_id
    WHERE a.connection_id IS NULL OR c.status = 'disconnected' ORDER BY a.created_at, a.id`).all<MatchOld>()).results;
}

const attachedList = (auto: Decision[], old: MatchOld[]) => auto.flatMap((d) => old.filter((o) => o.id === d.accountId).map((o) => ({ accountId: o.id, name: o.name, mask: o.mask })));

/** A new connection after the exchange: the Item exists at Plaid from here, so a failure removes it and counts the slot. */
async function finishNew(env: Env, row: SessionRow, outcome: Extract<Outcome, { kind: 'success' }>, who: Who, now: Date): Promise<CheckResponse> {
  const db = env.DB;
  const at = now.toISOString();
  const cEnv = plaidEnv(env)!;
  let ex: { accessToken: string; itemId: string };
  try { ex = await exchangePublicToken(env, outcome.publicToken!); } catch (e) { return plaidDown(e); }
  const auth: ConnectionAuth = { accessToken: ex.accessToken, connectionEnv: cEnv };
  const abandon = async () => {
    await removeItem(env, auth).catch(() => undefined); // best effort: the slot is used either way
    await budgetBatch(db, [db.prepare(SLOT_BUMP), db.prepare("UPDATE budget_link_sessions SET status = 'exited', result = NULL WHERE id = ?").bind(row.id)]).catch(() => undefined);
  };
  try {
    const kept = keepAccounts(await getAccounts(env, auth));
    const institution = outcome.institution?.name?.trim() || stored('bank', 'Your bank');
    const institutionId = outcome.institution?.institution_id ?? null;

    // A bank with nothing usable, or the same bank and accounts as one already connected: remove it at Plaid at once (D12).
    const live = (await db.prepare("SELECT id, institution_id, institution_name FROM budget_connections WHERE status != 'disconnected' AND env = ?").bind(cEnv).all<{ id: string; institution_id: string | null; institution_name: string }>()).results
      .filter((c) => (c.institution_id && institutionId ? c.institution_id === institutionId : c.institution_name.toLowerCase() === institution.toLowerCase()));
    const have = live.length ? (await db.prepare(`SELECT connection_id, mask, type, subtype FROM budget_accounts WHERE connection_id IN (${live.map(() => '?').join(',')})`).bind(...live.map((c) => c.id)).all<Shape & { connection_id: string }>()).results : [];
    const twin = kept.length ? live.find((c) => isDuplicate(kept, have.filter((h) => h.connection_id === c.id))) : undefined;
    if (!kept.length || twin) {
      await removeItem(env, auth).catch((e) => console.error('budget: removing a bank at the service failed:', e instanceof PlaidError ? e.code : 'error'));
      const response = twin
        ? out('duplicate', { connectionId: twin.id, message: stored('message', "That bank is already connected, so the new connection was removed. It still used one of your bank connections, and that isn't given back.") })
        : out('exited', { message: stored('message', "We didn't find a checking, savings or credit card account there, so nothing was connected. It still used one of your bank connections.") });
      await budgetBatch(db, [
        db.prepare(SLOT_BUMP),
        db.prepare('UPDATE budget_link_sessions SET status = ?, result = ? WHERE id = ?').bind(twin ? 'finished' : 'exited', await sealJson(env, { response }, 'budget_link_sessions', row.id, 'result'), row.id),
      ]);
      return response;
    }

    const old = await disconnectedAccounts(db);
    const m = matchAccounts(kept.map((k) => ({ plaidAccountId: k.plaidAccountId, institution, mask: k.mask, type: k.type, subtype: k.subtype })), old);
    const connectionId = crypto.randomUUID();
    const waiting = m.asks.length > 0;
    const statements: KinwallStatement[] = [
      db.prepare(`INSERT INTO budget_connections (id, env, plaid_item_id, institution_id, institution_name, access_token, status, next_sync_at, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'importing', ?, ?, ?, ?)`)
        .bind(connectionId, cEnv, ex.itemId, institutionId, institution, await sealText(env, ex.accessToken, aad('budget_connections', connectionId, 'access_token')), waiting ? null : at, who.memberId, at, at),
      db.prepare(SLOT_BUMP),
    ];
    let response: CheckResponse;
    if (waiting) {
      const pending: Pending = { connectionId, kept, auto: m.auto, institution, asks: m.asks.map((a) => ({ plaidAccountId: a.plaidAccountId, candidateIds: a.candidates.map((c) => c.id) })) };
      statements.push(db.prepare("UPDATE budget_link_sessions SET status = 'needs_match', connection_id = ?, result = ? WHERE id = ?")
        .bind(connectionId, await sealJson(env, { pending }, 'budget_link_sessions', row.id, 'result'), row.id));
      await budgetBatch(db, statements);
      return out('needs_match', { connectionId, attached: attachedList(m.auto, old), asks: await asksFor(db, pending) });
    }
    statements.push(...accountStatements(db, { connectionId, institution, kept, decisions: new Map(m.auto.map((d) => [d.plaidAccountId, d.accountId])), by: who.memberId, now: at }));
    response = out('finished', { connectionId, attached: attachedList(m.auto, old) });
    statements.push(db.prepare("UPDATE budget_link_sessions SET status = 'finished', connection_id = ?, result = ? WHERE id = ?")
      .bind(connectionId, await sealJson(env, { response }, 'budget_link_sessions', row.id, 'result'), row.id));
    await budgetBatch(db, statements);
    return response;
  } catch (e) {
    await abandon();
    return plaidDown(e);
  }
}

/** Reconnect finished (R4.3): the same connection, accounts and saved cursor; no slot is used. New accounts are matched as for a new bank. */
async function finishUpdate(env: Env, row: SessionRow, who: Who, now: Date): Promise<CheckResponse> {
  const db = env.DB;
  const at = now.toISOString();
  const c = row.connection_id ? await db.prepare('SELECT id, env, institution_name, status, access_token FROM budget_connections WHERE id = ?').bind(row.connection_id).first<ConnRow>() : null;
  if (!c || c.status === 'disconnected' || !c.access_token) throw new ConnectError(stored('error', 'This bank was disconnected. Connect it again as a new bank connection.'), 400);
  let list: PlaidAccount[];
  try {
    list = await getAccounts(env, { accessToken: await openText(env, c.access_token, aad('budget_connections', c.id, 'access_token')), connectionEnv: c.env });
  } catch (e) { return plaidDown(e); }
  const known = new Set((await db.prepare('SELECT plaid_account_id FROM budget_accounts WHERE connection_id = ?').bind(c.id).all<{ plaid_account_id: string }>()).results.map((r) => r.plaid_account_id));
  const kept = keepAccounts(list).filter((k) => !known.has(k.plaidAccountId));
  const old = kept.length ? await disconnectedAccounts(db) : [];
  const m = matchAccounts(kept.map((k) => ({ plaidAccountId: k.plaidAccountId, institution: c.institution_name, mask: k.mask, type: k.type, subtype: k.subtype })), old);
  const waiting = m.asks.length > 0;
  // The sign-in is repaired either way. While accounts wait for a choice nothing imports (next_sync_at stays empty).
  const statements: KinwallStatement[] = [
    db.prepare("UPDATE budget_connections SET status = 'ok', status_code = NULL, failures = 0, expires_soon = 0, claimed_until = NULL, next_sync_at = ?, updated_at = ? WHERE id = ?").bind(waiting ? null : at, at, c.id),
  ];
  if (waiting) {
    const pending: Pending = { connectionId: c.id, kept, auto: m.auto, institution: c.institution_name, asks: m.asks.map((a) => ({ plaidAccountId: a.plaidAccountId, candidateIds: a.candidates.map((x) => x.id) })) };
    statements.push(db.prepare("UPDATE budget_link_sessions SET status = 'needs_match', result = ? WHERE id = ?").bind(await sealJson(env, { pending }, 'budget_link_sessions', row.id, 'result'), row.id));
    await budgetBatch(db, statements);
    return out('needs_match', { connectionId: c.id, attached: attachedList(m.auto, old), asks: await asksFor(db, pending) });
  }
  statements.push(...accountStatements(db, { connectionId: c.id, institution: c.institution_name, kept, decisions: new Map(m.auto.map((d) => [d.plaidAccountId, d.accountId])), by: who.memberId, now: at }));
  const response = out('finished', { connectionId: c.id, attached: attachedList(m.auto, old) });
  statements.push(db.prepare("UPDATE budget_link_sessions SET status = 'finished', result = ? WHERE id = ?").bind(await sealJson(env, { response }, 'budget_link_sessions', row.id, 'result'), row.id));
  await budgetBatch(db, statements);
  return response;
}

// --- 8.5 Confirm uncertain matches -----------------------------------------------------------------

/** `POST /connect/{linkId}/match`: the grown-up's choices ("Same account as [name] ••1234", or "A new account"). Every question
 * must be answered, once, with one of its own candidates; then the accounts are saved and importing can start. */
export async function confirmMatches(env: Env, linkId: string, who: Who, pairs: Decision[], now = new Date()): Promise<CheckResponse> {
  const db = env.DB;
  const row = await loadSession(db, linkId, who);
  if (row.status !== 'needs_match') {
    if (row.status === 'finished') return answerFor(env, row); // sent twice: the first one counted
    throw new ConnectError(stored('error', 'There is nothing to match here.'), 400);
  }
  const saved = await readStored(env, row);
  const p = saved?.pending;
  if (!p) throw new ConnectError(stored('error', 'There is nothing to match here.'), 400);
  const wrong = () => new ConnectError(stored('error', 'Choose an account, or "A new account", for every bank account listed.'), 400);
  if (pairs.length !== p.asks.length || new Set(pairs.map((x) => x.plaidAccountId)).size !== pairs.length) throw wrong();
  const chosen = new Set<string>();
  for (const pair of pairs) {
    const ask = p.asks.find((a) => a.plaidAccountId === pair.plaidAccountId);
    if (!ask) throw wrong();
    if (pair.accountId !== null) {
      if (!ask.candidateIds.includes(pair.accountId) || chosen.has(pair.accountId)) throw wrong();
      chosen.add(pair.accountId);
    }
  }
  const at = now.toISOString();
  const decisions = new Map<string, string | null>([...p.auto, ...pairs].map((d) => [d.plaidAccountId, d.accountId]));
  const guard = { sql: "EXISTS (SELECT 1 FROM budget_link_sessions WHERE id = ? AND status = 'needs_match')", bind: [row.id] };
  const names = new Map((await db.prepare(`SELECT id, name, mask FROM budget_accounts WHERE id IN (${[...decisions.values()].filter((x): x is string => !!x).map(() => '?').join(',') || "''"})`)
    .bind(...[...decisions.values()].filter((x): x is string => !!x)).all<{ id: string; name: string; mask: string | null }>()).results.map((r) => [r.id, r]));
  const attached = [...decisions.values()].flatMap((id) => (id && names.get(id) ? [{ accountId: id, name: names.get(id)!.name, mask: names.get(id)!.mask }] : []));
  const response = out('finished', { connectionId: p.connectionId, attached });
  await budgetBatch(db, [
    ...accountStatements(db, { connectionId: p.connectionId, institution: p.institution, kept: p.kept, decisions, by: who.memberId, now: at, guard }),
    db.prepare(`UPDATE budget_connections SET next_sync_at = ?, updated_at = ? WHERE id = ? AND ${guard.sql}`).bind(at, at, p.connectionId, ...guard.bind),
    db.prepare("UPDATE budget_link_sessions SET status = 'finished', result = ? WHERE id = ? AND status = 'needs_match'").bind(await sealJson(env, { response }, 'budget_link_sessions', row.id, 'result'), row.id),
  ]);
  const after = await db.prepare('SELECT * FROM budget_link_sessions WHERE id = ?').bind(row.id).first<SessionRow>();
  return after && after.status === 'finished' ? answerFor(env, after) : response;
}
