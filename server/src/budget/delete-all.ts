// "Delete all budget data" (task 11.3, design D8, R16). Every bank still connected is removed at Plaid first (best
// effort, by the same code as Disconnect: disconnect.ts), then in ONE batch every Budget row goes: transactions and their
// parts, rules, plans, categories and groups, accounts, connections (and so every stored access token), link attempts,
// Budget sessions, cached Plaid keys, and every Budget setting (the start month, the PIN) except the connection-slot
// counter, which stays because Plaid's Trial counts removed banks too (D8). The change counter is bumped, not removed,
// so an open Budget screen notices. Works while Budget is off (the guard lets this one route through).
// Nothing here emits an event or logs a body or a token; a failed removal is logged as its Plaid code only (disconnect.ts).
import type { Env } from '../env.ts';
import { stored } from '../i18n.ts';
import { budgetBatch } from './db.ts';
import { disconnectConnection } from './disconnect.ts';

export type DeleteAllResult = {
  deleted: true;
  /** The banks Plaid could not be told to remove: they may still list Kinwall as connected (R16.3). */
  couldNotRemove: string[];
  /** Plain English for the screen. */
  message: string;
};

/** Settings that outlive "Delete all": the slot counter (D8) and the change counter (bumped, never removed). */
const KEPT = ['budgetConnectionsCreated', 'budgetRev'];

export async function deleteAllBudgetData(env: Env): Promise<DeleteAllResult> {
  const db = env.DB;
  const live = (await db.prepare('SELECT id, institution_name FROM budget_connections WHERE access_token IS NOT NULL ORDER BY created_at, id').all<{ id: string; institution_name: string }>()).results;
  const couldNotRemove: string[] = [];
  for (const c of live) {
    // A failed removal doesn't throw: the token is wiped and the answer says the bank may still list Kinwall.
    const r = await disconnectConnection(env, c.id, false);
    if (r.bankMayStillList) couldNotRemove.push(c.institution_name);
  }
  await budgetBatch(db, [
    db.prepare('DELETE FROM budget_splits'),
    db.prepare('DELETE FROM budget_transactions'),
    db.prepare('DELETE FROM budget_rules'),
    db.prepare('DELETE FROM budget_plans'),
    db.prepare('DELETE FROM budget_months'),
    db.prepare('DELETE FROM budget_categories'),
    db.prepare('DELETE FROM budget_groups'),
    db.prepare('DELETE FROM budget_accounts'),
    db.prepare('DELETE FROM budget_link_sessions'),
    db.prepare('DELETE FROM budget_connections'),
    db.prepare('DELETE FROM budget_sessions'),
    db.prepare('DELETE FROM budget_plaid_keys'),
    db.prepare(`DELETE FROM settings WHERE key LIKE 'budget%' AND key NOT IN (${KEPT.map(() => '?').join(', ')})`).bind(...KEPT),
  ]);
  return {
    deleted: true,
    couldNotRemove,
    message: couldNotRemove.length
      ? stored('message', 'All budget data is deleted. {banks} may still list Kinwall as connected. Remove Kinwall in your bank’s settings.', { banks: couldNotRemove.join(', ') })
      : stored('message', 'All budget data is deleted.'),
  };
}
