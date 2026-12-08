// MG-01..MG-03 (test plan 5.1): the Budget migration. The database is built from the real files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { openDb } from '../src/d1-sqlite.ts';
import { runMigrations } from '../src/migrate.ts';

const dir = path.join(import.meta.dirname, '..', 'migrations');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
const migrations = files.map((name) => ({ name, sql: readFileSync(path.join(dir, name), 'utf8') }));
const BUDGET = '9001_budget.sql';
const TABLES = ['budget_groups', 'budget_categories', 'budget_months', 'budget_plans', 'budget_connections', 'budget_accounts', 'budget_transactions', 'budget_splits', 'budget_rules', 'budget_link_sessions', 'budget_sessions', 'budget_plaid_keys'];

async function fresh() {
  const db = openDb(':memory:');
  await runMigrations(db as unknown as D1Database, migrations);
  return db;
}
const indexColumns = (db: ReturnType<typeof openDb>, table: string) =>
  (db.prepare(`PRAGMA index_list(${table})`).all<{ name: string; unique: number; partial: number }>() as any).results as { name: string; unique: number; partial: number }[];
const cols = (db: ReturnType<typeof openDb>, table: string) => ((db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>() as any).results as { name: string }[]).map((c) => c.name);

test('MG-01 the migration is the last file and applies to a new database', async () => {
  assert.equal(files.at(-1), BUDGET);
  const db = await fresh();
  const names = ((await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()).results).map((r) => r.name);
  for (const t of TABLES) assert.ok(names.includes(t), t);
});

