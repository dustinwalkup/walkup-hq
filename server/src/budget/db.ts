// The one Budget write helper (design D13, D14). Every Budget change is one `db.batch()` (D1's only
// atomic unit; a batch counts as one query) and ends with a bump of the `budgetRev` settings
// counter that open Budget screens poll. It never calls bus.emit(), so no webhook hears about it
// (R17.1), and it never logs a request or response body. Works on D1 and on the node:sqlite adapter.
import type { KinwallDb, KinwallStatement } from '../db.ts';
import type { BudgetConflict } from './types.ts';

/** Adds 1 to `budgetRev` (created at 1 on the first write). */
const BUMP = "INSERT INTO settings (key, value) VALUES ('budgetRev', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1";
/** The same bump, but only when the statement just before it changed a row. */
const BUMP_IF_CHANGED = "INSERT INTO settings (key, value) SELECT 'budgetRev', '1' WHERE changes() > 0 ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1";

/** Columns that hold sealed text or secrets: never part of a conflict's `current` row. */
const NEVER_SENT = ['access_token', 'details', 'details_mac', 'note', 'pattern'];

const IDENT = /^[a-z_][a-z0-9_]*$/;
const ident = (name: string) => {
  if (!IDENT.test(name)) throw new Error(`budget db: not a plain identifier: ${name}`);
  return name;
};

/** Runs `statements` in one batch and bumps `budgetRev` once, in that same batch. Returns one result
 * per given statement (the bump's result is left out). */
export async function budgetBatch<T = unknown>(db: KinwallDb, statements: KinwallStatement[]): Promise<{ results: T[] }[]> {
  const results = await db.batch<T>([...statements, db.prepare(BUMP)]);
  return results.slice(0, statements.length);
}

/** The change-counter bump as a statement, for a caller that builds its own batch (the import in export.ts). */
export const bumpRev = (db: KinwallDb): KinwallStatement => db.prepare(BUMP);

/** The current change counter (0 before the first write). */
export async function readRev(db: KinwallDb): Promise<number> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'budgetRev'").first<{ value: string }>();
  return row ? Number(row.value) || 0 : 0;
}

export type VersionedUpdate = {
  table: string;
  /** The columns that find the row, e.g. `{ id }` or `{ month, category_id }`. */
  where: Record<string, string | number>;
  /** The version the editor opened; the save only happens if the row is still on it. */
  version: number;
  /** Columns to change (snake_case). `version`, `updated_at` and `updated_by` are set for you. */
  set: Record<string, string | number | null>;
  /** Member id of the editor, stored in `updated_by`. */
  updatedBy?: string | null;
  now?: string;
  /** More writes for the same batch (a transaction's parts, a rule made from it). They run after the
   * UPDATE and the bump, so each must guard itself, e.g. `WHERE EXISTS (SELECT 1 FROM t WHERE id = ? AND version = <new version>)`:
   * `changes()` no longer describes the UPDATE by then. */
  after?: KinwallStatement[];
};
export type VersionedResult =
  | { ok: true; row: Record<string, unknown> }
  | { ok: false; missing: true }
  | { ok: false; missing?: false; conflict: BudgetConflict };

/** `UPDATE ... WHERE <key> AND version = ?` in one batch with the counter bump and a read of the row
 * as it is afterwards. The bump only happens if the row changed. A stale version answers with a
 * conflict (the route sends it as 409, see `conflictBody`): the current row without sealed columns,
 * and "[name] changed this since you opened it." naming the member in `updated_by`. */
export async function updateVersioned(db: KinwallDb, u: VersionedUpdate): Promise<VersionedResult> {
  const table = ident(u.table);
  const keys = Object.keys(u.where).map(ident);
  const cols = Object.keys(u.set).map(ident);
  if (!keys.length || !cols.length) throw new Error('budget db: updateVersioned needs a where and a set');
  const keyWhere = keys.map((k) => `${k} = ?`).join(' AND ');
  const keyValues = keys.map((k) => u.where[k]);
  const assignments = [...cols.map((c) => `${c} = ?`), 'version=version+1', 'updated_at=?', 'updated_by=?'].join(', ');
  const results = await db.batch<Record<string, unknown>>([
    db.prepare(`UPDATE ${table} SET ${assignments} WHERE ${keyWhere} AND version = ?`)
      .bind(...cols.map((c) => u.set[c]), u.now ?? new Date().toISOString(), u.updatedBy ?? null, ...keyValues, u.version),
    // changes() still counts the UPDATE above: a SELECT doesn't reset it.
    db.prepare('SELECT changes() AS n'),
    db.prepare(BUMP_IF_CHANGED),
    ...(u.after ?? []),
    db.prepare(`SELECT t.*, m.name AS __changed_by FROM ${table} t LEFT JOIN members m ON m.id = t.updated_by WHERE ${keyWhere.replace(/(\w+) = \?/g, 't.$1 = ?')}`).bind(...keyValues),
  ]);
  const changed = Number(results[1].results[0]?.n) > 0;
  const found = results[results.length - 1].results[0];
  if (!found) return { ok: false, missing: true };
  const { __changed_by: name, ...row } = found;
  for (const k of NEVER_SENT) delete row[k];
  if (changed) return { ok: true, row };
  const who = typeof name === 'string' && name ? name : 'Someone';
  return { ok: false, conflict: { error: `${who} changed this since you opened it.`, current: row, changedBy: (row.updated_by as string | null) ?? null } };
}

/** The 409 body for a refused save. */
export const conflictBody = (r: { conflict: BudgetConflict }): BudgetConflict => r.conflict;
