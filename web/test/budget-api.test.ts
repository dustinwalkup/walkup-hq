import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ApiError } from '../src/apiError.ts'
import { BudgetConflictError, BudgetLockedError, budgetApi, budgetRequest, mapBudgetError, queryString, setBudgetTransport } from '../src/budget-api.ts'
import { endSession, sessionOpen, startSession } from '../src/budget-session.ts'

afterEach(() => { setBudgetTransport(); endSession() })
const calls: { path: string; init: any }[] = []
const record = (answer: unknown = {}) => { calls.length = 0; setBudgetTransport(async (path, init) => { calls.push({ path, init }); return answer }) }

test('WA-01: the offline cache pattern never matches a Budget path', () => {
  const src = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8')
  const pattern = src.match(/^const CACHEABLE = (\/.*\/)$/m)?.[1]
  assert.ok(pattern, 'CACHEABLE is still in api.ts')
  const re = new RegExp(pattern.slice(1, -1))
  for (const p of ['api/budget', 'api/budget/access', 'api/budget/months/2026-12', 'api/budget/transactions?q=milk', 'api/budget/rules']) assert.equal(re.test(p), false, p)
  assert.equal(re.test('api/school'), true, 'the pattern itself still works')
})

test('WA-02: calls go through request and never through get', () => {
  const src = readFileSync(new URL('../src/budget-api.ts', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '')
  assert.match(src, /\.request\(/)
  assert.doesNotMatch(src, /\bget\(|cachedGet|CACHEABLE/)
  const api = readFileSync(new URL('../src/api.ts', import.meta.url), 'utf8')
  assert.match(api, /export \{ req as request \}/)
})

test('WA-02: X-Budget-Session is sent only while a session is open', async () => {
  record()
  await budgetApi.settings()
  assert.equal(calls[0].init.headers['X-Budget-Session'], undefined)
  startSession('secret-token')
  await budgetApi.settings()
  assert.equal(calls[1].init.headers['X-Budget-Session'], 'secret-token')
  assert.equal(calls[1].path, 'api/budget/settings')
})

test('calls use the right method, path and body', async () => {
  record({ rules: [{ id: 'r1' }] })
  await budgetApi.setPlan('2026-12', 'cat 1', 5000, 3)
  assert.deepEqual([calls[0].path, calls[0].init.method, calls[0].init.body], ['api/budget/months/2026-12/plans/cat%201', 'PUT', '{"plannedCents":5000,"version":3}'])
  await budgetApi.startMonth('2026-12', '2026-11')
  assert.equal(calls[1].init.body, '{"copyFrom":"2026-11"}')
  await budgetApi.startMonth('2026-12')
  assert.equal(calls[2].init.body, '{}')
  await budgetApi.transactions({ month: '2026-12', filter: 'to-sort', q: '' })
  assert.equal(calls[3].path, 'api/budget/transactions?month=2026-12&filter=to-sort')
  assert.deepEqual((await budgetApi.rules()).map(r => r.id), ['r1'])
  assert.deepEqual((await budgetApi.reorderRules(['r1'])).map(r => r.id), ['r1'], 'the new order comes back as { rules }')
  await budgetApi.setPlan('2026-12', 'cat1', 5000, null)
  assert.equal(calls.at(-1)!.init.body, '{"plannedCents":5000}', 'a first plan has no version to send')
  record()
  await budgetApi.openWithPin('123456')
  assert.equal(calls[0].init.quiet, true, 'unlocking never says "Saved"')
  await budgetApi.deleteTransaction('t/1')
  assert.equal(calls[1].path, 'api/budget/transactions/t%2F1')
})

test('every other call hits its path', async () => {
  record()
  const all: Promise<unknown>[] = [
    budgetApi.access(), budgetApi.rev(), budgetApi.setStartMonth('2026-11'), budgetApi.passkeyOptions(), budgetApi.passkeyVerify({}), budgetApi.closeSession(),
    budgetApi.setPin('123456'), budgetApi.removePin(), budgetApi.setup(true), budgetApi.groups(), budgetApi.createGroup({ name: 'Food', kind: 'spending' }),
    budgetApi.patchGroup('g', { version: 1 }), budgetApi.deleteGroup('g'), budgetApi.createCategory({ groupId: 'g', name: 'Tacos' }),
    budgetApi.patchCategory('c', { version: 1 }), budgetApi.deleteCategory('c'), budgetApi.month('2026-12'), budgetApi.createTransaction({ date: '2026-12-01', amountCents: 100, name: 'x' }),
    budgetApi.patchTransaction('t', { version: 1 }), budgetApi.createRule({ field: 'merchant', match: 'is', pattern: 'x', outcome: 'excluded' }),
    budgetApi.patchRule('r', { version: 1 }), budgetApi.deleteRule('r'), budgetApi.reorderRules(['a']), budgetApi.previewRule('r'), budgetApi.applyRule('r'),
  ]
  await Promise.all(all)
  assert.equal(calls.length, all.length)
  assert.ok(calls.every(c => c.path.startsWith('api/budget/')))
})

test('WA-03: a 409 becomes a conflict with the current row and the name', async () => {
  const body = { error: 'Sam changed this since you opened it.', current: { id: 't1', version: 4 }, changedBy: 'Sam' }
  setBudgetTransport(async () => { throw new ApiError(409, body.error, body) })
  await assert.rejects(budgetApi.settings(), (e: unknown) => {
    assert.ok(e instanceof BudgetConflictError)
    assert.equal(e.message, 'Sam changed this since you opened it.')
    assert.deepEqual(e.current, { id: 't1', version: 4 })
    assert.equal(e.changedBy, 'Sam')
    return true
  })
  const bare = mapBudgetError(new ApiError(409, 'x'))
  assert.ok(bare instanceof BudgetConflictError && bare.current === null && bare.changedBy === null)
})

test('WA-03: a 401 locked answer becomes a locked error and ends the session', async () => {
  startSession('tok')
  setBudgetTransport(async () => { throw new ApiError(401, 'Sign in to open Budget', { error: 'Sign in to open Budget', locked: true }) })
  await assert.rejects(budgetRequest('/groups'), (e: unknown) => e instanceof BudgetLockedError && e.locked === true)
  assert.equal(sessionOpen(), false)
})

test('other errors pass through untouched', async () => {
  startSession('tok')
  const plain = new ApiError(401, 'Not signed in', { error: 'Not signed in' })
  assert.equal(mapBudgetError(plain), plain)
  assert.equal(sessionOpen(), true, 'a plain 401 is not a locked Budget')
  const other = new Error('offline')
  assert.equal(mapBudgetError(other), other)
  assert.equal(mapBudgetError(new ApiError(500, 'x', 'not an object')).constructor, ApiError)
})

test('queryString skips empty values', () => {
  assert.equal(queryString({ a: undefined, b: '' }), '')
  assert.equal(queryString({ q: 'a b' }), '?q=a+b')
})
