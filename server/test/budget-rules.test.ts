// Task 3.2: merchant rules, pure (test plan 5.5, RU-01 to RU-06).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkSplits } from '../src/budget/math.ts';
import { splitErrorText, classifyByRules, ruleMatches, normalizeText, canRuleSort, activeRules, type Rule, type RuleTarget } from '../src/budget/classify.ts';

const rule = (o: Partial<Rule> = {}): Rule => ({ id: 'r1', field: 'merchant', match: 'is', pattern: 'Target', outcome: 'category', categoryId: 'household', accountId: null, ...o });
const row = (o: Partial<RuleTarget> = {}): RuleTarget => ({ accountId: 'visa', name: 'TARGET 00012', merchant: 'TARGET', amountCents: 6000, state: 'uncategorized', sortedBy: null, ...o });

test('RU-01 "is" and "contains" ignore case, spacing, on merchant or description', () => {
  assert.equal(ruleMatches(rule(), row()), true, 'is, TARGET vs Target');
  assert.equal(ruleMatches(rule(), row({ merchant: 'Target Optical' })), false, 'is is the whole text');
  assert.equal(ruleMatches(rule({ field: 'description', match: 'contains', pattern: 'costco' }), row({ name: 'COSTCO WHSE #123', merchant: null })), true);
  assert.equal(ruleMatches(rule({ match: 'contains', pattern: 'luigi pizza' }), row({ merchant: 'LUIGI  PIZZA east' })), true, 'spacing is collapsed');
  assert.equal(ruleMatches(rule({ field: 'merchant' }), row({ merchant: null })), false, 'no merchant, no match on merchant');
  assert.equal(ruleMatches(rule({ pattern: '   ' }), row()), false, 'an empty pattern never matches');
  assert.equal(normalizeText('  Ünï   Cafe '), 'ünï cafe');
});

test('RU-02 a rule for one account does not match a row on another', () => {
  assert.equal(ruleMatches(rule({ accountId: 'visa' }), row()), true);
  assert.equal(ruleMatches(rule({ accountId: 'visa' }), row({ accountId: 'checking' })), false);
  assert.equal(ruleMatches(rule({ accountId: 'visa' }), row({ accountId: null })), false, 'a hand-made row has no account');
  assert.equal(ruleMatches(rule({ accountId: null }), row({ accountId: null })), true);
});

test('RU-03 the first matching rule in order wins', () => {
  const rules = [rule({ id: 'a', categoryId: 'one', pattern: 'nope' }), rule({ id: 'b', categoryId: 'two' }), rule({ id: 'c', categoryId: 'three' })];
  assert.deepEqual(classifyByRules(rules, row()), { ruleId: 'b', state: 'categorized', categoryId: 'two', sortedBy: 'rule' });
});

test('"Not in budget" outcome sorts the row to excluded with no category', () => {
  assert.deepEqual(classifyByRules([rule({ outcome: 'excluded', categoryId: null })], row()), { ruleId: 'r1', state: 'excluded', categoryId: null, sortedBy: 'rule' });
});

test('RU-04 a rule never touches a row sorted by a person (or anything already chosen)', () => {
  assert.equal(classifyByRules([rule()], row({ state: 'categorized', sortedBy: 'person' })), null);
  assert.equal(classifyByRules([rule()], row({ state: 'excluded', sortedBy: 'person' })), null);
  assert.equal(classifyByRules([rule()], row({ state: 'categorized', sortedBy: 'carried' })), null);
  assert.equal(classifyByRules([rule()], row({ state: 'excluded', sortedBy: 'transfer' })), null);
  assert.equal(canRuleSort(row()), true);
  assert.equal(canRuleSort(row({ state: 'categorized', sortedBy: 'rule' })), true, 'a row a rule sorted may be re-sorted by a rule');
  assert.equal(canRuleSort(row({ state: 'categorized', sortedBy: 'rule' }), { onlyUncategorized: true }), false, 'import only touches unsorted rows');
});

test('RU-05 a refund from the merchant lands where its purchases do', () => {
  assert.equal(classifyByRules([rule()], row({ amountCents: -2000 }))?.categoryId, 'household');
});

test('a rule into an income category skips money out and falls to the next rule', () => {
  const rules = [rule({ id: 'a', categoryId: 'pay' }), rule({ id: 'b', categoryId: 'household' })];
  const income = new Set(['pay']);
  assert.equal(classifyByRules(rules, row({ amountCents: 6000 }), { incomeCategoryIds: income })?.ruleId, 'b');
  assert.equal(classifyByRules(rules, row({ amountCents: -6000 }), { incomeCategoryIds: income })?.ruleId, 'a');
});

test('RU-06 a disabled rule, or one whose category is archived or gone, never matches', () => {
  const rows = [
    { ...rule({ id: 'a' }), enabled: false },
    { ...rule({ id: 'b', categoryId: 'old' }), enabled: true },
    { ...rule({ id: 'c', categoryId: null }), enabled: true },
    { ...rule({ id: 'd', outcome: 'excluded', categoryId: null }), enabled: true },
    { ...rule({ id: 'e', categoryId: 'household' }), enabled: true },
  ];
  assert.deepEqual(activeRules(rows, new Set(['old'])).map((r) => r.id), ['d', 'e']);
  assert.equal(classifyByRules(activeRules(rows.slice(0, 3), new Set(['old'])), row()), null);
});

test('RU-12/13 the words of a refused split: the difference, and income categories', () => {
  const text = (amountCents: number, splits: { categoryId: string; amountCents: number }[]) => {
    const r = checkSplits({ amountCents, splits, incomeCategoryIds: new Set(['pay']) });
    return r.ok ? null : splitErrorText(r, amountCents);
  };
  assert.equal(text(4800, [{ categoryId: 'a', amountCents: 3000 }, { categoryId: 'b', amountCents: 1799 }]), 'The parts add up to $47.99; the purchase is $48.00 ($0.01 left).');
  assert.equal(text(4800, [{ categoryId: 'a', amountCents: 5000 }]), 'The parts add up to $50.00; the purchase is $48.00 ($2.00 too much).');
  assert.equal(text(4800, [{ categoryId: 'pay', amountCents: 4800 }]), 'Income categories only take money coming in.');
  assert.equal(text(4800, [{ categoryId: 'a', amountCents: 0 }]), 'Every part needs an amount.');
  assert.equal(text(4800, []), 'Pick at least one category.');
});
