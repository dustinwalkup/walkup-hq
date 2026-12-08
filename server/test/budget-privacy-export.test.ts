// Task 11.4 (test plan PR-04, extended for Release 3): imported Budget data, share links and weekly planning hold nothing
// from Budget, and an import or a delete-all sends nothing out and logs nothing readable. The export itself is covered in
// budget-export.test.ts (the family's own backup holds the words, for a grown-up's own device only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runNotifications } from '../src/notify.ts';
import { captureLogs, plaidFake, rawRows, setupBudget, webhookSink, ADMIN } from './budget-helpers.ts';
import { exportAs, richFamily, SENTINEL, TOKEN } from './budget-export-helpers.ts';

const WORDS = [SENTINEL.merchant, SENTINEL.note, SENTINEL.rule, 'LUIGIS', 'ACME PAYROLL', 'Bake sale', 'SUNNY STREAMING', '42.50', '2500.00', '4250'];
const OTHER_KEY = Buffer.alloc(32, 9).toString('base64');

test('imported Budget data stays out of every other screen, share links and weekly planning, and out of settings and the export seen by a connected app', async () => {
  const { s: source } = await richFamily();
  const file = (await exportAs(source)).json;
  const s = await setupBudget({ env: { ENCRYPTION_KEY: OTHER_KEY } });
  assert.equal((await s.req('/api/webhooks', 'POST', { url: 'https://hooks.example.com/k', events: [] })).status, 201);
  const quiet = captureLogs(); await s.flush(); quiet.restore(); // the webhook's own creation event is not what is under test
  const sink = webhookSink();
  const logs = captureLogs();
  try {
    assert.equal((await s.req('/api/import', 'POST', file)).status, 200);
    await s.req('/api/budget/pin', 'PUT', { pin: '246810' }, ADMIN);
    await runNotifications(s.env, new Date());
    await s.flush();
  } finally { sink.restore(); logs.restore(); }
  // The import's own events for the rest of the family's data are upstream's; none says anything about Budget.
  for (const x of sink.sent) { assert.equal(/budget/i.test(x.body), false, x.body); for (const word of WORDS) assert.equal(x.body.includes(word), false, word); }
  for (const word of WORDS) assert.equal(logs.text().includes(word), false, `${word} was logged`);

  // A recipe link anyone can open, and a family week to plan.
  const quiet2 = webhookSink();
  const recipe = (await s.req('/api/recipes', 'POST', { name: 'Tuesday Tacos', defaultServings: 4, ingredients: [{ name: 'Beef' }], steps: [{ text: 'Cook' }] })).json;
  const share = (await s.req(`/api/recipes/${recipe.id}/share`, 'POST')).json;
  await s.flush(); quiet2.restore();
  const paths = ['/api/snapshot', '/api/board', '/api/newscast', `/api/members/${s.leo.id}/insights`, `/api/members/${s.alex.id}/insights`, '/api/members', '/api/settings', '/api/notifications', '/api/inbox',
    '/api/weekly-plan', '/api/meals?from=2026-12-01&to=2026-12-31', '/api/lists', '/api/events?from=2026-12-01&to=2026-12-31', '/api/security-events', `/api/recipes/${recipe.id}`];
  for (const p of paths) {
    const body = await (await s.raw(p)).text();
    for (const word of WORDS) assert.equal(body.includes(word), false, `${p} holds ${word}`);
    assert.equal(/budget_(transactions|splits|rules|accounts)/.test(body) || /"budget[A-Z]\w*"/.test(body), false, `${p} names a Budget table or setting`);
  }
  const link = String(share.url ?? share.link ?? `/r/${share.token}`);
  const page = await s.raw(new URL(link, 'http://localhost').pathname, {}, '');
  assert.equal(page.status, 200, 'the shared recipe page opens');
  const html = await page.text();
  for (const word of WORDS) assert.equal(html.includes(word), false, `the shared recipe page holds ${word}`);
  for (const table of ['notifications', 'sent_notifications', 'push_retries', 'host_events', 'security_events']) {
    assert.equal(JSON.stringify((await s.db.prepare(`SELECT * FROM ${table}`).all()).results).includes(SENTINEL.merchant), false, table);
  }
});

test('delete all sends nothing out and logs no word, token or amount', async () => {
  const { s } = await richFamily();
  assert.equal((await s.req('/api/webhooks', 'POST', { url: 'https://hooks.example.com/k', events: [] })).status, 201);
  const quiet = captureLogs(); await s.flush(); quiet.restore(); // the webhook's own creation event is not what is under test
  const sink = webhookSink();
  const f = plaidFake(); // after the sink, so Plaid's host goes to the fake
  const logs = captureLogs();
  try {
    f.error('/item/remove', 'INTERNAL_SERVER_ERROR', 'API_ERROR', 500);
    assert.equal((await s.req('/api/budget', 'DELETE')).status, 200);
    await s.flush();
  } finally { f.restore(); sink.restore(); logs.restore(); }
  assert.deepEqual(sink.sent, []);
  for (const word of [...WORDS, TOKEN, 'plaid-secret-fake']) assert.equal(logs.text().includes(word), false, `${word} was logged`);
  assert.deepEqual(await rawRows(s, 'budget_transactions'), []);
});

test('a bad import (nonsense Budget part) answers in plain words with no SQL or stack', async () => {
  const { s } = await richFamily();
  const file = (await exportAs(s)).json;
  file.budget.transactions[0].amountCents = 'lots';
  const r = await (await setupBudget()).req('/api/import', 'POST', file);
  assert.equal(r.status, 400);
  assert.equal(/SQLITE|at \S+\.ts|stack|plaid/i.test(JSON.stringify(r.json)), false);
});
