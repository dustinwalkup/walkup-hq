// Budget sign-in on shared devices: the Budget PIN, and Budget sessions opened with the PIN or a
// grown-up's passkey (design "Budget session", R2A). The guard (budget/guard.ts) has already refused
// every `denied` caller; here a handler only separates a shared device (`session-required`) from a
// grown-up's own (`direct`). Never calls bus.emit(), never logs a request or response body, a PIN or a token.
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { createRouter } from '../router.ts';
import { actorOf, requestKey } from '../auth.ts';
import type { Env } from '../env.ts';
import { stored } from '../i18n.ts';
import { errorMessage } from '../redact.ts';
import { ErrorSchema } from '../schemas.ts';
import { generateAuthenticationOptions, resolveRpId, verifyAuthenticationResponse } from '../webauthn.ts';
import { accessFor } from '../budget/guard.ts';
import { PIN_KEY, PIN_PATTERN, RATE_KEY, setPinStatement, tryBudgetPin } from '../budget/pin.ts';
import { endBudgetSession, IDLE_MS, MAX_MS, newSession, SESSION_HEADER } from '../budget/session.ts';
import { PinInputSchema, SessionPinInputSchema, SessionResponseSchema } from '../budget/types.ts';
import { securityEventStmts } from './security-events.ts';

export const budgetSessionRoutes = createRouter();

type Ctx = Context<{ Bindings: Env }>;

const CHALLENGE_KIND = 'budget_challenge';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const SESSION_BODY = { token: '', idleSeconds: IDLE_MS / 1000, maxSeconds: MAX_MS / 1000 };

const WaitSchema = z.object({ error: z.string(), waitMinutes: z.number().int(), retryAfterSeconds: z.number().int() }).openapi('BudgetPinWait');
const PasskeyVerifyInputSchema = z.object({ response: z.record(z.string(), z.any()) }).openapi('BudgetPasskeyVerifyInput');
const ok = (d: { description: string }, schema: z.ZodType) => ({ ...d, content: { 'application/json': { schema } } });
// The guard's own answers (routes/budget.ts has them too; not imported, since that file imports this one).
const budgetGuardResponses = { 403: { description: "Budget isn't open to this device", content: { 'application/json': { schema: ErrorSchema } } }, 404: { description: 'Budget is turned off in Settings', content: { 'application/json': { schema: ErrorSchema } } } };
const bad = (d: { description: string }) => ({ ...d, content: { 'application/json': { schema: ErrorSchema } } });

/** A shared device opens a session; a grown-up's own device and the setup key never need one. */
const needsNoSession = { error: stored('error', "This device doesn't need to unlock Budget") };

async function sharedDevice(c: Ctx) {
  if ((await accessFor(c)).access !== 'session-required') return null;
  const key = await requestKey(c);
  return key?.id ? { id: key.id, name: key.name } : null;
}

// --- The PIN: set, change and remove (a grown-up's own device only) ---------------------------------------------

budgetSessionRoutes.openapi(
  createRoute({
    method: 'put', path: '/api/budget/pin', tags: ['Budget'],
    summary: "Set or change the Budget PIN (a grown-up's own device only; never inside a Budget session)",
    description: 'At least 6 digits, at most 12. Stored only as a salted hash and never returned. Setting a new PIN ends any wait from wrong tries.',
    security: [{ Bearer: [] }],
    request: { body: { content: { 'application/json': { schema: PinInputSchema } } } },
    responses: { 204: { description: 'set' }, 400: bad({ description: 'not 6 to 12 digits' }), ...budgetGuardResponses },
  }),
  async (c) => {
    if ((await accessFor(c)).access !== 'direct') return c.json({ error: stored('error', "The Budget PIN is set from a grown-up's own device") }, 403);
    const { pin } = c.req.valid('json');
    if (!PIN_PATTERN.test(pin)) return c.json({ error: stored('error', 'The PIN must be 6 to 12 digits') }, 400);
    const db = c.env.DB;
    const had = !!(await db.prepare('SELECT 1 FROM settings WHERE key = ?').bind(PIN_KEY).first());
    await db.batch([
      ...securityEventStmts(db, { kind: 'budget.pin_set', summary: had ? stored('security', 'Budget PIN changed') : stored('security', 'Budget PIN set'), by: await actorOf(c) }),
      await setPinStatement(db, pin),
      db.prepare('DELETE FROM rate_limits WHERE key = ? OR key LIKE ?').bind(RATE_KEY, `${RATE_KEY}:%`), // a new PIN ends the wait
    ]);
    return c.body(null, 204);
  },
);

