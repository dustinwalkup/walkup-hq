// Tasks 9.2 and 9.7 end to end (test plan TR-01, TR-04, TR-05, TR-09, TR-10, TR-12): transfers and card payments through the
// importer and the API, and undoing a match.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runBudgetSync } from '../src/budget/sync.ts';
import type { Env } from '../src/env.ts';
import { plaidFake } from './budget-helpers.ts';
import { NOW, addConnection, importSetup, ptx, syncPage, txByPlaid } from './budget-import-helpers.ts';

const HOUR = 60 * 60_000;
const later = (n: number) => new Date(NOW.getTime() + n * 7 * HOUR);
const CARD = { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' };
const TRANSFER_OUT = { primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_SAVINGS' };
const TRANSFER_IN = { primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_SAVINGS' };

const monthView = async (s: any) => (await s.req('/api/budget/months/2026-12')).json;
const listAll = async (s: any) => (await s.req('/api/budget/transactions?month=2026-12')).json.transactions as any[];
const spent = (view: any, id: string) => view.groups.flatMap((g: any) => g.categories).find((c: any) => c.id === id).spentCents;

test('TR-01 and TR-12: paying the credit card is not counted twice (Appendix A): both sides Not in budget, linked as "Card payment", no category changes', async () => {
  const { s, food } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'buy', account_id: c.visa.plaid, amount: 500, name: 'COSTCO', date: '2026-12-03' })] }));
    await runBudgetSync(s.env, NOW);
    const buy = (await txByPlaid(s, 'buy'))!;
    await s.req(`/api/budget/transactions/${buy.id}`, 'PATCH', { version: buy.version, splits: [{ categoryId: food, amountCents: 50000 }] });
    const before = await monthView(s);
    f.reply('/transactions/sync', syncPage({ next: 'c2', added: [
      ptx({ transaction_id: 'out', account_id: c.checking.plaid, amount: 500, name: 'CHASE CARD PAYMENT', date: '2026-12-08', personal_finance_category: CARD }),
      ptx({ transaction_id: 'in', account_id: c.visa.plaid, amount: -500, name: 'PAYMENT THANK YOU', date: '2026-12-10' }),
    ] }));
    await runBudgetSync(s.env, later(1));
    const rows = await listAll(s);
    const pair = rows.filter((r) => r.linkKind);
    assert.equal(pair.length, 2);
    assert.deepEqual(pair.map((r) => [r.state, r.linkKind, r.sortedBy]), [['excluded', 'card_payment', 'transfer'], ['excluded', 'card_payment', 'transfer']]);
    const after = await monthView(s);
    assert.equal(spent(after, food), 50000);
    assert.deepEqual([after.toSort, after.groups], [before.toSort, before.groups]);
  } finally { f.restore(); }
});

test('TR-04: a payment to a card that is not connected stays Uncategorized with the hint and counts in To sort (Appendix A)', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'amex', account_id: c.checking.plaid, amount: 300, name: 'AMEX EPAYMENT', personal_finance_category: CARD })] }));
    await runBudgetSync(s.env, NOW);
    const row = (await listAll(s))[0];
    assert.deepEqual([row.state, row.hint, row.linkKind], ['uncategorized', 'card_payment', null]);
    assert.deepEqual((await monthView(s)).toSort, { count: 1, cents: 30000 });
  } finally { f.restore(); }
});

test('TR-03: a $50 Venmo payment and an unrelated $50 deposit in another bank account stay in the budget (Appendix A)', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const d = await addConnection(s, { id: 'conn-2', firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ account_id: c.checking.plaid, amount: 50, name: 'VENMO', date: '2026-12-05' })] }));
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ account_id: d.checking.plaid, amount: -50, name: 'MOBILE DEPOSIT', date: '2026-12-08' })] }));
    await runBudgetSync(s.env, NOW);
    await runBudgetSync(s.env, NOW);
    const rows = await listAll(s);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.state === 'uncategorized' && !r.linkKind));
  } finally { f.restore(); }
});

