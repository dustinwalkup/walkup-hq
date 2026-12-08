// The Budget schedule (design D5): the second cron (`*/2 * * * *`) on Workers, a 60 s interval on Node.
// Both call `budgetTick`, which does nothing while Budget is off or Plaid has no keys (R1.4, R3.12), so a
// family that doesn't use Budget pays one settings read every 2 minutes and nothing else.
// `runBudgetSync` (sync.ts) picks one due connection and applies one page.
import type { Env } from '../env.ts';
import { readFeatures } from '../routes/settings.ts';
import { plaidConfigured } from './plaid.ts';
import { purgeBudget, purgeDue } from './purge.ts';
import { runBudgetSync } from './sync.ts';

/** The Cloudflare cron that wakes the importer (wrangler.toml lists it next to Kinwall's own). */
export const BUDGET_CRON = '*/2 * * * *';
export const BUDGET_INTERVAL_MS = 60_000;

/** Which tick a cron trigger is for. Anything but the Budget cron (or no cron at all, as a host that
 * wakes Kinwall by itself passes) is Kinwall's own tick. */
export const cronTarget = (cron: string | undefined | null): 'budget' | 'main' => (cron === BUDGET_CRON ? 'budget' : 'main');

export type SyncRunner = (env: Env, now: Date) => Promise<void>;

/** One due connection, one page (sync.ts). */
const runDue: SyncRunner = async (env, now) => { await runBudgetSync(env, now); };

/** Runs the importer once. Returns whether it ran. `run` is for tests. */
export async function budgetTick(env: Env, now: Date = new Date(), run: SyncRunner = runDue): Promise<boolean> {
  if (!plaidConfigured(env)) return false;
  if (!(await readFeatures(env.DB)).budget) return false;
  // A few times a day: tidy up what ran out. Never stops the import.
  if (purgeDue(now)) await purgeBudget(env.DB, now).catch((e) => console.error('budget: housekeeping failed:', e instanceof Error ? e.name : 'error'));
  await run(env, now);
  return true;
}

/** Node's interval: the same tick every minute. A failure is logged by name only (never a message, which can
 * hold data) and the next minute tries again. Returns a function that stops it. */
export function startBudgetLoop(tick: () => Promise<unknown>): () => void {
  const timer = setInterval(() => {
    tick().catch((err) => console.error('budget loop failed', err instanceof Error ? err.name : 'error'));
  }, BUDGET_INTERVAL_MS);
  return () => clearInterval(timer);
}
