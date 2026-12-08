// Shared helpers for the Budget tests (specs/household-finance/4-test-plan.md, section 4). Not a
// *.test.ts file, so it is imported, never run as a test. Importing it has no side effects.
// Task 0.1 adds setupBudget(), callers() and plaidFake(); later tasks add openSession(),
// webhookSink(), captureLogs(), countingDb(), rawRows(), txn() and seedMonth().
import assert from 'node:assert/strict';
import path from 'node:path';
import { createApp } from '../src/app.ts';
import { createApiKey, mediaTokenFor } from '../src/auth.ts';
import { openDb, applyMigrations } from '../src/d1-sqlite.ts';
import type { Env } from '../src/env.ts';
import type { KinwallDb, KinwallStatement } from '../src/db.ts';
import { __setVerifiers } from '../src/webauthn.ts';
import { budgetAad, sealText, textMac } from '../src/budget/seal.ts';

const MIGRATIONS_DIR = path.join(import.meta.dirname, '..', 'migrations');
export const ADMIN = 'kw_test_admin';
/** The all-A test key `upkeep.test.ts` uses. */
export const TEST_ENCRYPTION_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

export type BudgetOpts = {
  /** Leave `features.budget` off (the default for a family is off; tests turn it on). */
  off?: boolean;
  /** Add PLAID_CLIENT_ID, PLAID_SECRET and PLAID_ENV to the env (fake values). */
  plaid?: boolean;
  /** Extra env values, e.g. `{ ENCRYPTION_KEY: undefined }` to test a missing key. */
  env?: Record<string, unknown>;
};

export type BudgetSetup = Awaited<ReturnType<typeof setupBudget>>;

/** An in-memory database with every migration, the family "Our Family" (Alex and Sam grown-ups,
 * Maya and Leo kids) and the env. Same shape as `upkeep.test.ts`'s setup(). */
export async function setupBudget(opts: BudgetOpts = {}) {
  const db = openDb(':memory:');
  applyMigrations(db, MIGRATIONS_DIR);
  await db.prepare("INSERT INTO settings (key, value) VALUES ('timezone', 'UTC')").run();
  // The flag is stored in the settings row, which is what `features.budget` reads.
  if (!opts.off) await db.prepare("INSERT INTO settings (key, value) VALUES ('features', ?)").bind(JSON.stringify({ budget: true })).run();
  const env = {
    DB: db,
    ADMIN_API_KEY: ADMIN,
    PUBLIC_URL: 'http://localhost',
    ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
    ...(opts.plaid ? { PLAID_CLIENT_ID: 'plaid-client-fake', PLAID_SECRET: 'plaid-secret-fake', PLAID_ENV: 'sandbox' } : {}),
    ...opts.env,
  } as unknown as Env;
  const app = createApp();
  const background: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => background.push(p), passThroughOnException() {}, props: {} };
  const raw = (p: string, init: RequestInit = {}, key = ADMIN) =>
    app.request(p, { ...init, headers: { Authorization: `Bearer ${key}`, ...(init.headers as Record<string, string>) } }, env, ctx as never);
  const req = async (p: string, method = 'GET', body?: unknown, key = ADMIN) => {
    const res = await raw(p, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, key);
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
  };
  const flush = async () => { while (background.length) await Promise.all(background.splice(0)); };
  const member = async (name: string, color: string, grownUp: boolean) => {
    const r = await req('/api/members', 'POST', { name, color, ...(grownUp ? { grownUp: true } : {}) });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return r.json as { id: string; name: string };
  };
  const alex = await member('Alex', '#336699', true);
  const sam = await member('Sam', '#993366', true);
  const maya = await member('Maya', '#339966', false);
  const leo = await member('Leo', '#996633', false);
  return { db, env, ctx: ctx as never, req, raw, flush, alex, sam, maya, leo };
}

