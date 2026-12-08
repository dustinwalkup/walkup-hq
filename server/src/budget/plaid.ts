// The Plaid client (design D1, D7, "Plaid" rows of the platform table): Plaid's REST API through plain
// `fetch`, no SDK, so it runs the same on Workers and Node. The rules it keeps:
// - Plaid's hosts are fixed constants chosen by PLAID_ENV; nothing a person types ever becomes a URL
//   (SSRF), and an unknown PLAID_ENV counts as "not set up" (R18.8).
// - Every call that uses a stored access token says which environment that connection was made in,
//   and a mismatch is refused before any request (R18.9).
// - The client ID and secret travel in headers, never in a body, and appear in no error and no log.
// - A failed call throws `PlaidError { code, type, status }` and nothing else: no response text, no
//   token, no Plaid message (R17.5). It never logs.
// - A call that takes longer than 15 s ends as a temporary failure (R19.6).
// Task 9's importer (sync.ts) calls `syncTransactions`; connect.ts calls the rest.
import type { Env } from '../env.ts';

export type PlaidEnvName = 'sandbox' | 'production';
const HOSTS: Record<PlaidEnvName, string> = { sandbox: 'https://sandbox.plaid.com', production: 'https://production.plaid.com' };
export const PLAID_TIMEOUT_MS = 15_000;

/** What a failed Plaid call carries: Plaid's error code and type (plain upper-case words) and the HTTP
 * status (0 for a timeout or a network failure). Local refusals use codes of their own:
 * `NOT_CONFIGURED`, `ENVIRONMENT_MISMATCH`, `TIMEOUT`, `NETWORK_ERROR`, `BAD_RESPONSE`, `UNKNOWN`. */
export class PlaidError extends Error {
  readonly code: string;
  readonly type: string;
  readonly status: number;
  constructor(code: string, type: string, status: number) {
    super(`plaid_error:${code}`); // a code for logs, never text from Plaid
    this.name = 'PlaidError';
    this.code = code;
    this.type = type;
    this.status = status;
  }
}

type PlaidEnvVars = Pick<Env, 'PLAID_CLIENT_ID' | 'PLAID_SECRET' | 'PLAID_ENV'>;

/** `sandbox` (the default) or `production`; null for anything else. */
export function plaidEnv(env: Pick<Env, 'PLAID_ENV'>): PlaidEnvName | null {
  const v = (env.PLAID_ENV ?? '').trim().toLowerCase() || 'sandbox';
  return v === 'sandbox' || v === 'production' ? v : null;
}
/** Plaid's host for an environment (the only two hosts Budget ever calls). */
export const plaidHost = (name: PlaidEnvName): string => HOSTS[name];
/** Whether this server can talk to Plaid: both credentials and a known environment (R3.12). */
export const plaidConfigured = (env: PlaidEnvVars): boolean => !!(env.PLAID_CLIENT_ID && env.PLAID_SECRET && plaidEnv(env));

/** Whether Plaid is sent a webhook URL: on when PUBLIC_URL is https and isn't this machine, unless
 * BUDGET_WEBHOOKS says `1` or `0` (R19.3). */
export function webhooksOn(env: Pick<Env, 'PUBLIC_URL' | 'BUDGET_WEBHOOKS'>): boolean {
  const set = (env.BUDGET_WEBHOOKS ?? '').trim().toLowerCase();
  if (['1', 'true', 'on'].includes(set)) return true;
  if (['0', 'false', 'off'].includes(set)) return false;
  try {
    const u = new URL(env.PUBLIC_URL ?? '');
    return u.protocol === 'https:' && !/^(localhost|127\.|\[?::1\]?$|0\.0\.0\.0)/.test(u.hostname) && !u.hostname.endsWith('.localhost');
  } catch { return false; }
}

/** Transactions per import page: BUDGET_SYNC_PAGE_SIZE, 50 by default (Node sets 250), at most 500 (Plaid's cap). */
export function budgetPageSize(env: Pick<Env, 'BUDGET_SYNC_PAGE_SIZE'>): number {
  const n = Number(env.BUDGET_SYNC_PAGE_SIZE);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 500) : 50;
}

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const PATH = /^\/[a-z_/]+$/;

