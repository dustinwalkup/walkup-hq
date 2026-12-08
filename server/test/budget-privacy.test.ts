// Task 5.5: the privacy tests for Release 1 (test plan 5.8, PR-01 to PR-05). Budget writes send nothing
// out, log nothing readable, stay out of MCP, and leave every other screen's data free of Budget.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runNotifications } from '../src/notify.ts';
import { setupBudget, callers, callerHeaders, captureLogs, webhookSink, txn, ADMIN } from './budget-helpers.ts';

const MERCHANT = 'SENTINEL-MERCHANT';
const NOTE = 'SENTINEL-NOTE';
const AMOUNT = 98765; // $987.65
const SENTINELS = [MERCHANT, NOTE, '987.65', String(AMOUNT)];

async function ready() {
  const s = await setupBudget();
  const k = await callers(s);
  const setup = await s.req('/api/budget/setup', 'POST', { starter: true }, k.alexOwn);
  await s.db.prepare("UPDATE settings SET value = '2020-01' WHERE key = 'budgetStartMonth'").run();
  const cat = (name: string) => (setup.json.categories as any[]).find((c) => c.name === name)!.id as string;
  const alex = (path: string, method = 'GET', body?: unknown) => s.req(path, method, body, k.alexOwn);
  return { s, k, cat, alex };
}