budgetSessionRoutes.openapi(
  createRoute({
    method: 'delete', path: '/api/budget/pin', tags: ['Budget'],
    summary: "Remove the Budget PIN (a grown-up's own device only; then only a passkey opens Budget on a shared device)",
    security: [{ Bearer: [] }],
    responses: { 204: { description: 'removed' }, ...budgetGuardResponses },
  }),
  async (c) => {
    if ((await accessFor(c)).access !== 'direct') return c.json({ error: stored('error', "The Budget PIN is removed from a grown-up's own device") }, 403);
    const db = c.env.DB;
    const gone = await db.prepare('DELETE FROM settings WHERE key = ?').bind(PIN_KEY).run();
    if (gone.meta.changes) await db.batch(securityEventStmts(db, { kind: 'budget.pin_removed', summary: stored('security', 'Budget PIN removed'), by: await actorOf(c) }));
    return c.body(null, 204);
  },
);

// --- Unlock with the PIN ------------------------------------------------------------------------------------------

budgetSessionRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/session/pin', tags: ['Budget'],
    summary: 'Open a Budget session with the Budget PIN (shared devices only; 5 wrong tries per device and 20 for the family per 15 minutes)',
    security: [{ Bearer: [] }],
    request: { body: { content: { 'application/json': { schema: SessionPinInputSchema } } } },
    responses: {
      200: ok({ description: 'The session token: keep it in memory only and send it as X-Budget-Session' }, SessionResponseSchema),
      400: bad({ description: 'a wrong PIN, no PIN is set, or this device needs no session' }),
      403: budgetGuardResponses[403],
      404: budgetGuardResponses[404],
      429: ok({ description: 'too many wrong tries: wait' }, WaitSchema),
    },
  }),
  async (c) => {
    const device = await sharedDevice(c);
    if (!device) return c.json(needsNoSession, 400);
    const db = c.env.DB;
    const answer = await tryBudgetPin(db, device.id, c.req.valid('json').pin);
    if (answer.result === 'no-pin') return c.json({ error: stored('error', 'No Budget PIN is set. Open Budget with a grown-up’s passkey.') }, 400);
    if (answer.result === 'wait') {
      const waitMinutes = Math.ceil(answer.seconds / 60);
      c.header('Retry-After', String(answer.seconds));
      return c.json({ error: stored('error', 'Too many tries. Wait a few minutes.'), waitMinutes, retryAfterSeconds: answer.seconds }, 429);
    }
    if (answer.result === 'wrong') {
      // One event for a run of wrong tries, not one each (R2A.9), and never the PIN.
      if (answer.firstOfRun) await db.batch(securityEventStmts(db, { kind: 'budget.pin_failed', summary: stored('security', 'Wrong Budget PIN on "{device}"', { device: device.name }), device: device.name, detail: { method: 'pin' } }));
      return c.json({ error: stored('error', "That PIN didn't work") }, 400);
    }
    const { token, statements } = await newSession(db, { keyId: device.id, keyName: device.name, memberId: null, method: 'pin' });
    await db.batch(statements);
    return c.json({ ...SESSION_BODY, token }, 200);
  },
);

// --- Unlock with a passkey ----------------------------------------------------------------------------------------

type PasskeyRow = { id: string; credential_id: string; public_key: string; counter: number; transports: string | null; name: string; owner: string | null };

const transportsOf = (row: PasskeyRow): string[] => {
  try { return row.transports ? (JSON.parse(row.transports) as string[]) : []; } catch { return []; }
};
const fromBase64Url = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
  return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
};
/** The challenge WebAuthn embedded in clientDataJSON, used only to find our own stored challenge row. */
function challengeOf(response: Record<string, any>): string | null {
  const data = response?.response?.clientDataJSON;
  if (typeof data !== 'string') return null;
  try { return (JSON.parse(new TextDecoder().decode(fromBase64Url(data))) as { challenge?: string }).challenge ?? null; } catch { return null; }
}

/** Passkeys a grown-up owns, or that nobody owns yet; a kid's never (R2A.2, design "Budget session"). */
const ELIGIBLE = 'SELECT p.* FROM passkeys p LEFT JOIN members m ON m.id = p.owner WHERE p.owner IS NULL OR m.grown_up = 1';
const eligible = async (db: Env['DB'], p: PasskeyRow) => !p.owner || !!(await db.prepare('SELECT 1 FROM members WHERE id = ? AND grown_up = 1').bind(p.owner).first());

budgetSessionRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/session/passkey/options', tags: ['Budget'],
    summary: "Begin opening a Budget session with a grown-up's passkey (shared devices only)",
    description: "The options offer only grown-ups' passkeys and passkeys with no owner. The challenge belongs to this device and works once, for 5 minutes.",
    security: [{ Bearer: [] }],
    responses: { 200: ok({ description: 'WebAuthn authentication options' }, z.record(z.string(), z.any())), 400: bad({ description: 'no grown-up passkey exists, or this device needs no session' }), 403: budgetGuardResponses[403], 404: budgetGuardResponses[404] },
  }),
  async (c) => {
    const device = await sharedDevice(c);
    if (!device) return c.json(needsNoSession, 400);
    const db = c.env.DB;
    const passkeys = (await db.prepare(ELIGIBLE).all<PasskeyRow>()).results;
    if (!passkeys.length) return c.json({ error: stored('error', 'No grown-up has a passkey yet') }, 400);
    let rpID: string;
    try { ({ rpID } = await resolveRpId(c.env, c.req.raw)); } catch (err) { return c.json({ error: errorMessage(err) }, 400); }
    const options = await generateAuthenticationOptions({
      rpID, userVerification: 'required',
      allowCredentials: passkeys.map((p) => ({ id: p.credential_id, transports: transportsOf(p) as any })),
    });
    const now = new Date();
    await db.batch([
      db.prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?').bind(now.toISOString()),
      db.prepare('INSERT INTO webauthn_challenges (id, kind, subject, data, created_at, expires_at) VALUES (?,?,?,?,?,?)')
        .bind(crypto.randomUUID(), CHALLENGE_KIND, options.challenge, JSON.stringify({ keyId: device.id }), now.toISOString(), new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString()),
    ]);
    return c.json(options, 200);
  },
);

budgetSessionRoutes.openapi(
  createRoute({
    method: 'post', path: '/api/budget/session/passkey/verify', tags: ['Budget'],
    summary: "Finish opening a Budget session with a grown-up's passkey (shared devices only)",
    description: 'Verifies the passkey and opens a Budget session for this device only. It does not sign anyone in: no sign-in key is created.',
    security: [{ Bearer: [] }],
    request: { body: { content: { 'application/json': { schema: PasskeyVerifyInputSchema } } } },
    responses: {
      200: ok({ description: 'The session token: keep it in memory only and send it as X-Budget-Session' }, SessionResponseSchema),
      400: bad({ description: 'an expired, used or unknown ceremony, or a passkey that did not verify' }),
      403: bad({ description: "a passkey that isn't a grown-up's, or Budget isn't open to this device" }),
      404: budgetGuardResponses[404],
    },
  }),
  async (c) => {
    const device = await sharedDevice(c);
    if (!device) return c.json(needsNoSession, 400);
    const db = c.env.DB;
    const { response } = c.req.valid('json');
    const failed = () => c.json({ error: stored('error', "That passkey didn't work. Please try again.") }, 400);
    const challenge = challengeOf(response);
    if (!challenge) return failed();
    // Single use: the row goes as soon as it is read, and only the device it was issued to may use it.
    const row = await db.prepare('SELECT data FROM webauthn_challenges WHERE kind = ? AND subject = ? AND expires_at > ?').bind(CHALLENGE_KIND, challenge, new Date().toISOString()).first<{ data: string }>();
    if (!row) return failed();
    await db.prepare('DELETE FROM webauthn_challenges WHERE kind = ? AND subject = ?').bind(CHALLENGE_KIND, challenge).run();
    if ((JSON.parse(row.data) as { keyId?: string }).keyId !== device.id) return failed();

    const passkey = typeof response.id === 'string' ? await db.prepare('SELECT * FROM passkeys WHERE credential_id = ?').bind(response.id).first<PasskeyRow>() : null;
    if (!passkey) return failed();
    if (!(await eligible(db, passkey))) return c.json({ error: stored('error', "That passkey can't open Budget") }, 403);

    try {
      const { rpID, expectedOrigins } = await resolveRpId(c.env, c.req.raw);
      const verification = await verifyAuthenticationResponse({
        requireUserVerification: true, response: response as any, expectedChallenge: challenge, expectedOrigin: expectedOrigins, expectedRPID: rpID,
        credential: { id: passkey.credential_id, publicKey: fromBase64Url(passkey.public_key) as any, counter: passkey.counter, transports: transportsOf(passkey) as any },
      });
      if (!verification.verified) return failed();
      const { token, statements } = await newSession(db, { keyId: device.id, keyName: device.name, memberId: passkey.owner, method: 'passkey' });
      await db.batch([
        db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').bind(verification.authenticationInfo.newCounter, new Date().toISOString(), passkey.id),
        ...statements,
      ]);
      return c.json({ ...SESSION_BODY, token }, 200);
    } catch {
      return failed(); // the reason (a bad signature, a wrong origin) is not shown and not logged
    }
  },
);

// --- End a session ------------------------------------------------------------------------------------------------

budgetSessionRoutes.openapi(
  createRoute({
    method: 'delete', path: '/api/budget/session', tags: ['Budget'],
    summary: 'End this device\'s Budget session now (leaving Budget, "Lock now", the screen saver). Always succeeds.',
    security: [{ Bearer: [] }],
    responses: { 204: { description: 'ended, or there was nothing to end' }, 403: budgetGuardResponses[403], 404: budgetGuardResponses[404] },
  }),
  async (c) => {
    const token = c.req.header(SESSION_HEADER);
    const key = await requestKey(c);
    if (token && key?.id) await endBudgetSession(c.env.DB, token, key.id);
    return c.body(null, 204);
  },
);