async function call<T>(env: PlaidEnvVars, path: string, body: Record<string, unknown>): Promise<T> {
  const name = plaidEnv(env);
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET || !name) throw new PlaidError('NOT_CONFIGURED', 'LOCAL', 0);
  if (!PATH.test(path)) throw new Error('plaid: not a plain path');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PLAID_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${HOSTS[name]}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'PLAID-CLIENT-ID': env.PLAID_CLIENT_ID, 'PLAID-SECRET': env.PLAID_SECRET },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    text = await res.text();
  } catch (e) {
    // The original error's text is dropped: it can name a host or a socket, and has no use for a person.
    if (controller.signal.aborted || (e instanceof Error && e.name === 'AbortError')) throw new PlaidError('TIMEOUT', 'NETWORK_ERROR', 0);
    throw new PlaidError('NETWORK_ERROR', 'NETWORK_ERROR', 0);
  } finally {
    clearTimeout(timer);
  }
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch { /* not JSON: handled below */ }
  if (!res.ok) {
    const code = typeof json?.error_code === 'string' && CODE.test(json.error_code) ? json.error_code : 'UNKNOWN';
    const type = typeof json?.error_type === 'string' && CODE.test(json.error_type) ? json.error_type : 'UNKNOWN';
    throw new PlaidError(code, type, res.status);
  }
  if (!json) throw new PlaidError('BAD_RESPONSE', 'UNKNOWN', res.status);
  return json as T;
}

/** A stored access token with the environment its connection was made in (R18.9). */
export type ConnectionAuth = { accessToken: string; connectionEnv: string };
function sameEnv(env: PlaidEnvVars, connectionEnv: string): void {
  if (plaidEnv(env) !== connectionEnv) throw new PlaidError('ENVIRONMENT_MISMATCH', 'LOCAL', 0);
}

const asString = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const bad = () => new PlaidError('BAD_RESPONSE', 'UNKNOWN', 200);

// --- Hosted Link ---------------------------------------------------------------------------------

export type LinkTokenParams = {
  /** The random `budgetPlaidUserId`, never a member's id, name or email (implementation notes 11). */
  clientUserId: string;
  /** Days of history to ask for (D20); fixed when the link is made and can't change later. New connections only. */
  daysRequested?: number;
  /** Sent only when BUDGET_WEBHOOKS is on. */
  webhook?: string;
  /** Update mode (Reconnect): the Item's own token, so the same connection is repaired. */
  update?: ConnectionAuth;
};

/** `/link/token/create` with `hosted_link: {}` (D1): read-only transactions, US banks. Returns the link
 * token (kept on the server, sealed) and the URL the grown-up opens in the system browser. */
export async function createLinkToken(env: PlaidEnvVars, p: LinkTokenParams): Promise<{ linkToken: string; hostedLinkUrl: string }> {
  const body: Record<string, unknown> = { client_name: 'Kinwall', language: 'en', country_codes: ['US'], user: { client_user_id: p.clientUserId } };
  if (p.update) {
    sameEnv(env, p.update.connectionEnv);
    body.access_token = p.update.accessToken;
  } else {
    body.products = ['transactions']; // read-only: no product that can move money (R3.2)
    body.transactions = { days_requested: p.daysRequested };
  }
  body.hosted_link = {};
  if (p.webhook) body.webhook = p.webhook;
  const r = await call<Record<string, unknown>>(env, '/link/token/create', body);
  const linkToken = asString(r.link_token);
  const hostedLinkUrl = asString(r.hosted_link_url);
  if (!linkToken || !hostedLinkUrl) throw bad();
  return { linkToken, hostedLinkUrl };
}

export type LinkSession = {
  finished_at?: string | null;
  on_success?: { public_token?: string } | null;
  on_exit?: unknown;
  exit?: unknown;
  results?: { item_add_results?: { public_token?: string; institution?: { name?: string; institution_id?: string } | null }[] } | null;
};
/** `/link/token/get`: what happened in the Hosted Link sessions of a link token (D1). */
export async function getLinkToken(env: PlaidEnvVars, linkToken: string): Promise<{ sessions: LinkSession[] }> {
  const r = await call<{ link_sessions?: unknown }>(env, '/link/token/get', { link_token: linkToken });
  if (r.link_sessions !== undefined && !Array.isArray(r.link_sessions)) throw bad();
  return { sessions: (r.link_sessions ?? []) as LinkSession[] };
}