/** Every kind of Budget write, with sentinel words and amounts, including refused ones. */
async function writeEverything(r: Awaited<ReturnType<typeof ready>>) {
  const { s, alex, cat } = r;
  const made = (await alex('/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: AMOUNT, name: `${MERCHANT} PURCHASE`, merchant: MERCHANT, note: NOTE, splits: [{ categoryId: cat('Groceries'), amountCents: AMOUNT }] })).json;
  const bank = await txn(s, { amountCents: AMOUNT, name: `${MERCHANT} BANK`, merchant: MERCHANT, note: NOTE });
  await alex('/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: AMOUNT, name: MERCHANT, splits: [{ categoryId: cat('Groceries'), amountCents: AMOUNT - 1 }] }); // 400
  await alex(`/api/budget/transactions/${made.id}`, 'PATCH', { version: 1, note: `${NOTE} 2`, budgetMonth: '2026-11' });
  await alex(`/api/budget/transactions/${made.id}`, 'PATCH', { version: 1, note: NOTE }); // 409
  await alex(`/api/budget/transactions/${bank}`, 'PATCH', { version: 1, splits: [{ categoryId: cat('Gas'), amountCents: AMOUNT }], makeRule: true });
  await alex(`/api/budget/transactions/${bank}`, 'PATCH', { version: 2, state: 'excluded' });
  await alex(`/api/budget/transactions/${bank}`, 'DELETE'); // 403
  await alex(`/api/budget/transactions?q=${MERCHANT}`);
  const rule = (await alex('/api/budget/rules', 'POST', { field: 'merchant', match: 'contains', pattern: `${MERCHANT}-2`, outcome: 'category', categoryId: cat('Gas') })).json;
  await alex(`/api/budget/rules/${rule.id}`, 'PATCH', { version: 1, pattern: `${MERCHANT}-3` });
  await alex(`/api/budget/rules/${rule.id}/preview`);
  await alex(`/api/budget/rules/${rule.id}/apply`, 'POST');
  await alex('/api/budget/rules/order', 'PUT', { ids: (await alex('/api/budget/rules')).json.rules.map((x: any) => x.id).reverse() });
  await alex(`/api/budget/rules/${rule.id}`, 'DELETE');
  await alex('/api/budget/months/2026-12/start', 'POST', {});
  await alex(`/api/budget/months/2026-12/plans/${cat('Groceries')}`, 'PUT', { plannedCents: AMOUNT });
  await alex('/api/budget/groups', 'POST', { name: 'Fun', kind: 'spending' });
  await alex(`/api/budget/transactions/${made.id}`, 'DELETE');
}

test('PR-01 every kind of Budget write sends nothing to a catch-all webhook', async () => {
  const r = await ready();
  assert.equal((await r.s.req('/api/webhooks', 'POST', { url: 'https://hooks.example.com/k', events: [] })).status, 201);
  const sink = webhookSink();
  try {
    await writeEverything(r);
    await r.s.flush();
  } finally { sink.restore(); }
  assert.deepEqual(sink.sent.filter((x) => /hooks\.example\.com/.test(x.url)), [], 'nothing reached the webhook');
  for (const x of sink.sent) for (const word of SENTINELS) assert.equal(x.body.includes(word), false, `${word} left in a request to ${x.url}`);
});

test('PR-02 no log line holds a merchant, an amount or a note, on success or on error', async () => {
  const r = await ready();
  const noKey = await ready();
  const logs = captureLogs();
  try {
    await writeEverything(r);
    // A 500: no encryption key set, so sealing fails and the error is logged.
    await noKey.s.db.prepare("INSERT INTO settings (key, value) VALUES ('x', 'y')").run();
    const broken = await setupBudget({ env: { ENCRYPTION_KEY: undefined } });
    const bk = await callers(broken);
    await broken.req('/api/budget/setup', 'POST', { starter: true }, bk.alexOwn);
    const res = await broken.req('/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: AMOUNT, name: MERCHANT, merchant: MERCHANT, note: NOTE }, bk.alexOwn);
    assert.equal(res.status, 500);
    await r.s.flush();
  } finally { logs.restore(); }
  assert.ok(logs.lines.length > 0, 'the failing request was logged');
  for (const word of SENTINELS) assert.equal(logs.text().includes(word), false, `a log line holds ${word}`);
});

test('PR-03 an assistant over MCP is refused on every transaction and rule route, and no tool or answer mentions Budget', async () => {
  const { s, k, cat, alex } = await ready();
  const made = (await alex('/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: AMOUNT, name: MERCHANT, splits: [{ categoryId: cat('Groceries'), amountCents: AMOUNT }] })).json;
  const calls: [string, string, unknown?][] = [
    ['GET', '/api/budget/transactions'], ['GET', `/api/budget/transactions?q=${MERCHANT}`], ['POST', '/api/budget/transactions', { date: '2026-12-10', amountCents: 1, name: 'x' }],
    ['PATCH', `/api/budget/transactions/${made.id}`, { version: 1, note: 'x' }], ['DELETE', `/api/budget/transactions/${made.id}`],
    ['GET', '/api/budget/rules'], ['POST', '/api/budget/rules', { field: 'merchant', match: 'is', pattern: 'x', outcome: 'excluded' }], ['PUT', '/api/budget/rules/order', { ids: [] }],
    ['PATCH', '/api/budget/rules/x', { version: 1 }], ['DELETE', '/api/budget/rules/x'], ['GET', '/api/budget/rules/x/preview'], ['POST', '/api/budget/rules/x/apply'],
  ];
  for (const key of ['mcp', 'connectedApp'] as const) {
    for (const [method, path, body] of calls) {
      const res = await s.raw(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...callerHeaders(key) } }, k[key]);
      assert.equal(res.status, 403, `${key} ${method} ${path}`);
      assert.equal((await res.text()).includes(MERCHANT), false);
    }
  }
  const list = await s.raw('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const text = await list.text();
  assert.equal(list.status, 200);
  // Only the names: the settings tool's schema lists every feature switch, Budget's included.
  const names = [...text.matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]);
  assert.ok(names.includes('list_members') || names.length > 10, 'the tool list was read');
  assert.deepEqual(names.filter((n) => /budget|transaction|merchant|rule/i.test(n)), [], 'no Budget tool');
  assert.equal((await alex(`/api/budget/transactions/${made.id}`, 'DELETE')).status, 204, 'the grown-up can still use it');
});

test('PR-04 the snapshot, Board, Newscast, Insights, profiles, settings and notifications hold nothing from Budget', async () => {
  const r = await ready();
  const { s } = r;
  await writeEverything(r);
  await s.req('/api/budget/pin', 'PUT', { pin: '246810' }, ADMIN);
  await runNotifications(s.env, new Date());
  await s.flush();
  const paths = ['/api/snapshot', '/api/board', '/api/newscast', `/api/members/${s.leo.id}/insights`, `/api/members/${s.alex.id}/insights`, '/api/members', `/api/members/${s.alex.id}`, '/api/settings', '/api/notifications', '/api/inbox', '/api/security-events'];
  // /api/export has its own tests since Release 3: the family's backup holds the budget for a grown-up's own device (budget-export.test.ts, budget-privacy-export.test.ts).
  for (const p of paths) {
    const body = await (await s.raw(p)).text();
    for (const word of SENTINELS) assert.equal(body.includes(word), false, `${p} holds ${word}`);
    if (p === '/api/settings') assert.equal(/"budget[A-Z]\w*"/.test(body), false, `${p} shows a budget setting key`);
    assert.equal(/budget_(transactions|splits|rules)/.test(body), false, p);
  }
  for (const table of ['notifications', 'sent_notifications', 'push_retries']) {
    assert.equal(JSON.stringify((await s.db.prepare(`SELECT * FROM ${table}`).all()).results).includes(MERCHANT), false, table);
  }
});

test('PR-05 errors from Budget routes are plain words: no SQL, no stack, no internal name', async () => {
  const { s, k, cat, alex } = await ready();
  const bank = await txn(s, { amountCents: 1000, name: MERCHANT });
  const answers = [
    await alex('/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: 0, name: 'x' }), // 400
    await alex('/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: 1000, name: 'x', splits: [{ categoryId: cat('Groceries'), amountCents: 1 }] }), // 400
    await alex('/api/budget/transactions?cursor=zzz'), // 400
    await s.req('/api/budget/transactions', 'GET', undefined, k.kidLeo), // 403
    await alex(`/api/budget/transactions/${bank}`, 'DELETE'), // 403
    await alex('/api/budget/transactions/nope', 'PATCH', { version: 1, note: 'x' }), // 404
    await alex(`/api/budget/transactions/${bank}`, 'PATCH', { version: 7, note: 'x' }), // 409
    await alex('/api/budget/rules', 'POST', { field: 'merchant', match: 'is', pattern: 'x', outcome: 'category', categoryId: 'gone' }), // 400
    await alex('/api/budget/rules/nope/apply', 'POST'), // 404
    await alex('/api/budget/rules/order', 'PUT', { ids: ['a'] }), // 400
  ];
  assert.deepEqual(answers.map((a) => a.status), [400, 400, 400, 403, 403, 404, 409, 400, 404, 400]);
  const noKey = await setupBudget({ env: { ENCRYPTION_KEY: undefined } });
  const nk = await callers(noKey);
  await noKey.req('/api/budget/setup', 'POST', { starter: true }, nk.alexOwn);
  const logs = captureLogs();
  try { answers.push(await noKey.req('/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: 5, name: 'x' }, nk.alexOwn)); } finally { logs.restore(); }
  assert.equal(answers.at(-1)!.status, 500);
  for (const a of answers) {
    const text = JSON.stringify(a.json);
    assert.equal(/SELECT |INSERT |UPDATE |constraint|sqlite|at \S+\.ts|node_modules|budget_[a-z]+|TypeError|stack/i.test(text), false, text);
    assert.ok(typeof a.json.error === 'string' && a.json.error.length > 0, text);
  }
});
