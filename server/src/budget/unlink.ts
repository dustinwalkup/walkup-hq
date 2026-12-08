// Undoing a transfer or card payment match (task 9.7; R12.5, R12.6). Both sides go back to Uncategorized, and the
// importer never matches them again by itself: an Uncategorized row keeps `sorted_by = 'transfer'` as that mark,
// which the transfer candidates (sync.ts) skip. A side a person has sorted since (into a category, say "Emergency
// fund" for a transfer into savings, R12.6) keeps their choice and only loses the link. Nothing emits an event.
import type { KinwallDb } from '../db.ts';
import { stored } from '../i18n.ts';
import { budgetBatch } from './db.ts';
import { BudgetInputError } from './transactions.ts';

/** Unlinks the pair `id` belongs to. Returns both ids, or throws a 404 / 400 with a plain message. */
export async function unlinkTransaction(db: KinwallDb, id: string, by: string | null, now: Date = new Date()): Promise<string[]> {
  const row = await db.prepare('SELECT id, link_id FROM budget_transactions WHERE id = ? AND removed_at IS NULL').bind(id).first<{ id: string; link_id: string | null }>();
  if (!row) throw new BudgetInputError(stored('error', 'Not found'), 404);
  if (!row.link_id) throw new BudgetInputError(stored('error', "This transaction isn't matched with another one."));
  const ids = (await db.prepare('SELECT id FROM budget_transactions WHERE link_id = ? ORDER BY id').bind(row.link_id).all<{ id: string }>()).results.map((r) => r.id);
  const untouched = "state = 'excluded' AND sorted_by = 'transfer'";
  await budgetBatch(db, [
    db.prepare(`UPDATE budget_transactions SET state = CASE WHEN ${untouched} THEN 'uncategorized' ELSE state END, link_id = NULL, link_kind = NULL, version = version + 1, updated_at = ?, updated_by = ?
      WHERE link_id = ?`).bind(now.toISOString(), by, row.link_id),
  ]);
  return ids;
}