test('TR-05: the other side arrives on a later page, 4 days on, and is matched then', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 120, name: 'TRANSFER TO SAVINGS', date: '2026-12-05', personal_finance_category: TRANSFER_OUT })] }));
    await runBudgetSync(s.env, NOW);
    assert.equal((await txByPlaid(s, 'a'))!.state, 'uncategorized');
    f.reply('/transactions/sync', syncPage({ next: 'c2', added: [ptx({ transaction_id: 'b', account_id: c.savings.plaid, amount: -120, name: 'TRANSFER FROM CHECKING', date: '2026-12-09', personal_finance_category: TRANSFER_IN })] }));
    await runBudgetSync(s.env, later(1));
    const [a, b] = [(await txByPlaid(s, 'a'))!, (await txByPlaid(s, 'b'))!];
    assert.deepEqual([a.state, b.state, a.link_kind, a.sorted_by], ['excluded', 'excluded', 'transfer', 'transfer']);
    assert.ok(a.link_id && a.link_id === b.link_id);
    assert.equal((await monthView(s)).toSort.count, 0);
  } finally { f.restore(); }
});

test('TR-06: the other side 6 days later is not matched', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 120, date: '2026-12-02', personal_finance_category: TRANSFER_OUT })] }));
    f.reply('/transactions/sync', syncPage({ next: 'c2', added: [ptx({ transaction_id: 'b', account_id: c.savings.plaid, amount: -120, date: '2026-12-08', personal_finance_category: TRANSFER_IN })] }));
    await runBudgetSync(s.env, NOW);
    await runBudgetSync(s.env, later(1));
    assert.deepEqual([(await txByPlaid(s, 'a'))!.state, (await txByPlaid(s, 'b'))!.state], ['uncategorized', 'uncategorized']);
  } finally { f.restore(); }
});

test('TR-08: a counterpart a person already sorted is not used, and one sorted between the read and the write undoes the match', async () => {
  const { s, food } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 120, date: '2026-12-05', personal_finance_category: TRANSFER_OUT })] }));
    await runBudgetSync(s.env, NOW);
    const a = (await txByPlaid(s, 'a'))!;
    f.reply('/transactions/sync', syncPage({ next: 'c2', added: [ptx({ transaction_id: 'b', account_id: c.savings.plaid, amount: -120, date: '2026-12-06', personal_finance_category: TRANSFER_IN })] }));
    let n = 0;
    const racing = { ...s.db, prepare: s.db.prepare.bind(s.db), batch: async (st: any) => {
      if (++n === 2) await s.db.batch([
        s.db.prepare("UPDATE budget_transactions SET state = 'categorized', sorted_by = 'person', version = version + 1 WHERE id = ?").bind(a.id),
        s.db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (?, ?, ?, 12000)').bind('sp1', a.id, food),
      ]);
      return s.db.batch(st);
    } } as unknown as typeof s.db;
    await runBudgetSync({ ...s.env, DB: racing } as Env, later(1));
    const [after, b] = [(await txByPlaid(s, 'a'))!, (await txByPlaid(s, 'b'))!];
    assert.deepEqual([after.state, after.link_id, b.state, b.link_id, b.sorted_by], ['categorized', null, 'uncategorized', null, null], 'no half-matched pair');
  } finally { f.restore(); }
});

test('TR-09: Undo match sends both sides back to Uncategorized, and they are not matched again', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [
      ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 500, date: '2026-12-08', personal_finance_category: CARD }),
      ptx({ transaction_id: 'b', account_id: c.visa.plaid, amount: -500, date: '2026-12-09' }),
    ] }));
    await runBudgetSync(s.env, NOW);
    const a = (await txByPlaid(s, 'a'))!;
    const r = await s.req(`/api/budget/transactions/${a.id}/unlink`, 'POST');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.transactions.length, 2);
    assert.ok(r.json.transactions.every((t: any) => t.state === 'uncategorized' && t.linkKind === null));
    assert.equal((await monthView(s)).toSort.count, 2);
    // Another page arrives: they are not matched again.
    f.reply('/transactions/sync', syncPage({ next: 'c2', added: [ptx({ transaction_id: 'c', account_id: c.checking.plaid, amount: 9, date: '2026-12-09' })] }));
    await runBudgetSync(s.env, later(1));
    assert.deepEqual([(await txByPlaid(s, 'a'))!.state, (await txByPlaid(s, 'b'))!.state, (await txByPlaid(s, 'a'))!.link_id], ['uncategorized', 'uncategorized', null]);
    // And the same page replayed doesn't match them either.
    assert.equal((await s.req(`/api/budget/transactions/${a.id}/unlink`, 'POST')).status, 400, 'nothing left to undo');
  } finally { f.restore(); }
});

