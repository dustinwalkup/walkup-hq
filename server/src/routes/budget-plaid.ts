// Bank connections over the API (tasks 8.1 to 8.6): connect, check, match, the connection list and account edits.
// The guard (routes/budget.ts) runs before every handler here; none of them checks access itself. Every write is one
// budgetBatch or updateVersioned, none emits an event, and none logs a body or a token. The logic is in budget/connect.ts.
// Task 9 adds refresh, disconnect, unlink and Plaid's webhook beside these (budget/sync.ts, disconnect.ts, unlink.ts, webhook-verify.ts).
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { createRouter } from '../router.ts';
import { ErrorSchema } from '../schemas.ts';
import { requestKey } from '../auth.ts';
import type { Env } from '../env.ts';
import { stored } from '../i18n.ts';
import { budgetActor } from '../budget/actor.ts';
import { conflictBody, updateVersioned } from '../budget/db.ts';
import { ConnectError, accountDto, checkConnect, confirmMatches, listConnections, startConnect, type Who } from '../budget/connect.ts';
import { disconnectConnection } from '../budget/disconnect.ts';
import { RefreshWaitError, refreshConnection } from '../budget/sync.ts';
import { dtoFor, BudgetInputError } from '../budget/transactions.ts';
import { unlinkTransaction } from '../budget/unlink.ts';
import { applyWebhook, verifyWebhook } from '../budget/webhook-verify.ts';
import { checkRate } from '../ratelimit.ts';
import {
  AccountPatchSchema, AccountSchema, BudgetConflictSchema, BudgetLockedSchema, CheckResponseSchema, ConnectInputSchema, ConnectResponseSchema, ConnectionsResponseSchema, DisconnectQuerySchema,
  DisconnectResponseSchema, MatchInputSchema, RefreshResponseSchema, RefreshTooSoonSchema, UnlinkResponseSchema, WebhookAckSchema,
} from '../budget/types.ts';

export const budgetPlaidRoutes = createRouter();

/** The answers the guard can give, repeated here so routes/budget.ts and this file don't import each other. */
const guarded = {
  401: { description: 'A Budget session is needed on this device (`locked: true`)', content: { 'application/json': { schema: BudgetLockedSchema } } },
  403: { description: "Budget isn't open to this device, or the link was started by someone else", content: { 'application/json': { schema: ErrorSchema } } },
  404: { description: 'Budget is turned off in Settings, or the item does not exist', content: { 'application/json': { schema: ErrorSchema } } },
};
const errBody = { content: { 'application/json': { schema: ErrorSchema } } };
const conflict = { description: 'Someone saved first: the current row and who changed it', content: { 'application/json': { schema: BudgetConflictSchema } } };
const json = <T extends z.ZodType>(schema: T, description = 'ok') => ({ description, content: { 'application/json': { schema } } });
const security = [{ Bearer: [] }];
const IdParam = z.object({ id: z.string().min(1) });
const LinkParam = z.object({ linkId: z.string().min(1) });

async function who(c: Context<{ Bindings: Env }>): Promise<Who> {
  return { keyId: (await requestKey(c))?.id ?? null, memberId: await budgetActor(c) };
}

