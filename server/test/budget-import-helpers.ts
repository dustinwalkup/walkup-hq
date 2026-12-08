// Helpers for the Release 2 import tests (budget-sync, budget-health, budget-webhook, budget-transfers-api, ...). Not a
// *.test.ts file. Builds a family with Budget on, Plaid keys (fake), a start month, categories and a connected bank with
// a checking and a credit card account, and Plaid sync pages in the shape /transactions/sync answers.
import type { PlaidTransaction, SyncPage } from '../src/budget/plaid.ts';
import { budgetAad, sealText } from '../src/budget/seal.ts';
import { seedMonth, setupBudget, TEST_ENCRYPTION_KEY, type BudgetOpts, type BudgetSetup } from './budget-helpers.ts';

export const NOW = new Date('2026-12-10T12:00:00.000Z');
export const TOKEN = 'access-sandbox-fake-0001';
export { TEST_ENCRYPTION_KEY };

export type Conn = { id: string; checking: { id: string; plaid: string }; visa: { id: string; plaid: string }; savings: { id: string; plaid: string } };

/** A family with Budget on, a start month of December 2026, and the categories from `seedMonth` (Pay, Food, Fun). */
export async function importSetup(opts: BudgetOpts = {}) {
  const s = await setupBudget({ plaid: true, ...opts });
  await s.db.batch([
    s.db.prepare("INSERT INTO settings (key, value) VALUES ('budgetStartMonth', '2026-12'), ('budgetTurnedOnMonth', '2026-12')"),
  ]);
  const seeded = await seedMonth(s, 0);
  return { s, ...seeded.ids };
}

/** A bank connection that is due now, with a checking, a credit card and a savings account (savings isn't a budget account). */
export async function addConnection(s: BudgetSetup, o: { id?: string; status?: string; nextSyncAt?: string | null; cursor?: string | null; updateStart?: string | null; failures?: number; firstImportDone?: boolean; itemId?: string; env?: string } = {}): Promise<Conn> {
  const id = o.id ?? 'conn-1';
  const suffix = id === 'conn-1' ? '' : `-${id}`;
  const at = '2026-12-01T00:00:00.000Z';
  await s.db.prepare(`INSERT INTO budget_connections (id, env, plaid_item_id, institution_id, institution_name, access_token, cursor, update_start_cursor, status, failures, next_sync_at, first_import_done, created_at, updated_at)
    VALUES (?, ?, ?, 'ins_fake', 'Chase', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, o.env ?? 'sandbox', o.itemId ?? `item-${id}`, await sealText(s.env, TOKEN, budgetAad('budget_connections', id, 'access_token')), o.cursor ?? null, o.updateStart ?? null, o.status ?? 'importing', o.failures ?? 0,
      o.nextSyncAt === undefined ? '2026-12-10T11:00:00.000Z' : o.nextSyncAt, o.firstImportDone ? 1 : 0, at, at).run();
  const acct = (key: string, name: string, type: string, subtype: string, inBudget: number, sort: number) =>
    s.db.prepare(`INSERT INTO budget_accounts (id, connection_id, plaid_account_id, institution_name, name, mask, type, subtype, in_budget, sort, created_at, updated_at)
      VALUES (?, ?, ?, 'Chase', ?, '1234', ?, ?, ?, ?, ?, ?)`).bind(`acct-${key}${suffix}`, id, `pa-${key}${suffix}`, name, type, subtype, inBudget, sort, at, at);
  await s.db.batch([acct('checking', 'Checking', 'depository', 'checking', 1, 0), acct('visa', 'Visa', 'credit', 'credit card', 1, 1), acct('savings', 'Savings', 'depository', 'savings', 0, 2)]);
  return { id, checking: { id: `acct-checking${suffix}`, plaid: `pa-checking${suffix}` }, visa: { id: `acct-visa${suffix}`, plaid: `pa-visa${suffix}` }, savings: { id: `acct-savings${suffix}`, plaid: `pa-savings${suffix}` } };
}

let counter = 0;
/** A transaction as Plaid's /transactions/sync lists it. */
export const ptx = (o: Partial<PlaidTransaction> & { amount: number; account_id: string }): PlaidTransaction => ({
  transaction_id: `tx-${++counter}`, date: '2026-12-10', pending: false, name: 'TEST PURCHASE', merchant_name: null, ...o,
});

/** One sync page. */
export const syncPage = (o: Partial<SyncPage> & { next?: string } = {}): SyncPage => ({ added: [], modified: [], removed: [], next_cursor: o.next ?? 'cursor-1', has_more: false, ...o });

export async function connRow(s: BudgetSetup, id = 'conn-1') {
  return (await s.db.prepare('SELECT * FROM budget_connections WHERE id = ?').bind(id).first<Record<string, any>>())!;
}
export async function txRows(s: BudgetSetup) {
  return (await s.db.prepare('SELECT * FROM budget_transactions ORDER BY plaid_transaction_id, id').all<Record<string, any>>()).results;
}
export async function txByPlaid(s: BudgetSetup, plaidId: string) {
  return s.db.prepare('SELECT * FROM budget_transactions WHERE plaid_transaction_id = ?').bind(plaidId).first<Record<string, any>>();
}
export async function splitsOf(s: BudgetSetup, id: string) {
  return (await s.db.prepare('SELECT category_id, amount_cents FROM budget_splits WHERE transaction_id = ? ORDER BY rowid').bind(id).all<{ category_id: string; amount_cents: number }>()).results.map((r) => ({ ...r }));
}
