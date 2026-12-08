// Budget sessions (design D3, R2A.6-8): a random token that lives only in the browser's memory. The
// server keeps its SHA-256 hash in budget_sessions, bound to the device's key. It is not an
// api_keys row, so it grants nothing outside /api/budget. Never logs a token or a request body.
import type { KinwallDb, KinwallStatement } from '../db.ts';
import { securityEventStmts } from '../routes/security-events.ts';
import { stored } from '../i18n.ts';
import type { Actor } from '../auth.ts';
import type { SessionRow } from './types.ts';

export const SESSION_HEADER = 'X-Budget-Session';
export const IDLE_MS = 5 * 60 * 1000;
export const MAX_MS = 30 * 60 * 1000;
/** `last_used_at` is written at most this often, so a busy screen isn't a write per request. */
export const REFRESH_MS = 30 * 1000;
const KEEP_MS = 24 * 60 * 60 * 1000;

const toBase64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export type NewSession = { keyId: string; keyName: string; memberId: string | null; method: SessionRow['method'] };

/** A new session as statements for the caller's own batch: the purge of rows older than a day, the
 * row, and the `budget.opened` event. The token is returned once and never stored. */
export async function newSession(db: KinwallDb, s: NewSession, now = new Date()): Promise<{ token: string; statements: KinwallStatement[] }> {
  const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const at = now.toISOString();
  const by: Actor | null = s.memberId ? { memberId: s.memberId, label: null } : null;
  return {
    token,
    statements: [
      db.prepare('DELETE FROM budget_sessions WHERE created_at < ?').bind(new Date(now.getTime() - KEEP_MS).toISOString()),
      db.prepare('INSERT INTO budget_sessions (id, token_hash, key_id, member_id, method, created_at, last_used_at) VALUES (?,?,?,?,?,?,?)')
        .bind(crypto.randomUUID(), await hashToken(token), s.keyId, s.memberId, s.method, at, at),
      ...securityEventStmts(db, { kind: 'budget.opened', summary: stored('security', 'Budget opened on "{device}"', { device: s.keyName }), by, device: s.keyName, detail: { method: s.method } }, now),
    ],
  };
}

/** The live session for this token on this key, or null: it must belong to the key, not have ended,
 * and be within 5 minutes of its last use and 30 minutes of its start. Refreshes `last_used_at`. */
export async function checkBudgetSession(db: KinwallDb, token: string, keyId: string, now = Date.now()): Promise<SessionRow | null> {
  const row = await db.prepare('SELECT * FROM budget_sessions WHERE token_hash = ?').bind(await hashToken(token)).first<SessionRow>();
  if (!row || row.key_id !== keyId || row.ended_at) return null;
  const lastUsed = Date.parse(row.last_used_at);
  if (now - lastUsed >= IDLE_MS || now - Date.parse(row.created_at) >= MAX_MS) return null;
  if (now - lastUsed >= REFRESH_MS) await db.prepare('UPDATE budget_sessions SET last_used_at = ? WHERE id = ?').bind(new Date(now).toISOString(), row.id).run();
  return row;
}

/** Ends this key's session for the token (Lock now, leaving the screen, a screen saver). Nothing
 * happens for an unknown token or another key's. */
export async function endBudgetSession(db: KinwallDb, token: string, keyId: string, now = new Date()): Promise<void> {
  await db.prepare('UPDATE budget_sessions SET ended_at = ? WHERE token_hash = ? AND key_id = ? AND ended_at IS NULL')
    .bind(now.toISOString(), await hashToken(token), keyId).run();
}