/** Runs `fn`; a refusal becomes its plain message and status. Anything else is a real error (the host's handler answers it). */
async function refusing<T>(c: Context<{ Bindings: Env }>, fn: () => Promise<T>): Promise<{ ok: T } | { res: Response }> {
  try {
    return { ok: await fn() };
  } catch (e) {
    if (e instanceof ConnectError) return { res: c.json({ error: e.message }, e.status) };
    throw e;
  }
}

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'get', path: '/api/budget/connections', tags: ['Budget'], security,
    summary: 'The connected banks, their accounts, and how many bank connections are used',
    description: "Each bank with its status (`importing`, `ok`, `needs_login`, `revoked`, `trouble`, `disconnected`), who added it, and its accounts with names and last 4 digits. Shown before Plaid opens, so a grown-up can recognize a bank that is already connected and use Reconnect instead. Never holds the access token, Plaid's ids or cursors. `matchLinkId` is set while new accounts wait for a choice (`POST /connect/{linkId}/match`).",
    responses: { 200: json(ConnectionsResponseSchema), ...guarded },
  }),
  async (c) => c.json(await listConnections(c.env), 200),
);

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/connect', tags: ['Budget'], security,
    summary: "Start connecting a bank (Plaid's Hosted Link), or reconnect one that needs signing in again",
    description: "Answers with `url`, Plaid's Hosted Link page: open it in the system browser, never inside the app's WebView (banks like Chase and Wells Fargo sign in through their own app or site). The link token stays on the server. Then poll `POST /connect/{linkId}/check`. With `connectionId` it reconnects that bank (update mode): no connection is used up. Read-only access to transactions only. Refused when every bank connection is used (409), when Plaid has no keys here (503), without `ENCRYPTION_KEY` (500), and past 10 tries a minute (429). `slotsLeft` is set when 2 or fewer are left.",
    request: { body: { content: { 'application/json': { schema: ConnectInputSchema } }, required: false } },
    responses: {
      200: json(ConnectResponseSchema), 400: { description: 'That bank was disconnected', ...errBody }, 409: { description: 'All bank connections are used, or the bank was connected with other Plaid keys', ...errBody },
      429: { description: 'Too many tries', ...errBody }, 502: { description: "Plaid couldn't be reached", ...errBody }, 503: { description: "Plaid isn't set up on this server", ...errBody }, ...guarded,
    },
  }),
  async (c) => {
    const body = c.req.valid('json');
    const r = await refusing(c, async () => startConnect(c.env, await who(c), body?.connectionId));
    return 'res' in r ? (r.res as never) : c.json(r.ok, 200);
  },
);

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/connect/{linkId}/check', tags: ['Budget'], security,
    summary: 'Check whether the bank sign-in finished, and finish the connection',
    description: "Poll this while the grown-up signs in. `waiting`: not finished. `exited`: they left, nothing was saved (\"Your bank wasn't connected.\"). `finished`: the token was exchanged and sealed, the connection and its accounts saved (checking, savings and credit card accounts only; checking and credit count in the budget, savings doesn't), and importing starts. `duplicate`: the same bank and accounts were already connected, so the new connection was removed; it still used a connection. `needs_match`: new accounts look like disconnected ones, answer `asks` with `POST /connect/{linkId}/match`; nothing imports until then. Only the key or grown-up that started the link may check it (403).",
    request: { params: LinkParam },
    responses: { 200: json(CheckResponseSchema), 502: { description: "Plaid couldn't be reached", ...errBody }, 503: { description: "Plaid isn't set up on this server", ...errBody }, ...guarded },
  }),
  async (c) => {
    const { linkId } = c.req.valid('param');
    const r = await refusing(c, async () => checkConnect(c.env, linkId, await who(c)));
    return 'res' in r ? (r.res as never) : c.json(r.ok, 200);
  },
);

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/connect/{linkId}/match', tags: ['Budget'], security,
    summary: 'Answer which disconnected account each new account is, or that it is a new one',
    description: 'One `pair` for every question in `asks`: `accountId` is one of its candidates ("Same account as [name] ••1234"), or null for "A new account". Then the accounts are saved and importing starts. Sending it again changes nothing.',
    request: { params: LinkParam, body: { content: { 'application/json': { schema: MatchInputSchema } }, required: true } },
    responses: { 200: json(CheckResponseSchema), 400: { description: 'A question is unanswered, or an answer is not one of its choices', ...errBody }, ...guarded },
  }),
  async (c) => {
    const { linkId } = c.req.valid('param');
    const { pairs } = c.req.valid('json');
    const r = await refusing(c, async () => confirmMatches(c.env, linkId, await who(c), pairs));
    return 'res' in r ? (r.res as never) : c.json(r.ok, 200);
  },
);

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'patch', path: '/api/budget/accounts/{id}', tags: ['Budget'], security,
    summary: 'Rename an account, or switch whether it is a budget account',
    description: 'Checked against `version`: a stale one answers 409 with the current account and who changed it.',
    request: { params: IdParam, body: { content: { 'application/json': { schema: AccountPatchSchema } }, required: true } },
    responses: { 200: json(AccountSchema), 400: { description: 'Nothing to change', ...errBody }, 409: conflict, ...guarded },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const p = c.req.valid('json');
    const set: Record<string, string | number> = {};
    if (p.name !== undefined) set.name = p.name;
    if (p.inBudget !== undefined) set.in_budget = p.inBudget ? 1 : 0;
    if (!Object.keys(set).length) return c.json({ error: stored('error', 'Nothing to change.') }, 400);
    const r = await updateVersioned(c.env.DB, { table: 'budget_accounts', where: { id }, version: p.version, set, updatedBy: await budgetActor(c) });
    if (r.ok) return c.json(accountDto(r.row), 200);
    return r.missing ? c.json({ error: stored('error', 'Not found') }, 404) : c.json(conflictBody(r), 409);
  },
);

