// The Budget guard: who may open /api/budget/* and how (design, "Authorization matrix", R2 / R2A).
// `budgetAccess()` is the whole rule set as a pure function; `budgetGuard` gathers its inputs for a
// request and applies the answer. Never logs a request or response body.
import type { Context, Next } from 'hono';
import { isConnectedApp, ownDevice, requestKey, type ResolvedKey } from '../auth.ts';
import type { Env } from '../env.ts';
import { readFeatures } from '../routes/settings.ts';
import { checkBudgetSession, SESSION_HEADER } from './session.ts';
import type { BudgetAccess, BudgetLocked } from './types.ts';

/** What the decision looks at, gathered from the request by `budgetGuard`. */
export type AccessInput = {
  key: ResolvedKey | null;
  /** An MCP call, or an OAuth sign-in that isn't Kinwall's own app (auth.ts isConnectedApp). */
  connectedApp: boolean;
  /** The key's owner is a current grown-up (auth.ts ownDevice). Ignored for display keys: the owner alone never grants anything. */
  ownerIsGrownUp: boolean;
};
export type AccessDecision = { access: BudgetAccess; /** Show "Set whose device this is to open Budget directly" (D4, risk 7). */ setOwnerHint: boolean };

const decide = (access: BudgetAccess, setOwnerHint = false): AccessDecision => ({ access, setOwnerHint });

/** The authorization matrix. Checked in this order, so a connected app is refused whatever key it holds. */
export function budgetAccess({ key, connectedApp, ownerIsGrownUp }: AccessInput): AccessDecision {
  if (!key || connectedApp || key.media) return decide('denied');
  // A credential that isn't a stored key: the setup key (ADMIN_API_KEY) is the family's; a photo download link is not.
  if (!key.id) return decide(key.name === 'ADMIN_API_KEY' ? 'direct' : 'denied');
  if (key.scope === 'admin') {
    if (ownerIsGrownUp) return decide('direct'); // full access and a grown-up's own device, both checked on every request
    if (key.kind === 'api') return decide('denied'); // an automation key never opens a session
    return decide('session-required', !key.owner || key.owner === 'shared');
  }
  // A display key is decided by its kind; whose it is never grants access (D4).
  if (key.deviceKind === 'wall') return decide('session-required');
  if (!key.deviceKind && (!key.owner || key.owner === 'shared')) return decide('session-required'); // older wall screens
  return decide('denied'); // kid, grownup (an everyday device), widgets
}

/** This request's access, with the inputs read from the request. */
export async function accessFor(c: Context<{ Bindings: Env }>): Promise<AccessDecision> {
  const key = await requestKey(c);
  return budgetAccess({ key, connectedApp: await isConnectedApp(c), ownerIsGrownUp: key?.scope === 'admin' ? (await ownDevice(c)) !== null : false });
}

/** Whether this request carries a live Budget session bound to this key (`X-Budget-Session`,
 * looked up by its hash in budget_sessions; budget/session.ts has the rules). */
export async function budgetSessionOk(c: Context<{ Bindings: Env }>, keyId: string | undefined): Promise<boolean> {
  const token = c.req.header(SESSION_HEADER);
  return !!token && !!keyId && (await checkBudgetSession(c.env.DB, token, keyId)) !== null;
}

/** The routes that open or end a session: a shared device has no session yet when it calls them, so
 * the session check can't apply. A `denied` caller is still refused. */
const OPENS_SESSION = (c: Context) => /^\/api\/budget\/session(\/|$)/.test(c.req.path);

/** Routes any signed-in key may call: they exist to say what the key may do. */
const ANSWERS_EVERYONE = (c: Context) => c.req.method === 'GET' && c.req.path === '/api/budget/access';

/** Plaid's webhook: public (auth.ts PUBLIC_PATH), because Plaid isn't a family key. Its own checks decide what it may do
 * (budget/webhook-verify.ts): a valid one only marks a connection due or updates its status. Nothing else under
 * /api/budget is exempt. */
const PLAID_WEBHOOK = (c: Context) => c.req.method === 'POST' && c.req.path === '/api/budget/plaid/webhook';

/** "Delete all budget data" works while Budget is off (R16.4); the rest of the matrix still applies to it. */
const DELETE_ALL = (c: Context) => c.req.method === 'DELETE' && c.req.path === '/api/budget';

export const LOCKED: BudgetLocked = { error: 'Sign in to open Budget', locked: true };

/** On every /api/budget/* route: 404 while the switch is off (R1.3), then the matrix. A `denied`
 * caller gets 403 and never reaches a handler; `session-required` without a live session gets
 * 401 `{ locked: true }` so the screen clears itself (R2A.8). */
export async function budgetGuard(c: Context<{ Bindings: Env }>, next: Next) {
  if (!DELETE_ALL(c) && !(await readFeatures(c.env.DB)).budget) return c.json({ error: 'Not found' }, 404);
  if (ANSWERS_EVERYONE(c) || PLAID_WEBHOOK(c)) return next();
  const { access } = await accessFor(c);
  if (access === 'denied') return c.json({ error: "Budget isn't open to this device" }, 403);
  if (access === 'session-required' && !OPENS_SESSION(c) && !(await budgetSessionOk(c, (await requestKey(c))?.id))) return c.json(LOCKED, 401);
  return next();
}
