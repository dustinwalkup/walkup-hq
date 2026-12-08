// Task 11.4 (test plan JO-01 to JO-04): whole journeys through the API, the way a family would use Budget. JO-05 (export, delete
// all, import, reconnect) is in budget-export.test.ts. What the screen draws from these answers is checked by eye in the demo
// build (VITE_MOCK=1), with the words in web/test/budget-*.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leftToBudgetState } from '../src/budget/math.ts';
import { runBudgetSync } from '../src/budget/sync.ts';
import { callers, captureLogs, openSession, plaidFake, rawRows, setupBudget, type BudgetSetup } from './budget-helpers.ts';
import { addConnection, connRow, importSetup, ptx, syncPage, txByPlaid } from './budget-import-helpers.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const cats = (view: any) => view.groups.flatMap((g: any) => g.categories) as any[];
const catOf = (view: any, id: string) => cats(view).find((c) => c.id === id)!;
const groupOf = (view: any, categoryId: string) => view.groups.find((g: any) => g.categories.some((c: any) => c.id === categoryId));

// --- JO-01 -------------------------------------------------------------------------------------------------------------

test('JO-01: turn Budget on, take the starter list, start the first month empty, plan to "Every dollar has a job", add three by hand, sort them: the month is right', async () => {
  const s = await setupBudget({ off: true });
  const k = await callers(s);
  const alex = (path: string, method = 'GET', body?: unknown) => s.req(path, method, body, k.alexOwn);

  // Off for a new family; a grown-up turns it on in settings.
  assert.equal((await alex('/api/budget/settings')).status, 404, 'off: Budget is not there');
  const features = (await s.req('/api/settings')).json.features;
  assert.equal((await s.req('/api/settings', 'PATCH', { features: { ...features, budget: true } })).status, 200);
  const settings = (await alex('/api/budget/settings')).json;
  const month = settings.startMonth as string;
  assert.match(month, /^\d{4}-\d{2}$/, 'it starts in the month it was turned on');
  const day = `${month}-01`;

  // The starter list, and a first month that copies nothing.
  const setup = await alex('/api/budget/setup', 'POST', { starter: true });
  assert.equal(setup.status, 201);
  const cat = (name: string) => (setup.json.categories as any[]).find((c) => c.name === name)!.id as string;
  const started = await alex(`/api/budget/months/${month}/start`, 'POST', {});
  assert.equal(started.status, 200);
  assert.equal(started.json.hasPlan, true);
  assert.ok(cats(started.json).every((c) => c.plannedCents === 0), 'a month started from zero has no plans copied in');
  assert.equal(started.json.leftToBudgetCents, 0);

  // Plan the income, then give every dollar a job.
  const plan = async (name: string, plannedCents: number) => {
    const have = catOf((await alex(`/api/budget/months/${month}`)).json, cat(name));
    const r = await alex(`/api/budget/months/${month}/plans/${cat(name)}`, 'PUT', { plannedCents, ...(have.planVersion ? { version: have.planVersion } : {}) });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  let view = await plan('Paycheck 1', 300000);
  assert.deepEqual([view.incomePlannedCents, view.leftToBudgetCents, leftToBudgetState(view.leftToBudgetCents)], [300000, 300000, 'left']);
  view = await plan('Groceries', 100000);
  view = await plan('Restaurants', 50000);
  assert.equal(leftToBudgetState(view.leftToBudgetCents), 'left');
  view = await plan('Gas', 150000);
  assert.deepEqual([view.leftToBudgetCents, leftToBudgetState(view.leftToBudgetCents)], [0, 'balanced'], 'every dollar has a job');
  view = await plan('Gas', 160000);
  assert.deepEqual([view.leftToBudgetCents, leftToBudgetState(view.leftToBudgetCents)], [-10000, 'over'], '$100.00 over budget');
  view = await plan('Gas', 150000);
  assert.equal(view.leftToBudgetCents, 0);

  // Three transactions by hand: they wait in "to sort".
  const add = async (body: Record<string, unknown>) => { const r = await alex('/api/budget/transactions', 'POST', { date: day, ...body }); assert.equal(r.status, 201, JSON.stringify(r.json)); return r.json; };
  const a = await add({ amountCents: 8520, name: 'Farmers market' });
  const b = await add({ amountCents: 6000, name: 'Pizza night, and milk' });
  const c = await add({ amountCents: -150000, name: 'Paycheck' });
  view = (await alex(`/api/budget/months/${month}`)).json;
  assert.deepEqual(view.toSort, { count: 3, cents: 8520 + 6000 - 150000 });
  assert.equal(cats(view).reduce((n, x) => n + x.spentCents, 0), 0, 'nothing counts until it is sorted');

  // Sort them: one part, two parts, and income.
  const sort = async (row: any, splits: { categoryId: string; amountCents: number }[]) => { const r = await alex(`/api/budget/transactions/${row.id}`, 'PATCH', { version: row.version, splits }); assert.equal(r.status, 200, JSON.stringify(r.json)); };
  await sort(a, [{ categoryId: cat('Groceries'), amountCents: 8520 }]);
  await sort(b, [{ categoryId: cat('Restaurants'), amountCents: 4000 }, { categoryId: cat('Groceries'), amountCents: 2000 }]);
  await sort(c, [{ categoryId: cat('Paycheck 1'), amountCents: -150000 }]);

  view = (await alex(`/api/budget/months/${month}`)).json;
  assert.deepEqual([catOf(view, cat('Groceries')).spentCents, catOf(view, cat('Groceries')).remainingCents], [10520, 100000 - 10520]);
  assert.deepEqual([catOf(view, cat('Restaurants')).spentCents, catOf(view, cat('Restaurants')).remainingCents], [4000, 46000]);
  assert.deepEqual([view.incomePlannedCents, view.incomeReceivedCents], [300000, 150000]);
  assert.deepEqual([view.toSort, view.needsReview, view.pendingCents, view.leftToBudgetCents], [{ count: 0, cents: 0 }, { count: 0, cents: 0 }, 0, 0]);
  const food = groupOf(view, cat('Groceries'));
  assert.deepEqual([food.plannedCents, food.spentCents], [150000, 14520], 'the group is its categories added up');
  assert.deepEqual((await rawRows(s, 'budget_splits')).length, 4);
});

// --- JO-02 -------------------------------------------------------------------------------------------------------------

/** Alex's own phone and the wall screen, unlocked with the PIN (Sam's hand on it). */
async function phoneAndWall() {
  const s = await setupBudget();
  const k = await callers(s);
  const setup = await s.req('/api/budget/setup', 'POST', { starter: true }, k.alexOwn);
  await s.db.prepare("UPDATE settings SET value = '2020-01' WHERE key = 'budgetStartMonth'").run();
  const cat = (name: string) => (setup.json.categories as any[]).find((c) => c.name === name)!.id as string;
  const alex = (path: string, method = 'GET', body?: unknown) => s.req(path, method, body, k.alexOwn);
  const token = await openSession(s, k.wall);
  const wall = async (path: string, method = 'GET', body?: unknown) => {
    const res = await s.raw(path, { method, headers: { 'X-Budget-Session': token, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }, k.wall);
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
  };
  return { s, k, cat, alex, wall };
}

test('JO-02: Alex on the phone and Sam on the wall edit the same month; the wall sees Alex\'s change through /rev; a conflict is refused and re-applied', async () => {
  const { s, cat, alex, wall } = await phoneAndWall();
  const MONTH = '2026-12';
  const plan = (who: typeof alex, id: string, body: Record<string, unknown>) => who(`/api/budget/months/${MONTH}/plans/${id}`, 'PUT', body);
  const groceries = (v: any) => catOf(v, cat('Groceries'));

  // Alex plans; the wall, which polls /rev, notices and reloads.
  assert.equal((await alex(`/api/budget/months/${MONTH}/start`, 'POST', {})).status, 200);
  const seen = (await wall('/api/budget/rev')).json.rev as number;
  assert.equal((await plan(alex, cat('Groceries'), { plannedCents: 50000 })).status, 200);
  const later = (await wall('/api/budget/rev')).json.rev as number;
  assert.ok(later > seen, 'the wall\'s poll sees that something changed');
  const wallView = (await wall(`/api/budget/months/${MONTH}`)).json;
  assert.deepEqual([groceries(wallView).plannedCents, groceries(wallView).planVersion], [50000, 1], 'and loads Alex\'s plan');

  // Both open the same plan; the wall saves first, so Alex is refused, told who, and re-applies on the current version.
  const wallSave = await plan(wall, cat('Groceries'), { plannedCents: 60000, version: 1 });
  assert.equal(wallSave.status, 200);
  const revBeforeStale = (await alex('/api/budget/rev')).json.rev;
  const stale = await plan(alex, cat('Groceries'), { plannedCents: 55000, version: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'Someone changed this since you opened it.', 'a PIN session names nobody');
  assert.equal(stale.json.current.planned_cents ?? stale.json.current.plannedCents, 60000);
  assert.equal((await alex('/api/budget/rev')).json.rev, revBeforeStale, 'a refused change moves nothing');
  const again = await plan(alex, cat('Groceries'), { plannedCents: 55000, version: stale.json.current.version });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.equal(groceries(again.json).plannedCents, 55000);

  // The other way round: the wall opened the plan, Alex changed it, the wall is told "Alex".
  const staleWall = await plan(wall, cat('Groceries'), { plannedCents: 70000, version: 2 });
  assert.equal(staleWall.status, 409);
  assert.equal(staleWall.json.error, 'Alex changed this since you opened it.');
  assert.equal(staleWall.json.changedBy, s.alex.id);
  assert.equal((await plan(wall, cat('Groceries'), { plannedCents: 70000, version: staleWall.json.current.version })).status, 200);

  // The same for a transaction: both read it at version 1.
  const row = (await alex('/api/budget/transactions', 'POST', { date: '2026-12-10', amountCents: 2000, name: 'Market' })).json;
  const sorted = await wall(`/api/budget/transactions/${row.id}`, 'PATCH', { version: 1, splits: [{ categoryId: cat('Groceries'), amountCents: 2000 }] });
  assert.equal(sorted.status, 200);
  const clash = await alex(`/api/budget/transactions/${row.id}`, 'PATCH', { version: 1, splits: [{ categoryId: cat('Restaurants'), amountCents: 2000 }] });
  assert.equal(clash.status, 409);
  assert.deepEqual([clash.json.current.state, clash.json.current.version], ['categorized', 2]);
  assert.equal((await alex(`/api/budget/transactions/${row.id}`, 'PATCH', { version: 2, splits: [{ categoryId: cat('Restaurants'), amountCents: 2000 }] })).status, 200);

  // Both screens agree at the end.
  const [onPhone, onWall] = [(await alex(`/api/budget/months/${MONTH}`)).json, (await wall(`/api/budget/months/${MONTH}`)).json];
  assert.deepEqual(onWall, onPhone);
  assert.deepEqual([groceries(onPhone).plannedCents, groceries(onPhone).spentCents, catOf(onPhone, cat('Restaurants')).spentCents], [70000, 0, 2000]);
});

// --- JO-03 and JO-04 -----------------------------------------------------------------------------------------------------

const CHK = { account_id: 'acc-chk-1', name: 'Everyday checking', mask: '0001', type: 'depository', subtype: 'checking', balances: { current: 2500, available: 2500, iso_currency_code: 'USD' } };
const CRD = { account_id: 'acc-crd-1', name: 'Travel card', mask: '0003', type: 'credit', subtype: 'credit card', balances: { current: 87.1, available: 0, iso_currency_code: 'USD' } };
const CARD_PAYMENT = { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' };

/** Connects a bank through Hosted Link, as Alex, with Plaid faked. Returns the connection id. */
async function connectBank(s: BudgetSetup, f: ReturnType<typeof plaidFake>, alexKey: string): Promise<string> {
  f.reply('/link/token/create', { link_token: 'link-sandbox-j', hosted_link_url: 'https://hosted.plaid.com/link/j', expiration: '2099-01-01T00:00:00Z' });
  const started = await s.req('/api/budget/connect', 'POST', {}, alexKey);
  assert.equal(started.status, 200, JSON.stringify(started.json));
  f.reply('/link/token/get', { link_sessions: [{ finished_at: '2026-12-07T10:00:00Z', results: { item_add_results: [{ public_token: 'public-sandbox-j', institution: { name: 'Chase', institution_id: 'ins_chase_fake' } }] } }] });
  f.reply('/item/public_token/exchange', { access_token: 'access-sandbox-fake-j', item_id: 'item-sandbox-j' });
  f.reply('/accounts/get', { accounts: [CHK, CRD] });
  const checked = await s.req(`/api/budget/connect/${started.json.linkId}/check`, 'POST', undefined, alexKey);
  assert.equal(checked.json.status, 'finished', JSON.stringify(checked.json));
  return checked.json.connectionId as string;
}

test('JO-03: connect a bank, import over several runs, sort a pending charge early, it posts with a tip, a card payment is matched, a rule from a sort sorts the next import: totals right at each step', async () => {
  const { s, food, fun, pay } = await importSetup();
  const k = await callers(s);
  const alex = (path: string, method = 'GET', body?: unknown) => s.req(path, method, body, k.alexOwn);
  await s.db.prepare("UPDATE settings SET value = '2020-01' WHERE key = 'budgetStartMonth'").run();
  const f = plaidFake();
  let tick = 0;
  const run = async () => runBudgetSync(s.env, new Date(Date.now() + ++tick * 7 * HOUR));
  const view = async () => (await alex('/api/budget/months/2026-12')).json;
  try {
    const connId = await connectBank(s, f, k.alexOwn);
    assert.equal((await alex('/api/budget/connections')).json.connections[0].status, 'importing');
    assert.equal((await alex('/api/budget/settings')).json.connectionsUsed, 1);

    // Run 1 of 3: a posted purchase, a paycheck and a pending charge. Only posted rows are counted.
    f.reply('/transactions/sync', syncPage({ next: 'c1', has_more: true, added: [
      ptx({ transaction_id: 'luigi', account_id: 'acc-chk-1', amount: 42.5, date: '2026-12-08', name: 'LUIGIS PIZZA #12', merchant_name: 'Luigis' }),
      ptx({ transaction_id: 'pay', account_id: 'acc-chk-1', amount: -2500, date: '2026-12-05', name: 'ACME PAYROLL' }),
      ptx({ transaction_id: 'market-p', account_id: 'acc-crd-1', amount: 40, date: '2026-12-09', pending: true, name: 'CORNER MARKET' }),
    ] }));
    assert.equal((await run())?.outcome, 'applied');
    let v = await view();
    assert.deepEqual([v.toSort.count, v.pendingCents, catOf(v, food).spentCents, v.incomeReceivedCents], [2, 4000, 0, 0], 'the pending charge is information only');
    assert.equal((await alex('/api/budget/connections')).json.connections[0].status, 'importing', 'more is coming');

    // Alex sorts the pending charge ahead of time, and the paycheck: still zero until the charge posts.
    const pending = (await txByPlaid(s, 'market-p'))!;
    assert.equal((await alex(`/api/budget/transactions/${pending.id}`, 'PATCH', { version: pending.version, splits: [{ categoryId: food, amountCents: 4000 }] })).status, 200);
    const paycheck = (await txByPlaid(s, 'pay'))!;
    assert.equal((await alex(`/api/budget/transactions/${paycheck.id}`, 'PATCH', { version: paycheck.version, splits: [{ categoryId: pay, amountCents: -250000 }] })).status, 200);
    v = await view();
    assert.deepEqual([catOf(v, food).spentCents, catOf(v, food).pendingCents, v.incomeReceivedCents, v.toSort.count], [0, 4000, 250000, 1]);

    // Run 2 of 3: the pending charge posts at $46.00 (a tip). It keeps its category and counts the posted amount.
    f.reply('/transactions/sync', syncPage({ next: 'c2', has_more: true, removed: [{ transaction_id: 'market-p' }],
      added: [ptx({ transaction_id: 'market', pending_transaction_id: 'market-p', account_id: 'acc-crd-1', amount: 46, date: '2026-12-09', name: 'CORNER MARKET' })] }));
    await run();
    v = await view();
    assert.deepEqual([catOf(v, food).spentCents, catOf(v, food).pendingCents, v.pendingCents, v.toSort.count], [4600, 0, 0, 1]);
    const posted = (await txByPlaid(s, 'market'))!;
    assert.deepEqual([posted.id, posted.state, posted.pending], [pending.id, 'categorized', 0], 'the same row, now posted');

    // Run 3 of 3: paying the card from checking. Both sides are matched and nothing is counted twice.
    f.reply('/transactions/sync', syncPage({ next: 'c3', added: [
      ptx({ transaction_id: 'pay-out', account_id: 'acc-chk-1', amount: 46, date: '2026-12-10', name: 'CHASE CARD PAYMENT', personal_finance_category: CARD_PAYMENT }),
      ptx({ transaction_id: 'pay-in', account_id: 'acc-crd-1', amount: -46, date: '2026-12-11', name: 'PAYMENT THANK YOU' }),
    ] }));
    await run();
    v = await view();
    const list = (await alex('/api/budget/transactions?month=2026-12')).json.transactions as any[];
    assert.deepEqual(list.filter((r) => r.linkKind).map((r) => [r.state, r.linkKind]), [['excluded', 'card_payment'], ['excluded', 'card_payment']]);
    assert.deepEqual([catOf(v, food).spentCents, v.toSort.count, v.incomeReceivedCents], [4600, 1, 250000]);
    const conn = (await alex('/api/budget/connections')).json.connections[0];
    assert.deepEqual([conn.status, conn.id], ['ok', connId], 'the first import is done');
    assert.equal((await connRow(s, connId)).first_import_done, 1);

    // A rule made from a sort: Alex sorts Luigi's and says "always"; the next import sorts the new Luigi's row by itself.
    const luigi = (await txByPlaid(s, 'luigi'))!;
    const made = await alex(`/api/budget/transactions/${luigi.id}`, 'PATCH', { version: luigi.version, splits: [{ categoryId: fun, amountCents: 4250 }], makeRule: true });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    assert.equal((await alex('/api/budget/rules')).json.rules.length, 1);
    f.reply('/transactions/sync', syncPage({ next: 'c4', added: [ptx({ transaction_id: 'luigi-2', account_id: 'acc-chk-1', amount: 31, date: '2026-12-12', name: 'LUIGIS PIZZA #12', merchant_name: 'Luigis' })] }));
    await run();
    const second = (await txByPlaid(s, 'luigi-2'))!;
    assert.deepEqual([second.state, second.sorted_by], ['categorized', 'rule']);
    v = await view();
    assert.deepEqual([catOf(v, fun).spentCents, catOf(v, food).spentCents, v.toSort.count, v.toSort.cents], [7350, 4600, 0, 0]);
    assert.equal((await alex('/api/budget/rules')).json.rules[0].hits, 1);
    assert.equal((await rawRows(s, 'budget_transactions')).filter((r) => r.removed_at === null).length, 6, 'nothing doubled');
    assert.equal(f.unused(), 0);
  } finally { f.restore(); }
});

test('JO-04: the bank needs a sign-in, Reconnect, importing resumes: no slot used, nothing doubled', async () => {
  const { s } = await importSetup();
  const k = await callers(s);
  const alex = (path: string, method = 'GET', body?: unknown) => s.req(path, method, body, k.alexOwn);
  const c = await addConnection(s, { firstImportDone: true, cursor: 'cursor-7', updateStart: 'cursor-7', nextSyncAt: '2026-12-10T11:00:00.000Z' });
  const slots = async () => (await s.db.prepare("SELECT value FROM settings WHERE key = 'budgetConnectionsCreated'").first<{ value: string }>())?.value ?? null;
  const slotsBefore = await slots();
  const NOW = new Date('2026-12-10T12:00:00.000Z');
  const f = plaidFake();
  const logs = captureLogs();
  try {
    // One good run, then the bank asks for a sign-in.
    f.reply('/transactions/sync', syncPage({ next: 'cursor-8', added: [ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 12, name: 'COFFEE' })] }));
    await runBudgetSync(s.env, NOW);
    await s.db.prepare("UPDATE budget_connections SET next_sync_at = '2026-12-10T12:30:00.000Z' WHERE id = 'conn-1'").run();
    f.error('/transactions/sync', 'ITEM_LOGIN_REQUIRED');
    await runBudgetSync(s.env, new Date('2026-12-10T13:00:00.000Z'));
    let conn = (await alex('/api/budget/connections')).json.connections[0];
    assert.deepEqual([conn.status, conn.matchLinkId], ['needs_login', null]);
    assert.equal((await connRow(s)).next_sync_at, null, 'nothing is tried while it needs you');
    const callsWhileWaiting = f.callsTo('/transactions/sync').length;
    assert.equal(await runBudgetSync(s.env, new Date('2026-12-11T13:00:00.000Z')), null, 'the importer leaves it alone');
    assert.equal(f.callsTo('/transactions/sync').length, callsWhileWaiting);
    assert.equal((await alex('/api/budget/connections/conn-1/refresh', 'POST')).status, 409, 'Refresh says to Reconnect');
    assert.equal((await connRow(s)).cursor, 'cursor-8');

    // Reconnect: update mode on the same bank, no new token and no slot.
    f.reply('/link/token/create', { link_token: 'link-sandbox-u', hosted_link_url: 'https://hosted.plaid.com/link/u', expiration: '2099-01-01T00:00:00Z' });
    const started = await alex('/api/budget/connect', 'POST', { connectionId: 'conn-1' });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    assert.equal(f.callsTo('/link/token/create').at(-1)!.body.access_token, 'access-sandbox-fake-0001');
    f.reply('/link/token/get', { link_sessions: [{ finished_at: '2026-12-11T14:00:00Z', on_success: { public_token: 'public-update-1' } }] });
    f.reply('/accounts/get', { accounts: [
      { account_id: c.checking.plaid, name: 'Checking', mask: '1234', type: 'depository', subtype: 'checking', balances: { current: 100, available: 100 } },
      { account_id: c.visa.plaid, name: 'Visa', mask: '1234', type: 'credit', subtype: 'credit card', balances: { current: 10, available: 0 } },
      { account_id: c.savings.plaid, name: 'Savings', mask: '1234', type: 'depository', subtype: 'savings', balances: { current: 5, available: 5 } },
    ] });
    const checked = await alex(`/api/budget/connect/${started.json.linkId}/check`, 'POST');
    assert.deepEqual([checked.json.status, checked.json.connectionId], ['finished', 'conn-1'], JSON.stringify(checked.json));
    assert.equal(f.callsTo('/item/public_token/exchange').length, 0, 'no new token is exchanged');
    assert.equal(await slots(), slotsBefore, 'no slot used');
    conn = (await alex('/api/budget/connections')).json.connections[0];
    assert.deepEqual([conn.status, conn.expiresSoon, (await alex('/api/budget/connections')).json.connections.length], ['ok', false, 1]);
    assert.equal((await alex('/api/budget/settings')).json.connectionsUsed, slotsBefore === null ? 0 : Number(slotsBefore));

    // Importing resumes from the saved cursor; a row Plaid sends again is not doubled.
    f.reply('/transactions/sync', syncPage({ next: 'cursor-9', added: [
      ptx({ transaction_id: 'a', account_id: c.checking.plaid, amount: 12, name: 'COFFEE' }),
      ptx({ transaction_id: 'b', account_id: c.checking.plaid, amount: 30, name: 'BAKERY' }),
    ] }));
    const resumed = await runBudgetSync(s.env, new Date('2026-12-11T14:05:00.000Z'));
    assert.equal(resumed?.outcome, 'applied');
    assert.equal(f.callsTo('/transactions/sync').at(-1)!.body.cursor, 'cursor-8', 'from the cursor it had');
    const rows = (await rawRows(s, 'budget_transactions')).filter((r) => r.removed_at === null);
    assert.deepEqual(rows.map((r) => r.plaid_transaction_id).sort(), ['a', 'b'], 'nothing doubled');
    assert.equal((await alex('/api/budget/months/2026-12')).json.toSort.count, 2);
    assert.equal(f.unused(), 0);
    assert.equal(/access-sandbox|public-update/.test(logs.text()), false, 'no token in the logs');
  } finally { logs.restore(); f.restore(); }
});