/** `/item/public_token/exchange`: the one-time public token for the access token and Item id. */
export async function exchangePublicToken(env: PlaidEnvVars, publicToken: string): Promise<{ accessToken: string; itemId: string }> {
  const r = await call<Record<string, unknown>>(env, '/item/public_token/exchange', { public_token: publicToken });
  const accessToken = asString(r.access_token);
  const itemId = asString(r.item_id);
  if (!accessToken || !itemId) throw bad();
  return { accessToken, itemId };
}

// --- Accounts and transactions -------------------------------------------------------------------

export type PlaidAccount = {
  account_id: string;
  name?: string | null;
  official_name?: string | null;
  mask?: string | null;
  type?: string | null;
  subtype?: string | null;
  balances?: { current?: number | null; available?: number | null; iso_currency_code?: string | null } | null;
};
/** `/accounts/get`: the Item's accounts with their balances (dollars, Plaid's sign). */
export async function getAccounts(env: PlaidEnvVars, auth: ConnectionAuth): Promise<PlaidAccount[]> {
  sameEnv(env, auth.connectionEnv);
  const r = await call<{ accounts?: unknown }>(env, '/accounts/get', { access_token: auth.accessToken });
  if (!Array.isArray(r.accounts) || r.accounts.some((a) => typeof a?.account_id !== 'string')) throw bad();
  return r.accounts as PlaidAccount[];
}

export type PlaidTransaction = {
  transaction_id: string;
  account_id: string;
  /** Dollars as a float; convert once with `Math.round(Number(amount) * 100)`. Positive = money out. */
  amount: number;
  date: string;
  authorized_date?: string | null;
  pending: boolean;
  pending_transaction_id?: string | null;
  name?: string | null;
  merchant_name?: string | null;
  iso_currency_code?: string | null;
  personal_finance_category?: { primary?: string | null; detailed?: string | null } | null;
};
export type SyncPage = {
  added: PlaidTransaction[];
  modified: PlaidTransaction[];
  removed: { transaction_id: string }[];
  next_cursor: string;
  has_more: boolean;
  accounts?: PlaidAccount[];
};
/** `/transactions/sync`, one page. `cursor` null starts from the beginning. */
export async function syncTransactions(env: PlaidEnvVars, p: ConnectionAuth & { cursor: string | null; count: number }): Promise<SyncPage> {
  sameEnv(env, p.connectionEnv);
  const body: Record<string, unknown> = { access_token: p.accessToken, count: p.count };
  if (p.cursor) body.cursor = p.cursor;
  const r = await call<Partial<SyncPage>>(env, '/transactions/sync', body);
  if (!Array.isArray(r.added) || !Array.isArray(r.modified) || !Array.isArray(r.removed) || typeof r.next_cursor !== 'string' || typeof r.has_more !== 'boolean') throw bad();
  return r as SyncPage;
}

/** `/item/remove`: ends the Item at Plaid. Best effort for callers (R4.7). */
export async function removeItem(env: PlaidEnvVars, auth: ConnectionAuth): Promise<void> {
  sameEnv(env, auth.connectionEnv);
  await call(env, '/item/remove', { access_token: auth.accessToken });
}

// --- Webhook verification (Task 9.6) -------------------------------------------------------------

export type PlaidJwk = { kid?: string; alg?: string; kty: string; crv: string; x: string; y: string; use?: string; created_at?: number; expired_at?: number | null };
/** `/webhook_verification_key/get`: the public key for a webhook's `kid`. */
export async function getWebhookKey(env: PlaidEnvVars, kid: string): Promise<PlaidJwk & { kid: string }> {
  const r = await call<{ key?: PlaidJwk }>(env, '/webhook_verification_key/get', { key_id: kid });
  if (!r.key || typeof r.key.x !== 'string' || typeof r.key.y !== 'string') throw bad();
  return { ...r.key, kid };
}