test('MG-01 the migration applies on top of a copy of the current schema, leaving other data alone', async () => {
  const db = openDb(':memory:');
  await runMigrations(db as unknown as D1Database, migrations.filter((m) => m.name !== BUDGET));
  await db.prepare("INSERT INTO settings (key, value) VALUES ('timezone', 'UTC')").run();
  const before = (await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE '%budget_%' AND name NOT LIKE 'sqlite_%'").first<{ n: number }>())!.n;
  await runMigrations(db as unknown as D1Database, migrations);
  const after = (await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE '%budget_%' AND name NOT LIKE 'sqlite_%'").first<{ n: number }>())!.n;
  assert.equal(after, before);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM budget_groups').first<{ n: number }>())!.n, 0);
  assert.equal((await db.prepare("SELECT value FROM settings WHERE key = 'timezone'").first<{ value: string }>())!.value, 'UTC');
  await runMigrations(db as unknown as D1Database, migrations); // second run is a no-op
});

test('MG-02 every column in the design exists', async () => {
  const db = await fresh();
  const want: Record<string, string[]> = {
    budget_groups: ['id', 'name', 'kind', 'sort', 'archived', 'version', 'created_at', 'updated_at', 'updated_by'],
    budget_categories: ['id', 'group_id', 'name', 'emoji', 'sort', 'archived', 'version', 'created_at', 'updated_at', 'updated_by'],
    budget_months: ['month', 'started', 'created_at'],
    budget_plans: ['month', 'category_id', 'planned_cents', 'version', 'updated_at', 'updated_by'],
    budget_connections: ['id', 'env', 'plaid_item_id', 'institution_id', 'institution_name', 'access_token', 'cursor', 'update_start_cursor', 'status', 'status_code', 'expires_soon', 'failures', 'next_sync_at', 'claimed_until', 'last_synced_at', 'last_refresh_at', 'first_import_done', 'created_by', 'created_at', 'updated_at'],
    budget_accounts: ['id', 'connection_id', 'plaid_account_id', 'institution_name', 'name', 'mask', 'type', 'subtype', 'in_budget', 'balance_cents', 'available_cents', 'balance_at', 'sort', 'version', 'created_at', 'updated_at', 'updated_by'],
    budget_transactions: ['id', 'account_id', 'source', 'plaid_transaction_id', 'plaid_connection_id', 'pending', 'removed_at', 'amount_cents', 'date', 'authorized_date', 'budget_month', 'month_moved', 'details', 'details_mac', 'note', 'pfc_primary', 'pfc_detailed', 'state', 'sorted_by', 'rule_id', 'link_id', 'link_kind', 'hint', 'needs_review', 'version', 'created_by', 'created_at', 'updated_at', 'updated_by'],
    budget_splits: ['id', 'transaction_id', 'category_id', 'amount_cents'],
    budget_rules: ['id', 'field', 'match', 'pattern', 'outcome', 'category_id', 'account_id', 'sort', 'enabled', 'hits', 'last_hit_at', 'version', 'created_by', 'created_at', 'updated_at', 'updated_by'],
    budget_link_sessions: ['id', 'key_id', 'member_id', 'purpose', 'connection_id', 'link_token', 'status', 'result', 'expires_at', 'created_at'],
    budget_sessions: ['id', 'token_hash', 'key_id', 'member_id', 'method', 'created_at', 'last_used_at', 'ended_at'],
    budget_plaid_keys: ['kid', 'jwk', 'expires_at', 'fetched_at'],
  };
  for (const [t, c] of Object.entries(want)) {
    const have = cols(db, t);
    for (const col of c) assert.ok(have.includes(col), `${t}.${col}`);
  }
});

test('MG-02 every index in "Data models" exists', async () => {
  const db = await fresh();
  const idx = async (table: string) => {
    const out: { unique: boolean; partial: boolean; cols: string[] }[] = [];
    for (const i of indexColumns(db, table)) {
      const c = ((db.prepare(`PRAGMA index_info(${i.name})`).all<{ name: string | null }>() as any).results as { name: string | null }[]).map((x) => x.name ?? '<expr>');
      out.push({ unique: !!i.unique, partial: !!i.partial, cols: c });
    }
    return out;
  };
  const has = (list: Awaited<ReturnType<typeof idx>>, cols: string[], unique?: boolean) =>
    list.some((i) => i.cols.join(',') === cols.join(',') && (unique === undefined || i.unique === unique));
  const tx = await idx('budget_transactions');
  assert.ok(has(tx, ['budget_month', 'pending', 'state']), 'month/pending/state');
  assert.ok(has(tx, ['account_id', 'date']), 'account/date');
  assert.ok(has(tx, ['link_id']), 'link_id');
  assert.ok(has(tx, ['removed_at']), 'removed_at');
  assert.ok(has(tx, ['plaid_transaction_id'], true), 'unique plaid id');
  const sp = await idx('budget_splits');
  assert.ok(has(sp, ['transaction_id']) && has(sp, ['category_id']));
  assert.ok(has(await idx('budget_connections'), ['plaid_item_id'], true));
  assert.ok(has(await idx('budget_accounts'), ['plaid_account_id'], true));
  assert.ok(has(await idx('budget_sessions'), ['token_hash'], true));
  const cat = await idx('budget_categories');
  assert.ok(cat.some((i) => i.unique && i.partial && i.cols[0] === 'group_id'), 'partial unique index on active names');
});

async function seedCategory(db: ReturnType<typeof openDb>) {
  await db.prepare("INSERT INTO budget_groups (id, name, kind, created_at, updated_at) VALUES ('g1', 'Home', 'spending', 'x', 'x')").run();
  await db.prepare("INSERT INTO budget_categories (id, group_id, name, created_at, updated_at) VALUES ('c1', 'g1', 'Groceries', 'x', 'x')").run();
}

test('MG-02 active category names are unique per group, ignoring case; archived ones may repeat', async () => {
  const db = await fresh();
  await seedCategory(db);
  const add = (id: string, name: string, group = 'g1') => db.prepare('INSERT INTO budget_categories (id, group_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(id, group, name, 'x', 'x').run();
  assert.throws(() => add('c2', 'groceries'), /UNIQUE/);
  await db.prepare("INSERT INTO budget_groups (id, name, kind, created_at, updated_at) VALUES ('g2', 'Fun', 'spending', 'x', 'x')").run();
  await add('c3', 'Groceries', 'g2');
  await db.prepare("UPDATE budget_categories SET archived = 1 WHERE id = 'c1'").run();
  await add('c4', 'Groceries');
});

test('MG-03 the database refuses a plan outside 0..$10,000,000 and a part of 0', async () => {
  const db = await fresh();
  await seedCategory(db);
  const plan = (cents: number) => db.prepare("INSERT OR REPLACE INTO budget_plans (month, category_id, planned_cents, updated_at) VALUES ('2026-12', 'c1', ?, 'x')").bind(cents).run();
  assert.throws(() => plan(-1), /CHECK/);
  assert.throws(() => plan(1_000_000_001), /CHECK/);
  await plan(0);
  await plan(1_000_000_000);
  await db.prepare("INSERT INTO budget_transactions (id, source, amount_cents, date, budget_month, created_at, updated_at) VALUES ('t1', 'manual', 500, '2026-12-01', '2026-12', 'x', 'x')").run();
  const part = (cents: number) => db.prepare("INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (lower(hex(randomblob(4))), 't1', 'c1', ?)").bind(cents).run();
  assert.throws(() => part(0), /CHECK/);
  await part(500);
  await part(-100); // money in is a negative part
});

test('MG-03 enumerated columns refuse unknown values; deleting a transaction removes its parts', async () => {
  const db = await fresh();
  await seedCategory(db);
  assert.throws(() => db.prepare("INSERT INTO budget_groups (id, name, kind, created_at, updated_at) VALUES ('g9', 'X', 'other', 'x', 'x')").run(), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO budget_transactions (id, source, amount_cents, date, budget_month, state, created_at, updated_at) VALUES ('t9', 'manual', 1, 'd', 'm', 'weird', 'x', 'x')").run(), /CHECK/);
  await db.prepare("INSERT INTO budget_transactions (id, source, amount_cents, date, budget_month, created_at, updated_at) VALUES ('t1', 'manual', 500, '2026-12-01', '2026-12', 'x', 'x')").run();
  await db.prepare("INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES ('s1', 't1', 'c1', 500)").run();
  await db.prepare("DELETE FROM budget_transactions WHERE id = 't1'").run();
  assert.equal((await db.prepare('SELECT count(*) AS n FROM budget_splits').first<{ n: number }>())!.n, 0);
});