/** One sign-in for every row of the authorization matrix (test plan 5.2), keys by name.
 * - Full-access: `admin` (ADMIN_API_KEY), `alexOwn`, `samOwn`, `noOwner`, `sharedOwner` (full-access
 *   sign-ins, `kind = 'session'`), `automation` and `automationAlex` (full-access API keys,
 *   `kind = 'api'`, no owner / owned by Alex).
 * - Display: `wall` (shared wall screen), `wallAlexOwned`, `kidLeo`, `everydayAlex` (a grown-up's
 *   everyday device), `widgets`.
 * - Other: `media` (a media token), `connectedApp` (an OAuth sign-in that isn't Kinwall's own app) and
 *   `mcp` (a key that would be `direct` on its own, sent with `callerHeaders('mcp')`, the header
 *   mcp.ts puts on its in-process calls).
 * - `automation` differs from `noOwner` only in `kind`: an automation key (`kind = 'api'`, e.g. Home
 *   Assistant) with no grown-up owner is `denied`; a full-access sign-in (`kind = 'session'`) with no
 *   owner is `session-required` (design, authorization matrix).
 * Inserted straight into `api_keys` (so a combination the keys API refuses, like a wall owned by
 * Alex, can still be tested). */
export async function callers(s: BudgetSetup) {
  const make = async (name: string, scope: 'admin' | 'display', o: { kind?: 'api' | 'session' | 'oauth'; owner?: string | null; deviceKind?: 'wall' | 'kid' | 'grownup' | 'widgets' | null } = {}) =>
    (await createApiKey(s.db, name, scope, { kind: o.kind ?? 'api', owner: o.owner ?? null, deviceKind: o.deviceKind ?? null, ...(o.kind === 'session' ? { expiresAt: '2099-01-01T00:00:00.000Z' } : {}) })).key;
  const media = await mediaTokenFor(s.env, { name: 'ADMIN_API_KEY', scope: 'admin', kind: 'api' });
  assert.ok(media, 'a media token for the admin key');
  return {
    admin: ADMIN,
    alexOwn: await make('Alex phone', 'admin', { kind: 'session', owner: s.alex.id }),
    samOwn: await make('Sam phone', 'admin', { kind: 'session', owner: s.sam.id }),
    noOwner: await make('Unowned sign-in', 'admin', { kind: 'session' }),
    sharedOwner: await make('Shared sign-in', 'admin', { kind: 'session', owner: 'shared' }),
    automation: await make('Automation', 'admin'),
    automationAlex: await make("Alex's automation", 'admin', { owner: s.alex.id }),
    wall: await make('Kitchen wall', 'display', { owner: 'shared', deviceKind: 'wall' }),
    wallAlexOwned: await make('Wall owned by Alex', 'display', { owner: s.alex.id, deviceKind: 'wall' }),
    kidLeo: await make("Leo's tablet", 'display', { owner: s.leo.id, deviceKind: 'kid' }),
    everydayAlex: await make("Alex's everyday device", 'display', { owner: s.alex.id, deviceKind: 'grownup' }),
    widgets: await make('Widgets', 'display', { owner: 'shared', deviceKind: 'widgets' }),
    connectedApp: await make('Assistant', 'admin', { kind: 'oauth' }),
    mcp: await make('Assistant over MCP', 'admin', { kind: 'session', owner: s.alex.id }),
    media: media as string,
  };
}

/** Extra request headers a caller sends: `mcp` calls carry `X-Kinwall-Source: mcp`, like mcp.ts. */
export const callerHeaders = (name: string): Record<string, string> => (name === 'mcp' ? { 'X-Kinwall-Source': 'mcp' } : {});

export type PlaidCall = { host: string; path: string; body: any };
type Scripted = { body?: unknown; status?: number };

/** Replaces `fetch` for plaid.com hosts (sandbox., production.). Script replies per path with
 * `reply(path, body)` or `error(path, errorCode, ...)`; replies go out in order. Records every call
 * and throws on a call nobody scripted, so a test can't pass by accident. Other hosts go to the
 * previous `fetch`. Call `restore()` in `finally`. */