test('Undo match: unknown ids are 404, and a row that was never matched is a plain 400', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 5 })] }));
    await runBudgetSync(s.env, NOW);
    assert.equal((await s.req('/api/budget/transactions/nope/unlink', 'POST')).status, 404);
    const r = await s.req(`/api/budget/transactions/${(await txByPlaid(s, 'a'))!.id}/unlink`, 'POST');
    assert.deepEqual([r.status, r.json.error], [400, "This transaction isn't matched with another one."]);
  } finally { f.restore(); }
});

test('TR-10: a transfer into savings put in a spending category counts like spending there; undoing the match keeps that choice', async () => {
  const { s, fun } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [
      ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 200, name: 'TRANSFER TO SAVINGS', date: '2026-12-05', personal_finance_category: TRANSFER_OUT }),
      ptx({ transaction_id: 'b', account_id: c.savings.plaid, amount: -200, name: 'TRANSFER FROM CHECKING', date: '2026-12-05', personal_finance_category: TRANSFER_IN }),
    ] }));
    await runBudgetSync(s.env, NOW);
    const [a, b] = [(await txByPlaid(s, 'a'))!, (await txByPlaid(s, 'b'))!];
    assert.equal(spent(await monthView(s), fun), 0);
    const sorted = await s.req(`/api/budget/transactions/${a.id}`, 'PATCH', { version: a.version, splits: [{ categoryId: fun, amountCents: 20000 }] });
    assert.equal(sorted.status, 200, JSON.stringify(sorted.json));
    assert.equal(spent(await monthView(s), fun), 20000, 'it counts as spending in "Emergency fund"');
    const r = await s.req(`/api/budget/transactions/${a.id}/unlink`, 'POST');
    assert.equal(r.status, 200);
    const [a2, b2] = [(await txByPlaid(s, 'a'))!, (await txByPlaid(s, 'b'))!];
    assert.deepEqual([a2.state, a2.link_id, b2.state, b2.link_id], ['categorized', null, 'uncategorized', null]);
    assert.equal(spent(await monthView(s), fun), 20000);
    void b;
  } finally { f.restore(); }
});

test('TR-11: nothing the importer does sets Not in budget except a matched pair or a rule', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [
      ptx({ account_id: c.checking.plaid, amount: 300, name: 'AMEX EPAYMENT', personal_finance_category: CARD }),
      ptx({ account_id: c.checking.plaid, amount: 40, name: 'TRANSFER OUT', personal_finance_category: TRANSFER_OUT }),
      ptx({ account_id: c.visa.plaid, amount: -15, name: 'REFUND' }),
      ptx({ account_id: c.checking.plaid, amount: -900, name: 'PAYCHECK' }),
      ptx({ account_id: c.visa.plaid, amount: 12, name: 'COFFEE' }),
    ] }));
    await runBudgetSync(s.env, NOW);
    const rows = await listAll(s);
    assert.equal(rows.length, 5);
    assert.ok(rows.every((r) => r.state === 'uncategorized'));
  } finally { f.restore(); }
});

test('when the bank removes one side of a matched pair, the other side goes back to Uncategorized', async () => {
  const { s } = await importSetup();
  const c = await addConnection(s, { firstImportDone: true });
  const f = plaidFake();
  try {
    f.reply('/transactions/sync', syncPage({ next: 'c1', added: [
      ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 500, date: '2026-12-08', personal_finance_category: CARD }),
      ptx({ transaction_id: 'b', account_id: c.visa.plaid, amount: -500, date: '2026-12-09' }),
    ] }));
    await runBudgetSync(s.env, NOW);
    f.reply('/transactions/sync', syncPage({ next: 'c2', removed: [{ transaction_id: 'a' }] }));
    await runBudgetSync(s.env, later(1));
    assert.equal(await txByPlaid(s, 'a'), null);
    const b = (await txByPlaid(s, 'b'))!;
    assert.deepEqual([b.state, b.link_id, b.link_kind], ['uncategorized', null, null]);
  } finally { f.restore(); }
});
