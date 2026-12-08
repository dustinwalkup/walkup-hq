// Who made a Budget change, for "Added by" and `updated_by` (R2.10, CC-04). On a grown-up's own device
// that is the owner (auth.ts actorOf); on a shared device it is the grown-up who opened the Budget
// session with their passkey (budget_sessions.member_id). A PIN session names nobody: null.
import type { Context } from 'hono';
import { actorOf, requestKey } from '../auth.ts';
import type { Env } from '../env.ts';
import { checkBudgetSession, SESSION_HEADER } from './session.ts';

export async function budgetActor(c: Context<{ Bindings: Env }>): Promise<string | null> {
  const own = (await actorOf(c)).memberId;
  if (own) return own;
  const token = c.req.header(SESSION_HEADER);
  const keyId = (await requestKey(c))?.id;
  if (!token || !keyId) return null;
  return (await checkBudgetSession(c.env.DB, token, keyId))?.member_id ?? null;
}
