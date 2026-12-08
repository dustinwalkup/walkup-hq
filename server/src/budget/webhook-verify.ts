// Plaid webhooks (task 9.6; design "Security design", R5.2, R18.5, R18.6). The route is public (Plaid isn't a family
// key), so everything here is built not to trust the request:
// - the `Plaid-Verification` header is a JWT that must be ES256 (anything else, including `none` and HS256, is ignored),
//   no more than 5 minutes old, and carry the SHA-256 of the raw body exactly as it arrived;
// - the signature is checked with Plaid's public key for the token's `kid`, fetched once and cached in budget_plaid_keys;
// - even a valid webhook does very little: it marks a connection due, or updates its status from a known code. Anything
//   else in the body, above all transaction data, is never read (the next scheduled run asks Plaid itself).
// A request that fails any check is ignored, not answered with the reason. Nothing from the body or the token is logged.
import type { Env } from '../env.ts';
import { budgetBatch } from './db.ts';
import { PlaidError, getWebhookKey, type PlaidJwk } from './plaid.ts';
import { ACCESS_GONE, NEEDS_SIGN_IN } from './sync.ts';

const MAX_AGE_MS = 5 * 60_000;
const MAX_FUTURE_MS = 60_000;
const KEY_CACHE_MS = 24 * 60 * 60_000;
const KID = /^[A-Za-z0-9_-]{1,128}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export type Verdict = { ok: true } | { ok: false; reason: 'format' | 'algorithm' | 'age' | 'hash' | 'key' | 'signature' };

const fail = (reason: Extract<Verdict, { ok: false }>['reason']): Verdict => ({ ok: false, reason });
const enc = new TextEncoder();

function unb64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch { return null; }
}
function jsonPart(s: string): Record<string, unknown> | null {
  const bytes = unb64url(s);
  if (!bytes) return null;
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
/** Compares two equal-length hex strings without stopping at the first difference. */
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Plaid's public key for a `kid`: from the cache, else fetched once and kept for a day. Null when Plaid doesn't know it. */
async function keyFor(env: Env, kid: string, now: Date): Promise<PlaidJwk | null> {
  const cached = await env.DB.prepare('SELECT jwk, expires_at FROM budget_plaid_keys WHERE kid = ?').bind(kid).first<{ jwk: string; expires_at: string | null }>();
  if (cached && (!cached.expires_at || cached.expires_at > now.toISOString())) {
    try { return JSON.parse(cached.jwk) as PlaidJwk; } catch { /* fetch it again below */ }
  }
  let key: PlaidJwk & { kid: string };
  try { key = await getWebhookKey(env, kid); } catch (e) { if (e instanceof PlaidError) return null; throw e; }
  const { kty, crv, x, y, expired_at } = key;
  const jwk: PlaidJwk = { kty, crv, x, y, expired_at: expired_at ?? null };
  await env.DB.prepare('INSERT INTO budget_plaid_keys (kid, jwk, expires_at, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT(kid) DO UPDATE SET jwk = excluded.jwk, expires_at = excluded.expires_at, fetched_at = excluded.fetched_at')
    .bind(kid, JSON.stringify(jwk), new Date(now.getTime() + KEY_CACHE_MS).toISOString(), now.toISOString()).run();
  return jwk;
}

/** Checks a webhook's JWT against its raw body (Plaid's documented scheme: ES256, `iat`, `request_body_sha256`). The cheap
 * checks come first, so a flood of junk never reaches Plaid for a key. */
export async function verifyWebhook(env: Env, jwt: string | null | undefined, rawBody: string, now: Date = new Date()): Promise<Verdict> {
  const parts = (jwt ?? '').split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) return fail('format');
  const header = jsonPart(parts[0]);
  const claims = jsonPart(parts[1]);
  const signature = unb64url(parts[2]);
  if (!header || !claims || !signature) return fail('format');
  if (header.alg !== 'ES256') return fail('algorithm'); // never trust the token's own choice of algorithm
  const kid = header.kid;
  if (typeof kid !== 'string' || !KID.test(kid)) return fail('format');
  const iat = claims.iat;
  if (typeof iat !== 'number' || !Number.isFinite(iat)) return fail('format');
  const age = now.getTime() - iat * 1000;
  if (age > MAX_AGE_MS || age < -MAX_FUTURE_MS) return fail('age');
  const claimed = claims.request_body_sha256;
  if (typeof claimed !== 'string' || !HEX64.test(claimed)) return fail('format');
  if (!sameHex(claimed, hex(await crypto.subtle.digest('SHA-256', enc.encode(rawBody))))) return fail('hash');

  const jwk = await keyFor(env, kid, now);
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return fail('key');
  if (jwk.expired_at) return fail('key'); // a rotated key signs nothing new
  if (signature.length !== 64) return fail('signature');
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature as BufferSource, enc.encode(`${parts[0]}.${parts[1]}`));
    return ok ? { ok: true } : fail('signature');
  } catch { return fail('key'); }
}

