// The housekeeping on the Budget schedule (task 11.4, R19.2): bank-connection attempts that ran out, Budget sign-in sessions
// older than a day (R2A), and removed-pending-row tombstones nobody claimed within 7 days (D10). Sync already clears a
// connection's own tombstones when its update completes; this catches the rest, such as those of a disconnected bank.
// It runs a few times a day from budgetTick (not every 2 minutes), as one batch of three indexed deletes.
// It touches no setting and no readable data, never emits an event and logs nothing.
import type { KinwallDb } from '../db.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
export const TOMBSTONE_KEEP_MS = 7 * DAY_MS;
export const SESSION_KEEP_MS = DAY_MS;
/** A bank connection waiting for the person to choose account matches is kept this long before it is dropped. */
export const MATCH_KEEP_MS = 7 * DAY_MS;

/** True for the run that falls in the first 2 minutes of every 6th hour (UTC): both Budget schedules tick at least every 2 minutes. */
export const purgeDue = (now: Date) => now.getUTCHours() % 6 === 3 && now.getUTCMinutes() < 2;

export async function purgeBudget(db: KinwallDb, now: Date = new Date()): Promise<void> {
  const at = now.toISOString();
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  await db.batch([
    db.prepare("DELETE FROM budget_link_sessions WHERE (expires_at < ? AND status != 'needs_match') OR created_at < ?").bind(at, ago(MATCH_KEEP_MS)),
    db.prepare('DELETE FROM budget_sessions WHERE created_at < ?').bind(ago(SESSION_KEEP_MS)),
    db.prepare('DELETE FROM budget_transactions WHERE removed_at IS NOT NULL AND removed_at < ?').bind(ago(TOMBSTONE_KEEP_MS)),
  ]);
}
