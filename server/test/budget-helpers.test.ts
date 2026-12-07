// The Budget test helpers themselves (server/test/budget-helpers.ts): they set up the family, give
// every caller a working key and fake Plaid at fetch only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupBudget, callers, plaidFake } from './budget-helpers.ts';

test('setupBudget: the demo family, features.budget on unless off', async () => {
  const s = await setupBudget();
  const members = (await s.req('/api/members')).json as { name: string; grownUp: boolean }[];
  assert.deepEqual(members.map((m) => [m.name, m.grownUp]).sort(), [['Alex', true], ['Leo', false], ['Maya', false], ['Sam', true]]);
  assert.equal(JSON.parse((await s.db.prepare("SELECT value FROM settings WHERE key = 'features'").first<{ value: string }>())!.value).budget, true);
  const off = await setupBudget({ off: true });
  assert.equal(await off.db.prepare("SELECT value FROM settings WHERE key = 'features'").first(), null);
});

test('callers: every row of the authorization matrix has a key that signs in', async () => {
  const s = await setupBudget();
  const k = await callers(s);
  assert.equal(Object.keys(k).length, 13);
  assert.equal(new Set(Object.values(k)).size, 13, 'all different');
  for (const name of Object.keys(k).filter((n) => n !== 'media') as (keyof typeof k)[]) {
    assert.equal((await s.req('/api/members', 'GET', undefined, k[name])).status, 200, name);
  }
});

test('plaidFake: scripted replies in order, calls recorded, unscripted calls throw, others pass through', async () => {
  const s = await setupBudget({ plaid: true });
  const plaid = plaidFake(s);
  try {
    plaid.reply('/item/get', { item: { item_id: 'item-sandbox-1' } });
    plaid.error('/item/get', 'ITEM_LOGIN_REQUIRED');
    const post = (host: string, body: unknown) => fetch(`https://${host}/item/get`, { method: 'POST', body: JSON.stringify(body) });
    assert.deepEqual(await (await post('sandbox.plaid.com', { n: 1 })).json(), { item: { item_id: 'item-sandbox-1' } });
    const bad = await post('production.plaid.com', { n: 2 });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as any).error_code, 'ITEM_LOGIN_REQUIRED');
    await assert.rejects(post('sandbox.plaid.com', {}), /no scripted reply/);
    assert.deepEqual(plaid.callsTo('/item/get').map((c) => c.body?.n), [1, 2, undefined]);
    assert.equal(plaid.unused(), 0);
    await assert.rejects(fetch('https://openlibrary.org/x'), /no network in tests/, 'other hosts reach the previous fetch');
  } finally { plaid.restore(); await s.flush(); }
});
