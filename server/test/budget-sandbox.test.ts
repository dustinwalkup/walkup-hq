// Task 7.3: one real round trip against Plaid's SANDBOX (test plan SB-01). Never runs in CI or in a plain
// `npm test`: it needs PLAID_SANDBOX_TESTS=1 and sandbox keys. By hand, from server/:
//   PLAID_SANDBOX_TESTS=1 npm test -- test/budget-sandbox.test.ts
// The keys come from the environment, or, when unset, from server/.dev.vars (gitignored) read here
// without printing or copying them. Only a sandbox key ever works: PLAID_ENV is forced to `sandbox`.
// No real bank or money is involved. The Item it makes is removed at the end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PlaidError, createLinkToken, exchangePublicToken, getAccounts, getLinkToken, removeItem, syncTransactions,
} from '../src/budget/plaid.ts';
import { keepAccounts } from '../src/budget/connect.ts';
import { applyPage } from '../src/budget/apply.ts';
import type { Env } from '../src/env.ts';

const keysFromFile = (): Record<string, string> => {
  try {
    const out: Record<string, string> = {};
    for (const line of readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').split('\n')) {
      const m = /^\s*(PLAID_CLIENT_ID|PLAID_SECRET)\s*=\s*(.*?)\s*$/.exec(line);
      if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
    return out;
  } catch { return {}; }
};

const GATED = process.env.PLAID_SANDBOX_TESTS === '1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('SB-01: link token, a user_good sign-in, exchange, accounts, one sync page, remove the Item (Plaid sandbox)', { skip: !GATED && 'set PLAID_SANDBOX_TESTS=1 to run against the Plaid sandbox', timeout: 120_000 }, async () => {
  const file = process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET ? {} : keysFromFile();
  const clientId = process.env.PLAID_CLIENT_ID ?? file.PLAID_CLIENT_ID;
  const secret = process.env.PLAID_SECRET ?? file.PLAID_SECRET;
  assert.ok(clientId && secret, 'PLAID_CLIENT_ID and PLAID_SECRET (sandbox) are needed in the environment or server/.dev.vars');
  const env = { PLAID_CLIENT_ID: clientId, PLAID_SECRET: secret, PLAID_ENV: 'sandbox' } as unknown as Env;
  const auth = (accessToken: string) => ({ accessToken, connectionEnv: 'sandbox' });

  // 1. A Hosted Link token, as POST /connect makes it.
  const link = await createLinkToken(env, { clientUserId: `kinwall-sandbox-test-${crypto.randomUUID()}`, daysRequested: 30 });
  assert.ok(/^link-sandbox-/.test(link.linkToken), 'a sandbox link token'); // not assert.match: a failure would print the value
  assert.ok(/^https:\/\/.+/.test(link.hostedLinkUrl), 'a Hosted Link URL');
  // Nobody opened the page, so there is no session yet: the shape POST /check reads.
  assert.deepEqual((await getLinkToken(env, link.linkToken)).sessions.filter((s) => s.finished_at), []);

  // 2. The sign-in itself needs a browser. Sandbox's own shortcut gives the public token the page would give after `user_good`.
  const made = await fetch('https://sandbox.plaid.com/sandbox/public_token/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'PLAID-CLIENT-ID': clientId, 'PLAID-SECRET': secret },
    body: JSON.stringify({ institution_id: 'ins_109508', initial_products: ['transactions'], options: { override_username: 'user_good', override_password: 'pass_good' } }),
  });
  assert.equal(made.status, 200, 'the sandbox shortcut answered');
  const publicToken = ((await made.json()) as { public_token?: string }).public_token;
  assert.ok(/^public-sandbox-/.test(String(publicToken)), 'a sandbox public token');

  let accessToken: string | null = null;
  try {
    // 3. Exchange, then the accounts, as finishing a connection does.
    const ex = await exchangePublicToken(env, publicToken!);
    accessToken = ex.accessToken;
    assert.ok(/^access-sandbox-/.test(ex.accessToken), 'a sandbox access token');
    assert.ok(ex.itemId);
    const accounts = await getAccounts(env, auth(ex.accessToken));
    assert.ok(accounts.length > 0);
    assert.ok(accounts.every((a) => typeof a.account_id === 'string' && typeof a.balances === 'object'));
    const kept = keepAccounts(accounts);
    assert.ok(kept.length > 0, 'the sandbox bank has checking, savings or credit accounts');
    assert.ok(kept.every((k) => Number.isInteger(k.balanceCents ?? 0)));

    // 4. One sync page (the sandbox may need a moment before its transactions are ready).
    let page: Awaited<ReturnType<typeof syncTransactions>> | null = null;
    for (let i = 0; i < 12 && !page; i++) {
      try {
        page = await syncTransactions(env, { ...auth(ex.accessToken), cursor: null, count: 50 });
      } catch (e) {
        if (!(e instanceof PlaidError) || e.code !== 'PRODUCT_NOT_READY') throw e;
      }
      if (!page) await sleep(5_000);
    }
    assert.ok(page, 'a sync page arrived');
    assert.ok(Array.isArray(page.added) && Array.isArray(page.modified) && Array.isArray(page.removed));
    assert.equal(typeof page.next_cursor, 'string');
    assert.equal(typeof page.has_more, 'boolean');
    for (const t of page.added) {
      assert.equal(typeof t.transaction_id, 'string');
      assert.equal(typeof t.account_id, 'string');
      assert.equal(typeof t.amount, 'number');
      assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(t.date), 'a YYYY-MM-DD date');
      assert.equal(typeof t.pending, 'boolean');
    }
    // The real page goes through the importer's pure step: every row of a kept account is stored, with whole cents.
    const plan = applyPage({
      page, connectionId: 'sandbox-conn', startMonth: '2000-01', now: new Date().toISOString(), rules: [],
      accounts: kept.map((k, i) => ({ plaidAccountId: k.plaidAccountId, id: `acct-${i}`, inBudget: true, isCredit: k.type === 'credit' })), rows: [],
    });
    assert.ok(plan.inserts.length > 0 || page.added.length === 0);
    assert.ok(plan.inserts.every((n) => Number.isInteger(n.amountCents) && /^\d{4}-\d{2}$/.test(n.budgetMonth)));
  } finally {
    // 5. Remove the Item, so the sandbox account stays clean.
    if (accessToken) await removeItem(env, auth(accessToken));
  }
});