// --- Refresh, disconnect, unlink (tasks 9.5, 9.7, 9.8) --------------------------------------------------------------

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/connections/{id}/refresh', tags: ['Budget'], security,
    summary: 'Check a bank now',
    description: "Runs one import page right away, within the request. Allowed once per bank every 15 minutes: a second try answers 429 with `lastSyncedAt` (when it was last checked) and `availableAt` (when Refresh works again). Refused (409) while the bank needs signing in again (use Reconnect), its access was removed (disconnect it), or its accounts still wait to be matched, 400 for a disconnected bank, and rate-limited. `checked` is false when the bank couldn't be reached just now; the bank's status then says what is wrong. `importing` is true while more is still to come.",
    request: { params: IdParam },
    responses: {
      200: json(RefreshResponseSchema), 400: { description: 'That bank was disconnected', ...errBody }, 409: { description: 'The bank needs signing in again, or its accounts need matching first', ...errBody },
      429: { description: 'Checked too recently, or too many tries', content: { 'application/json': { schema: RefreshTooSoonSchema.partial({ lastSyncedAt: true, availableAt: true }) } } },
      503: { description: "Plaid isn't set up on this server", ...errBody }, ...guarded,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    try {
      const r = await refreshConnection(c.env, id);
      return c.json({ ...r, status: r.status as z.infer<typeof RefreshResponseSchema>['status'] }, 200);
    } catch (e) {
      if (e instanceof RefreshWaitError) return c.json({ error: e.message, lastSyncedAt: e.lastSyncedAt, availableAt: e.availableAt }, 429);
      if (e instanceof ConnectError) return c.json({ error: e.message }, e.status) as never;
      throw e;
    }
  },
);

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'delete', path: '/api/budget/connections/{id}', tags: ['Budget'], security,
    summary: 'Disconnect a bank',
    description: "Removes the bank at Plaid and wipes its access token here; importing stops. Its transactions stay as history from a disconnected bank, unless `deleteTransactions=true` (the plan, categories and rules stay). If Plaid's removal fails the token is wiped anyway and `bankMayStillList` is true. The bank connection still counts as used: Plaid's Trial counts removed banks too. Safe to repeat.",
    request: { params: IdParam, query: DisconnectQuerySchema },
    responses: { 200: json(DisconnectResponseSchema), ...guarded },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { deleteTransactions } = c.req.valid('query');
    const r = await refusing(c, () => disconnectConnection(c.env, id, deleteTransactions === 'true'));
    return 'res' in r ? (r.res as never) : c.json(r.ok, 200);
  },
);

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/transactions/{id}/unlink', tags: ['Budget'], security,
    summary: 'Undo a transfer or card payment match',
    description: "Both sides leave \"Transfer\" / \"Card payment\" and go back to Uncategorized, and the importer doesn't match them again by itself. A side someone sorted into a category since keeps that choice and only loses the link. Answers with both transactions.",
    request: { params: IdParam },
    responses: { 200: json(UnlinkResponseSchema), 400: { description: "The transaction isn't matched with another one", ...errBody }, ...guarded },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    try {
      const ids = await unlinkTransaction(c.env.DB, id, await budgetActor(c));
      const rows = await Promise.all(ids.map((x) => dtoFor(c.env, x)));
      return c.json({ transactions: rows.filter((r): r is NonNullable<typeof r> => !!r) }, 200);
    } catch (e) {
      if (e instanceof BudgetInputError) return c.json({ error: e.message }, e.status as 400) as never;
      throw e;
    }
  },
);

// --- Plaid's webhook (task 9.6) ----------------------------------------------------------------------------------

const WEBHOOK_TRIES = 60; // per minute, for the whole family (R18.6)

budgetPlaidRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/plaid/webhook', tags: ['Budget'], security: [],
    summary: "Plaid's webhook (called by Plaid, not by the app)",
    description: "Public: Plaid isn't a family key. The `Plaid-Verification` header is a signed token (ES256, at most 5 minutes old, carrying the SHA-256 of the raw body) checked against Plaid's published key. A valid webhook only marks a bank due for its next check or updates its status; anything in the body, above all transaction data, is never used. A webhook that fails any check is ignored and still answered 200. Rate-limited (429).",
    responses: { 200: json(WebhookAckSchema, 'Received (or ignored)'), 429: { description: 'Too many webhooks in a minute', ...errBody }, 404: guarded[404] },
  }),
  async (c) => {
    if (!(await checkRate(c.env.DB, 'budget-webhook', WEBHOOK_TRIES, 60_000))) return c.json({ error: stored('error', 'Too many tries. Wait a minute and try again.') }, 429) as never;
    const raw = await c.req.text(); // read before anything parses it: the signature covers these exact bytes
    try {
      const verdict = await verifyWebhook(c.env, c.req.header('Plaid-Verification'), raw);
      if (verdict.ok) await applyWebhook(c.env, raw);
      else console.warn(`budget: webhook ignored (${verdict.reason})`); // the reason only, never the body or the token
    } catch (e) {
      console.error('budget: webhook failed:', e instanceof Error ? e.name : 'error');
    }
    return c.json({ received: true as const }, 200);
  },
);
