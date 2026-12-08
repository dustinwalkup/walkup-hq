// Task 9.2 (test plan TR-01 to TR-07, TR-11): matching transfers and card payments, pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysBetween, hintFromCategory, matchTransfers, type TransferRow } from '../src/budget/transfers.ts';

const row = (o: Partial<TransferRow> & { id: string; accountId: string; amountCents: number }): TransferRow => ({ isCredit: false, date: '2026-12-10', hint: null, ...o });

test('TR-01: a hinted payment out of checking and the same amount in on the card 2 days later are a card payment', () => {
  const out = row({ id: 'a', accountId: 'checking', amountCents: 50000, date: '2026-12-10', hint: 'card_payment' });
  const arrives = row({ id: 'b', accountId: 'visa', isCredit: true, amountCents: -50000, date: '2026-12-12' });
  assert.deepEqual(matchTransfers([out], [out, arrives]), [{ a: 'a', b: 'b', kind: 'card_payment' }]);
});

test('TR-02: money arriving on a credit card counts as a hint on its own', () => {
  const out = row({ id: 'a', accountId: 'checking', amountCents: 30000 });
  const arrives = row({ id: 'b', accountId: 'visa', isCredit: true, amountCents: -30000, date: '2026-12-11' });
  assert.deepEqual(matchTransfers([arrives], [out, arrives]), [{ a: 'b', b: 'a', kind: 'card_payment' }]);
});

test('a hinted move between a checking and a savings account is a transfer', () => {
  const out = row({ id: 'a', accountId: 'checking', amountCents: 20000, hint: 'transfer' });
  const inn = row({ id: 'b', accountId: 'savings', amountCents: -20000, hint: 'transfer', date: '2026-12-10' });
  assert.deepEqual(matchTransfers([out, inn], [out, inn]), [{ a: 'a', b: 'b', kind: 'transfer' }]);
});

test('TR-03: equal and opposite amounts with no hint on either side are never matched (the Venmo case)', () => {
  const venmo = row({ id: 'a', accountId: 'checking', amountCents: 5000, date: '2026-12-10' });
  const deposit = row({ id: 'b', accountId: 'wells', amountCents: -5000, date: '2026-12-13' });
  assert.deepEqual(matchTransfers([venmo, deposit], [venmo, deposit]), []);
});

test('money arriving on a credit card is not a hint for a payment going the other way (a purchase is not a payment)', () => {
  // The card is charged $40 (money out on the card); checking receives $40 with no hint: nothing to match.
  const charge = row({ id: 'a', accountId: 'visa', isCredit: true, amountCents: 4000 });
  const inn = row({ id: 'b', accountId: 'checking', amountCents: -4000 });
  assert.deepEqual(matchTransfers([charge, inn], [charge, inn]), []);
});

test('the same account, a different amount, or more than 5 days apart is not a match (TR-06)', () => {
  const a = row({ id: 'a', accountId: 'checking', amountCents: 1000, hint: 'transfer' });
  assert.deepEqual(matchTransfers([a], [a, row({ id: 'b', accountId: 'checking', amountCents: -1000 })]), [], 'same account');
  assert.deepEqual(matchTransfers([a], [a, row({ id: 'b', accountId: 'x', amountCents: -1001 })]), [], 'different amount');
  assert.deepEqual(matchTransfers([a], [a, row({ id: 'b', accountId: 'x', amountCents: -1000, date: '2026-12-16' })]), [], '6 days');
  assert.equal(matchTransfers([a], [a, row({ id: 'b', accountId: 'x', amountCents: -1000, date: '2026-12-15' })]).length, 1, '5 days (TR-05)');
  assert.equal(matchTransfers([a], [a, row({ id: 'b', accountId: 'x', amountCents: -1000, date: '2026-12-05' })]).length, 1, '5 days before');
});

test('TR-07: the nearest date wins, then the lowest id', () => {
  const out = row({ id: 'a', accountId: 'checking', amountCents: 9000, hint: 'transfer', date: '2026-12-10' });
  const far = row({ id: 'b1', accountId: 'x', amountCents: -9000, date: '2026-12-14' });
  const near = row({ id: 'b2', accountId: 'x', amountCents: -9000, date: '2026-12-11' });
  assert.deepEqual(matchTransfers([out], [out, far, near]), [{ a: 'a', b: 'b2', kind: 'transfer' }]);
  const tie1 = row({ id: 'z9', accountId: 'x', amountCents: -9000, date: '2026-12-12' });
  const tie2 = row({ id: 'c1', accountId: 'y', amountCents: -9000, date: '2026-12-08' });
  assert.deepEqual(matchTransfers([out], [out, tie1, tie2]), [{ a: 'a', b: 'c1', kind: 'transfer' }]);
});

test('a row is in at most one pair, whatever order the bank listed them in', () => {
  const o1 = row({ id: 'o1', accountId: 'c', amountCents: 700, hint: 'transfer', date: '2026-12-10' });
  const o2 = row({ id: 'o2', accountId: 'c', amountCents: 700, hint: 'transfer', date: '2026-12-10' });
  const i1 = row({ id: 'i1', accountId: 's', amountCents: -700, date: '2026-12-10' });
  const forward = matchTransfers([o1, o2], [o1, o2, i1]);
  const backward = matchTransfers([o2, o1], [i1, o2, o1]);
  assert.deepEqual(forward, backward);
  assert.equal(forward.length, 1);
});

test('hintFromCategory: transfers and card payments hint; deposits, income and shopping do not', () => {
  assert.equal(hintFromCategory({ primary: 'TRANSFER_OUT', detailed: 'TRANSFER_OUT_ACCOUNT_TRANSFER' }), 'transfer');
  assert.equal(hintFromCategory({ primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_SAVINGS' }), 'transfer');
  assert.equal(hintFromCategory({ primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' }), 'card_payment');
  assert.equal(hintFromCategory({ primary: 'TRANSFER_IN', detailed: 'TRANSFER_IN_DEPOSIT' }), null);
  assert.equal(hintFromCategory({ primary: 'INCOME', detailed: 'INCOME_WAGES' }), null);
  assert.equal(hintFromCategory({ primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CAR_PAYMENT' }), null);
  assert.equal(hintFromCategory(null), null);
});

test('daysBetween counts calendar days across month ends', () => {
  assert.equal(daysBetween('2026-12-30', '2027-01-02'), 3);
  assert.equal(daysBetween('2026-12-10', '2026-12-05'), -5);
});
