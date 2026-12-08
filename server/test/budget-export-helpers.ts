// Helpers for the Release 3 tests (export, import, delete all, privacy of imported data). Not a *.test.ts file.
// A family with Budget on and a bit of everything: groups, categories, a plan, a rule, a connected bank with accounts,
// and transactions with parts, notes and a pending row. The Plaid ids, token and PIN hash are obvious fakes.
import assert from 'node:assert/strict';
import { budgetAad, sealText } from '../src/budget/seal.ts';
import { txn, ADMIN, TEST_PIN, type BudgetSetup } from './budget-helpers.ts';
import { addConnection, importSetup, TOKEN } from './budget-import-helpers.ts';

export const SENTINEL = { merchant: 'SENTINEL-MERCHANT', note: 'SENTINEL-NOTE', rule: 'SENTINEL-RULE' };
export { TOKEN };

export async function richFamily(opts: { plaid?: boolean } = {}) {
  const { s, ...ids } = await importSetup({ plaid: opts.plaid ?? true });
  const conn = await addConnection(s, { firstImportDone: true, nextSyncAt: null, status: 'ok' });
  const at = '2026-12-01T00:00:00.000Z';
  await s.db.batch([
    s.db.prepare("INSERT INTO budget_months (month, started, created_at) VALUES ('2026-12', 'zero', ?)").bind(at),
    s.db.prepare("INSERT INTO budget_plans (month, category_id, planned_cents, updated_at) VALUES ('2026-12', ?, 500000, ?), ('2026-12', ?, 40000, ?)").bind(ids.pay, at, ids.food, at),
    s.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetConnectionsCreated', '3'), ('budgetPlaidUserId', 'plaid-user-fake-0001')"),
  ]);
  assert.equal((await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, ADMIN)).status, 204);
  const pinHash = (await s.db.prepare("SELECT value FROM settings WHERE key = 'budgetPinHash'").first<{ value: string }>())!.value;
  const rule = 'rule-1';
  await s.db.prepare("INSERT INTO budget_rules (id, field, match, pattern, outcome, category_id, account_id, sort, enabled, created_at, updated_at) VALUES (?, 'merchant', 'contains', ?, 'category', ?, ?, 0, 1, ?, ?)")
    .bind(rule, await sealText(s.env, SENTINEL.rule, budgetAad('budget_rules', rule, 'pattern')), ids.food, conn.checking.id, at, at).run();
  const bought = await txn(s, { id: 'tx-bought', accountId: conn.checking.id, amountCents: 4250, date: '2026-12-08', name: 'LUIGIS PIZZA #12', merchant: SENTINEL.merchant, note: SENTINEL.note, splits: [{ categoryId: ids.food, amountCents: 2250 }, { categoryId: ids.fun, amountCents: 2000 }] });
  const pay = await txn(s, { id: 'tx-pay', accountId: conn.checking.id, amountCents: -250000, date: '2026-12-05', name: 'ACME PAYROLL', splits: [{ categoryId: ids.pay, amountCents: -250000 }], sortedBy: 'rule', ruleId: rule });
  const open = await txn(s, { id: 'tx-open', accountId: conn.visa.id, amountCents: 1999, date: '2026-12-09', name: 'SUNNY STREAMING' });
  const pending = await txn(s, { id: 'tx-pending', accountId: conn.visa.id, amountCents: 4000, date: '2026-12-10', name: 'CORNER MARKET', pending: true });
  const byHand = await txn(s, { id: 'tx-hand', accountId: null, source: 'manual', amountCents: 1200, date: '2026-12-06', name: 'Bake sale', splits: [{ categoryId: ids.fun, amountCents: 1200 }], createdBy: s.alex.id });
  return { s, ...ids, conn, rule, pinHash, tx: { bought, pay, open, pending, byHand } };
}

/** `GET /api/export` as the setup key (a grown-up's own device as far as Budget is concerned). */
export async function exportAs(s: BudgetSetup, key = ADMIN) {
  const r = await s.req('/api/export', 'GET', undefined, key);
  return r;
}
