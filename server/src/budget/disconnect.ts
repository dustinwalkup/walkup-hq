// Disconnecting a bank (task 9.8; design state machine, R4.5 to R4.7, R3.9). The bank is removed at Plaid as a best
// effort; whatever happens there, the access token is wiped here and importing stops. The accounts keep pointing at
// the (now disconnected) connection, so a later connection to the same bank can match them (R3.8a); their
// transactions stay as "disconnected" history unless the grown-up chose to delete them. The slot counter
// (`budgetConnectionsCreated`) is never touched: Plaid's Trial counts removed banks too (D8).
// Nothing here emits an event or logs a body or a token (a failure is logged as its Plaid code only).
import type { Env } from '../env.ts';
import { stored } from '../i18n.ts';
import { ConnectError } from './connect.ts';
import { budgetBatch } from './db.ts';
import { PlaidError, removeItem } from './plaid.ts';
import { budgetAad, openText } from './seal.ts';

export type DisconnectResult = {
  /** The bank was removed at Plaid (the opposite of `bankMayStillList`). */
  removedAtPlaid: boolean;
  /** Plaid's removal failed, so the bank may still list Kinwall as connected (the token is wiped here anyway). */
  bankMayStillList: boolean;
  transactionsDeleted: boolean;
  /** Plain English for the screen to show when something needs saying, else null. */
  message: string | null;
};

/** `DELETE /connections/{id}`: ends the connection. Safe to repeat. */
export async function disconnectConnection(env: Env, id: string, deleteTransactions: boolean, now: Date = new Date()): Promise<DisconnectResult> {
  const db = env.DB;
  const c = await db.prepare('SELECT id, env, institution_name, status, access_token FROM budget_connections WHERE id = ?').bind(id)
    .first<{ id: string; env: string; institution_name: string; status: string; access_token: string | null }>();
  if (!c) throw new ConnectError(stored('error', 'Not found'), 404);

  let bankMayStillList = false;
  if (c.access_token) {
    try {
      await removeItem(env, { accessToken: await openText(env, c.access_token, budgetAad('budget_connections', c.id, 'access_token')), connectionEnv: c.env });
    } catch (e) {
      bankMayStillList = true; // best effort (R4.7): the token is wiped below either way
      console.error('budget: removing a bank at the service failed:', e instanceof PlaidError ? e.code : 'error');
    }
  }

  const at = now.toISOString();
  const mine = 'SELECT id FROM budget_accounts WHERE connection_id = ?';
  const statements = [
    db.prepare("UPDATE budget_connections SET access_token = NULL, status = 'disconnected', status_code = NULL, cursor = NULL, update_start_cursor = NULL, expires_soon = 0, next_sync_at = NULL, claimed_until = NULL, updated_at = ? WHERE id = ?").bind(at, id),
    db.prepare("UPDATE budget_link_sessions SET status = 'exited' WHERE connection_id = ? AND status IN ('waiting', 'needs_match')").bind(id),
  ];
  if (deleteTransactions) {
    // A matched pair loses a side: the other side goes back to Uncategorized (and isn't matched again by itself).
    statements.push(
      db.prepare(`UPDATE budget_transactions SET state = CASE WHEN state = 'excluded' AND sorted_by = 'transfer' THEN 'uncategorized' ELSE state END, link_id = NULL, link_kind = NULL, version = version + 1, updated_at = ?
        WHERE link_id IN (SELECT link_id FROM budget_transactions WHERE link_id IS NOT NULL AND source = 'plaid' AND account_id IN (${mine}))
        AND (account_id IS NULL OR account_id NOT IN (${mine}))`).bind(at, id, id),
      // The parts go with their rows; the plan, the categories and the rules stay.
      db.prepare(`DELETE FROM budget_transactions WHERE source = 'plaid' AND account_id IN (${mine})`).bind(id),
    );
  }
  await budgetBatch(db, statements);
  return {
    removedAtPlaid: !bankMayStillList, bankMayStillList, transactionsDeleted: deleteTransactions,
    message: bankMayStillList ? stored('message', 'Disconnected here. {bank} may still list Kinwall as connected.', { bank: c.institution_name }) : null,
  };
}