export function plaidFake(_s?: BudgetSetup) {
  const previous = globalThis.fetch;
  const queues = new Map<string, Scripted[]>();
  const calls: PlaidCall[] = [];
  const queue = (p: string) => queues.get(p) ?? queues.set(p, []).get(p)!;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== 'plaid.com' && !url.hostname.endsWith('.plaid.com')) return previous(input, init);
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : null;
    calls.push({ host: url.hostname, path: url.pathname, body });
    const next = queues.get(url.pathname)?.shift();
    if (!next) throw new Error(`plaidFake: no scripted reply for ${url.pathname}`);
    return new Response(JSON.stringify(next.body ?? {}), { status: next.status ?? 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return {
    calls,
    /** Queue a JSON reply for a Plaid path such as `/transactions/sync`. */
    reply(p: string, body: unknown) { queue(p).push({ body }); },
    /** Queue a Plaid error (HTTP 400 with Plaid's error shape). */
    error(p: string, errorCode: string, errorType = 'ITEM_ERROR', status = 400) {
      queue(p).push({ status, body: { error_type: errorType, error_code: errorCode, error_message: errorCode, display_message: null, request_id: 'req-fake-1' } });
    },
    callsTo: (p: string) => calls.filter((c) => c.path === p),
    /** Scripted replies nobody used: assert it is 0 at the end of a test. */
    unused: () => [...queues.values()].reduce((n, q) => n + q.length, 0),
    restore() { globalThis.fetch = previous; },
  };
}

/** Wraps a database and counts the calls the code under test makes: single `run/all/first` calls and
 * `batch()` calls (a batch counts once, like D1 bills it), and records the SQL of each. Use the
 * returned `db` in place of `env.DB`, or pass it to a helper directly. */
export function countingDb(db: KinwallDb) {
  const stats = { calls: 0, batches: 0, sql: [] as string[], batchSql: [] as string[][] };
  const wrapStatement = (st: KinwallStatement, sql: string): KinwallStatement => ({
    bind: (...v: unknown[]) => wrapStatement(st.bind(...v), sql),
    first: ((...a: unknown[]) => { stats.calls++; stats.sql.push(sql); return (st.first as (...x: unknown[]) => unknown)(...a); }) as KinwallStatement['first'],
    all: (() => { stats.calls++; stats.sql.push(sql); return st.all(); }) as KinwallStatement['all'],
    run: (() => { stats.calls++; stats.sql.push(sql); return st.run(); }) as KinwallStatement['run'],
    // @ts-expect-error carried so batch() can hand the original statement to the real database
    __sql: sql, __inner: st,
  });
  const wrapped: KinwallDb = {
    prepare: (sql) => wrapStatement(db.prepare(sql), sql),
    batch: ((statements: KinwallStatement[]) => {
      stats.batches++;
      stats.batchSql.push(statements.map((s) => (s as unknown as { __sql: string }).__sql));
      return db.batch(statements.map((s) => (s as unknown as { __inner: KinwallStatement }).__inner));
    }) as KinwallDb['batch'],
  };
  return { db: wrapped, stats, reset() { stats.calls = 0; stats.batches = 0; stats.sql.length = 0; stats.batchSql.length = 0; } };
}

/** `SELECT *` straight from a table, to check what is stored at rest. `table` is a trusted literal. */
export async function rawRows(s: BudgetSetup, table: string): Promise<Record<string, unknown>[]> {
  return (await s.db.prepare(`SELECT * FROM ${table}`).all()).results;
}

/** The Budget PIN the tests use. */
export const TEST_PIN = '246810';
/** Alex's test passkey (owned by a grown-up). */
export const ALEX_CREDENTIAL = 'cred-alex';

const b64url = (obj: unknown) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');

/** Inserts a passkey row straight into `passkeys` (`owner`: a member id, or null for no owner). */
export async function addPasskey(s: BudgetSetup, credentialId: string, owner: string | null, name = 'Test passkey') {
  await s.db.prepare('INSERT INTO passkeys (id, credential_id, public_key, counter, name, created_at, owner) VALUES (?,?,?,?,?,?,?)')
    .bind(crypto.randomUUID(), credentialId, 'AQID', 0, name, new Date().toISOString(), owner).run();
}

/** The body of `POST /session/passkey/verify` for a challenge: what the app sends after the browser's ceremony.
 * Tests swap in a fake signature check (`__setVerifiers`), so this only has to name the challenge and the credential. */
export const passkeyAssertion = (challenge: string, credentialId = ALEX_CREDENTIAL) =>
  ({ response: { id: credentialId, response: { clientDataJSON: b64url({ type: 'webauthn.get', challenge, origin: 'http://localhost' }) } } });

/** Opens a Budget session for a session-eligible key and returns the token.
 * `pin`: sets the Budget PIN first when none is set (from the setup key), then unlocks with it.
 * `passkey`: adds Alex's passkey when none exists, fakes the signature check, then runs the unlock.
 * Passkey tests that use this must call `__resetVerifiers()` when done. */
export async function openSession(s: BudgetSetup, key: string, method: 'pin' | 'passkey' = 'pin'): Promise<string> {
  if (method === 'pin') {
    if (!(await s.db.prepare("SELECT 1 AS x FROM settings WHERE key = 'budgetPinHash'").first())) {
      const set = await s.req('/api/budget/pin', 'PUT', { pin: TEST_PIN }, ADMIN);
      assert.equal(set.status, 204, JSON.stringify(set.json));
    }
    const r = await s.req('/api/budget/session/pin', 'POST', { pin: TEST_PIN }, key);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.token as string;
  }
  if (!(await s.db.prepare('SELECT 1 AS x FROM passkeys WHERE credential_id = ?').bind(ALEX_CREDENTIAL).first())) await addPasskey(s, ALEX_CREDENTIAL, s.alex.id, "Alex's passkey");
  __setVerifiers({ authentication: (async () => ({ verified: true, authenticationInfo: { newCounter: 7 } })) as never });
  const options = await s.req('/api/budget/session/passkey/options', 'POST', {}, key);
  assert.equal(options.status, 200, JSON.stringify(options.json));
  const r = await s.req('/api/budget/session/passkey/verify', 'POST', passkeyAssertion(options.json.challenge), key);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token as string;
}

/** Inserts `n` rows for a month straight into the tables (details stay unsealed: the cost tests read
 * none). Cycles through sorted, unsorted, pending and split rows. Makes an income group with one
 * category and a spending group with two first. Returns their ids. */
export async function seedMonth(s: BudgetSetup, n: number, month = '2026-12') {
  const now = '2026-12-01T00:00:00.000Z';
  const ids = { income: 'seed-income', spending: 'seed-spending', pay: 'seed-pay', food: 'seed-food', fun: 'seed-fun' };
  const st: ReturnType<typeof s.db.prepare>[] = [
    s.db.prepare("INSERT INTO budget_groups (id, name, kind, sort, created_at, updated_at) VALUES (?, 'Income', 'income', 0, ?, ?), (?, 'Everyday', 'spending', 1, ?, ?)").bind(ids.income, now, now, ids.spending, now, now),
    s.db.prepare("INSERT INTO budget_categories (id, group_id, name, sort, created_at, updated_at) VALUES (?, ?, 'Pay', 0, ?, ?), (?, ?, 'Food', 0, ?, ?), (?, ?, 'Fun', 1, ?, ?)")
      .bind(ids.pay, ids.income, now, now, ids.food, ids.spending, now, now, ids.fun, ids.spending, now, now),
  ];
  const split = (id: string, tid: string, cat: string, cents: number) => s.db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (?, ?, ?, ?)').bind(id, tid, cat, cents);
  for (let i = 0; i < n; i++) {
    const id = `seed-t${i}`;
    const kind = i % 4; // 0 sorted, 1 unsorted, 2 pending, 3 split
    const cents = [1, 10, 33][i % 3];
    const amount = kind === 3 ? cents + 100 : cents;
    st.push(s.db.prepare('INSERT INTO budget_transactions (id, source, pending, amount_cents, date, budget_month, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, 'manual', kind === 2 ? 1 : 0, amount, `${month}-15`, month, kind === 1 ? 'uncategorized' : 'categorized', now, now));
    if (kind === 0 || kind === 2) st.push(split(`${id}-a`, id, ids.food, amount));
    if (kind === 3) { st.push(split(`${id}-a`, id, ids.food, cents)); st.push(split(`${id}-b`, id, ids.fun, 100)); }
  }
  await s.db.batch(st);
  return { ids, rows: n };
}

export type TxnSeed = {
  id?: string; amountCents: number; date?: string; name?: string; merchant?: string | null; note?: string | null; pending?: boolean; accountId?: string | null;
  source?: 'plaid' | 'manual'; state?: 'uncategorized' | 'categorized' | 'excluded'; sortedBy?: 'person' | 'rule' | 'transfer' | 'carried' | null; ruleId?: string | null;
  needsReview?: boolean; authorizedDate?: string | null; splits?: { categoryId: string; amountCents: number }[]; createdBy?: string | null;
};
/** Inserts a bank-style transaction straight into the tables, with its words sealed the way the app seals them.
 * Defaults: posted, Uncategorized, source `plaid`, dated 2026-12-15. Returns its id. */
export async function txn(s: BudgetSetup, o: TxnSeed): Promise<string> {
  const id = o.id ?? crypto.randomUUID();
  const name = o.name ?? 'Test purchase';
  const date = o.date ?? '2026-12-15';
  const source = o.source ?? 'plaid';
  const details = await sealText(s.env, JSON.stringify({ name, merchant: o.merchant ?? null }), budgetAad('budget_transactions', id, 'details'));
  const note = o.note ? await sealText(s.env, o.note, budgetAad('budget_transactions', id, 'note')) : null;
  const state = o.state ?? (o.splits?.length ? 'categorized' : 'uncategorized');
  const now = '2026-12-01T00:00:00.000Z';
  await s.db.batch([
    s.db.prepare(`INSERT INTO budget_transactions (id, account_id, source, plaid_transaction_id, pending, amount_cents, date, authorized_date, budget_month, details, details_mac, note, state, sorted_by, rule_id, needs_review, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, o.accountId ?? null, source, source === 'plaid' ? `plaid-${id}` : null, o.pending ? 1 : 0, o.amountCents, date, o.authorizedDate ?? null, (o.authorizedDate ?? date).slice(0, 7),
        details, await textMac(s.env, name), note, state, o.sortedBy ?? (state === 'uncategorized' ? null : 'person'), o.ruleId ?? null, o.needsReview ? 1 : 0, o.createdBy ?? null, now, now),
    ...(o.splits ?? []).map((p) => s.db.prepare('INSERT INTO budget_splits (id, transaction_id, category_id, amount_cents) VALUES (?, ?, ?, ?)').bind(crypto.randomUUID(), id, p.categoryId, p.amountCents)),
  ]);
  return id;
}

/** Every console line the code under test writes (strings and errors, objects as JSON), until `restore()`. */
export function captureLogs() {
  const lines: string[] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const saved = methods.map((m) => console[m]);
  for (const m of methods) console[m] = (...args: unknown[]) => { lines.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  return { lines, text: () => lines.join('\n'), restore() { methods.forEach((m, i) => { console[m] = saved[i]; }); } };
}

/** Replaces `fetch` and records every outgoing body, so a test can prove nothing was sent. Register a
 * catch-all webhook first (`POST /api/webhooks` to hooks.example.com). Call `restore()` in `finally`. */
export function webhookSink() {
  const previous = globalThis.fetch;
  const sent: { url: string; body: string }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, body: String(init.body ?? '') });
    return new Response('ok');
  }) as typeof fetch;
  return { sent, restore() { globalThis.fetch = previous; } };
}
