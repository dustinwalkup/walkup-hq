// The Budget PIN (R2A.3-5): set from a grown-up's own device, stored only as a salted PBKDF2 hash
// (quiet-pin.ts's hashPin) in `settings.budgetPinHash`, never returned, exported or logged. Tries are
// counted per device and for the whole family, like the Night PIN but stricter (5 and 20 per 15 minutes).
import type { KinwallDb } from '../db.ts';
import { checkRate } from '../ratelimit.ts';
import { hashPin, verifyPin } from '../routes/quiet-pin.ts';

export const PIN_KEY = 'budgetPinHash';
export const PIN_PATTERN = /^\d{6,12}$/;
export const DEVICE_TRIES = 5;
export const FAMILY_TRIES = 20;
export const WINDOW_MS = 15 * 60 * 1000;
export const RATE_KEY = 'budget-pin'; // the family's; each device's is budget-pin:<key id>

export type PinAnswer =
  | { result: 'ok' }
  /** `firstOfRun`: the first wrong try since the last right one (or since the window began): the one to log. */
  | { result: 'wrong'; firstOfRun: boolean }
  | { result: 'no-pin' }
  /** Too many tries: how long until the window that blocked this one ends. */
  | { result: 'wait'; seconds: number };

export const setPinStatement = async (db: KinwallDb, pin: string) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(PIN_KEY, await hashPin(pin));

async function secondsLeft(db: KinwallDb, key: string, now: number): Promise<number> {
  const row = await db.prepare('SELECT window_start FROM rate_limits WHERE key = ?').bind(key).first<{ window_start: string }>();
  return Math.max(1, Math.ceil(((row ? Date.parse(row.window_start) : now) + WINDOW_MS - now) / 1000));
}

/** Checks a PIN typed on a shared device. Every try counts first, so a blocked device learns nothing,
 * not even from the right PIN; a right one hands its count back. */
export async function tryBudgetPin(db: KinwallDb, keyId: string, pin: string, now = Date.now()): Promise<PinAnswer> {
  const hash = (await db.prepare('SELECT value FROM settings WHERE key = ?').bind(PIN_KEY).first<{ value: string }>())?.value;
  if (!hash) return { result: 'no-pin' };
  const device = `${RATE_KEY}:${keyId}`;
  if (!(await checkRate(db, device, DEVICE_TRIES, WINDOW_MS))) return { result: 'wait', seconds: await secondsLeft(db, device, now) };
  if (!(await checkRate(db, RATE_KEY, FAMILY_TRIES, WINDOW_MS))) return { result: 'wait', seconds: await secondsLeft(db, RATE_KEY, now) };
  if (await verifyPin(pin, hash)) {
    // Only wrong guesses count: this device starts over, and the family's count gives this try back.
    await db.batch([
      db.prepare('DELETE FROM rate_limits WHERE key = ?').bind(device),
      db.prepare('UPDATE rate_limits SET count = count - 1 WHERE key = ? AND count > 0').bind(RATE_KEY),
    ]);
    return { result: 'ok' };
  }
  const count = (await db.prepare('SELECT count FROM rate_limits WHERE key = ?').bind(device).first<{ count: number }>())?.count ?? 1;
  return { result: 'wrong', firstOfRun: count === 1 };
}