/** What a verified webhook may do. Reads only the type, the code, the item id and an error code, never anything else. */
export async function applyWebhook(env: Env, rawBody: string, now: Date = new Date()): Promise<'due' | 'status' | 'ignored'> {
  let body: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(rawBody);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return 'ignored';
    body = v as Record<string, unknown>;
  } catch { return 'ignored'; }
  const type = body.webhook_type;
  const code = body.webhook_code;
  const item = body.item_id;
  if (typeof type !== 'string' || typeof code !== 'string' || typeof item !== 'string' || !item) return 'ignored';
  const db = env.DB;
  const at = now.toISOString();
  const live = "plaid_item_id = ? AND access_token IS NOT NULL AND status != 'disconnected'";
  const errorCode = (() => {
    const e = body.error;
    const c = e && typeof e === 'object' ? (e as Record<string, unknown>).error_code : null;
    return typeof c === 'string' ? c : null;
  })();
  const setStatus = async (status: string, statusCode: string | null) => {
    await budgetBatch(db, [db.prepare(`UPDATE budget_connections SET status = ?, status_code = ?, next_sync_at = NULL, claimed_until = NULL, updated_at = ? WHERE ${live}`).bind(status, statusCode, at, item)]);
    return 'status' as const;
  };

  if (type === 'TRANSACTIONS' && ['SYNC_UPDATES_AVAILABLE', 'INITIAL_UPDATE', 'HISTORICAL_UPDATE', 'DEFAULT_UPDATE'].includes(code)) {
    // Due now, unless the connection is waiting for a person (account matching, or signing in again): those have no schedule.
    await db.prepare(`UPDATE budget_connections SET next_sync_at = ? WHERE ${live} AND status IN ('importing', 'ok', 'trouble') AND next_sync_at IS NOT NULL AND next_sync_at > ?`).bind(at, item, at).run();
    return 'due';
  }
  if (type !== 'ITEM') return 'ignored';
  if (code === 'ERROR' && errorCode) {
    if (NEEDS_SIGN_IN.has(errorCode)) return setStatus('needs_login', errorCode);
    if (ACCESS_GONE.has(errorCode)) return setStatus('revoked', errorCode);
    return 'ignored';
  }
  if (code === 'USER_PERMISSION_REVOKED') return setStatus('revoked', 'USER_PERMISSION_REVOKED');
  if (code === 'LOGIN_REPAIRED') {
    await budgetBatch(db, [db.prepare(`UPDATE budget_connections SET status = 'ok', status_code = NULL, failures = 0, expires_soon = 0, next_sync_at = ?, updated_at = ? WHERE ${live} AND status = 'needs_login'`).bind(at, at, item)]);
    return 'status';
  }
  if (code === 'PENDING_DISCONNECT' || code === 'PENDING_EXPIRATION') {
    await budgetBatch(db, [db.prepare(`UPDATE budget_connections SET expires_soon = 1, updated_at = ? WHERE ${live}`).bind(at, item)]);
    return 'status';
  }
  return 'ignored';
}
