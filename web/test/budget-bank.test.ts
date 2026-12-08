import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ApiError } from '../src/apiError.ts'
import { budgetApi, setBudgetTransport, type BankConnection, type BudgetAccount, type CheckAnswer, type Transaction } from '../src/budget-api.ts'
import {
  accountLine, attachedText, bankBanner, matchedNotice, canRefresh, refreshWaitText, refreshTooSoonText, refreshedText, unlinkedText, connectBlock, connectNotice, connectionsNeedingReconnect, disconnectedText, lastUpdatedText, matchChoices, matchComplete, needsReconnect, outcomeText,
  NEW_ACCOUNT, pollGivesUp, POLL_GIVE_UP_MS, POLL_MS, slotsLeftText, slotsText, statusChip, statusHelp,
} from '../src/budget-bank.ts'
import { transactionBadges } from '../src/budget.ts'

afterEach(() => setBudgetTransport())
const NOW = new Date('2026-12-07T12:00:00Z').getTime()
const ISO = (min: number) => new Date(NOW - min * 60_000).toISOString()
const acct = (p: Partial<BudgetAccount> = {}): BudgetAccount => ({
  id: 'a1', connectionId: 'c1', institutionName: 'Harbor Bank', name: 'Everyday Checking', mask: '1234', type: 'depository', subtype: 'checking', inBudget: true,
  balanceCents: null, availableCents: null, balanceAt: null, version: 1, ...p,
})
const conn = (p: Partial<BankConnection> = {}): BankConnection => ({
  id: 'c1', institutionName: 'Harbor Bank', status: 'ok', expiresSoon: false, lastSyncedAt: ISO(5), accounts: [acct()], createdBy: 'm1', refreshAvailableAt: null, matchLinkId: null, restored: false, ...p,
})

test('WB-10: every connection status is said in words, and the ones that need you are marked', () => {
  assert.deepEqual(statusChip(conn({ status: 'importing' }), NOW), { key: 'importing', text: 'Importing…', attention: false })
  assert.equal(statusChip(conn(), NOW).text, 'Up to date (checked 5 minutes ago)')
  assert.equal(statusChip(conn({ status: 'needs_login' }), NOW).text, 'Needs you to sign in again')
  assert.equal(statusChip(conn({ status: 'needs_login' }), NOW).attention, true)
  assert.equal(statusChip(conn({ status: 'trouble' }), NOW).text, 'Having trouble')
  assert.equal(statusChip(conn({ status: 'disconnected' }), NOW).text, 'Disconnected')
  assert.equal(statusChip(conn({ lastSyncedAt: null }), NOW).text, 'Up to date', 'no time to say yet')
  assert.equal(statusChip(conn({ expiresSoon: true }), NOW).text, 'Access ends soon')
})

test('WB-10b R15.5: a restored bank says "Disconnected: reconnect to resume importing", and says how; a bank you disconnected says plain "Disconnected"', () => {
  const restored = conn({ status: 'disconnected', restored: true })
  assert.deepEqual(statusChip(restored, NOW), { key: 'disconnected', text: 'Disconnected: reconnect to resume importing', attention: false })
  assert.equal(statusChip(conn({ status: 'disconnected' }), NOW).text, 'Disconnected')
  assert.equal(statusHelp(restored), 'Connect Harbor Bank again to resume importing. Its transactions stay in the budget.')
  assert.equal(statusHelp(conn({ status: 'disconnected' })), 'Importing has stopped. Its transactions stay in the budget.')
  assert.equal(needsReconnect(restored), false, 'Connect a bank is how a restored one comes back, not Reconnect')
})

test('WB-11: Reconnect shows for a bank that needs sign-in or whose access ends soon, never for a disconnected one', () => {
  assert.equal(needsReconnect(conn({ status: 'needs_login' })), true)
  assert.equal(needsReconnect(conn({ expiresSoon: true })), true)
  assert.equal(needsReconnect(conn({ status: 'trouble' })), false)
  assert.equal(needsReconnect(conn({ status: 'disconnected', expiresSoon: true })), false)
  assert.deepEqual(connectionsNeedingReconnect([conn({ id: 'x' }), conn({ id: 'y', status: 'needs_login' })]).map(c => c.id), ['y'])
})

test('WB-12: "[n] of 10 bank connections used", and how many are left only when 2 or fewer are', () => {
  assert.equal(slotsText(3, 10), '3 of 10 bank connections used')
  assert.equal(slotsLeftText(2), '2 bank connections left. A bank you disconnect or a duplicate still uses one.')
  assert.equal(slotsLeftText(1), '1 bank connection left. A bank you disconnect or a duplicate still uses one.')
  assert.equal(slotsLeftText(null), null)
})

test('WB-13: Connect is disabled with the reason when Plaid is off or every connection is used', () => {
  assert.equal(connectBlock({ plaidConfigured: true, connectionsUsed: 3, connectionLimit: 10 }), null)
  assert.equal(connectBlock({ plaidConfigured: false, connectionsUsed: 0, connectionLimit: 10 }), "Bank connections aren't set up on this server. You can still add transactions by hand.")
  assert.match(connectBlock({ plaidConfigured: true, connectionsUsed: 10, connectionLimit: 10 }) ?? '', /^All 10 bank connections are used/)
  assert.match(connectBlock({ plaidConfigured: true, connectionsUsed: 11, connectionLimit: 10 }) ?? '', /^All 10 bank connections are used/)
})

test('WB-14: the connect notice lists the banks already connected with their accounts, and points to Reconnect', () => {
  const n = connectNotice([conn(), conn({ id: 'c2', institutionName: 'Blue Credit', accounts: [acct({ id: 'a2', name: 'Rewards Card', mask: null })] }), conn({ id: 'c3', status: 'disconnected' })])
  assert.deepEqual(n.banks, [{ id: 'c1', name: 'Harbor Bank', accounts: ['Everyday Checking ••1234'] }, { id: 'c2', name: 'Blue Credit', accounts: ['Rewards Card'] }])
  assert.equal(n.hint, 'Already connected? Use Reconnect on that bank instead of connecting it again.')
  assert.equal(connectNotice([]).banks.length, 0)
})

test('WB-15: an account is named with its last 4 digits', () => {
  assert.equal(accountLine(acct()), 'Everyday Checking ••1234')
  assert.equal(accountLine(acct({ mask: null })), 'Everyday Checking')
})

test('WB-16: each outcome of the bank sign-in has its own plain words', () => {
  const r = (p: Partial<CheckAnswer>): CheckAnswer => ({ status: 'waiting', message: null, connectionId: null, attached: [], asks: [], ...p })
  assert.equal(outcomeText(r({ status: 'waiting' })), null)
  assert.equal(outcomeText(r({ status: 'exited' })), "Your bank wasn't connected.")
  assert.equal(outcomeText(r({ status: 'finished' })), 'Your bank is connected. Importing its transactions now.')
  assert.equal(outcomeText(r({ status: 'duplicate' })), "That bank and those accounts were already connected, so the new connection was removed. It still used one of your bank connections, and that isn't given back.")
  assert.equal(outcomeText(r({ status: 'needs_match' })), 'Tell us which account is which before importing.')
})

test('WB-17: accounts that joined an old one are named', () => {
  assert.equal(attachedText([]), null)
  assert.equal(attachedText([{ accountId: 'a', name: 'Everyday Checking', mask: '1234' }]), 'Kept its history: Everyday Checking ••1234 is the same account as before.')
  assert.equal(attachedText([{ accountId: 'a', name: 'A', mask: null }, { accountId: 'b', name: 'B', mask: '9' }]), 'Kept their history: A, B ••9 are the same accounts as before.')
})

test('WB-18: matching choices: each disconnected candidate, then "A new account"; done when every question is answered', () => {
  const ask = { plaidAccountId: 'p1', name: 'Checking', mask: '1234', type: 'depository', candidates: [{ accountId: 'old1', name: 'Everyday Checking', mask: '1234' }, { accountId: 'old2', name: 'Bills', mask: null }] }
  assert.deepEqual(matchChoices(ask), [{ value: 'old1', label: 'Same account as Everyday Checking ••1234' }, { value: 'old2', label: 'Same account as Bills' }, { value: NEW_ACCOUNT, label: 'A new account' }])
  assert.equal(matchComplete([ask], {}), false)
  assert.equal(matchComplete([ask], { p1: NEW_ACCOUNT }), true, 'a new account is an answer')
  assert.equal(matchComplete([ask], { p1: 'old1' }), true)
})

test('WB-19: polling keeps going every few seconds, and stops after half an hour', () => {
  assert.ok(POLL_MS >= 2000 && POLL_MS <= 5000)
  assert.equal(pollGivesUp(0), false)
  assert.equal(pollGivesUp(POLL_GIVE_UP_MS - 1), false)
  assert.equal(pollGivesUp(POLL_GIVE_UP_MS), true)
})

test('WB-20: "Last updated" says when, or that nothing has come in yet', () => {
  assert.equal(lastUpdatedText(conn(), NOW), 'Last updated 5 minutes ago')
  assert.equal(lastUpdatedText(conn({ lastSyncedAt: null }), NOW), 'Not updated yet')
})

test('WB-21: Refresh is offered only for a bank that is connected and not already importing', () => {
  assert.equal(canRefresh(conn()), true)
  assert.equal(canRefresh(conn({ status: 'trouble' })), true)
  assert.equal(canRefresh(conn({ status: 'importing' })), false)
  assert.equal(canRefresh(conn({ status: 'needs_login' })), false)
  assert.equal(canRefresh(conn({ status: 'disconnected' })), false)
})

test('WB-22: a failed removal at the bank still says it was disconnected here; deleted transactions are said too', () => {
  const a = { removedAtPlaid: true, bankMayStillList: false, transactionsDeleted: false, message: null }
  assert.equal(disconnectedText('Harbor Bank', a), 'Disconnected: Harbor Bank')
  assert.equal(disconnectedText('Harbor Bank', { ...a, removedAtPlaid: false, bankMayStillList: true, message: 'x' }), 'Disconnected here. Harbor Bank may still list Kinwall as connected.')
  assert.equal(disconnectedText('Harbor Bank', { ...a, transactionsDeleted: true }), 'Disconnected: Harbor Bank. Its transactions were deleted.')
})

test('WB-29: revoked says "Bank access removed", needs a grown-up, offers no Reconnect and no Refresh', () => {
  const c = conn({ status: 'revoked' })
  assert.deepEqual(statusChip(c, NOW), { key: 'revoked', text: 'Bank access removed', attention: true })
  assert.equal(needsReconnect(c), false)
  assert.equal(canRefresh(c, NOW), false)
  assert.equal(statusHelp(c), 'Harbor Bank no longer lets Kinwall in. Disconnect it and connect it again to keep importing. Its transactions stay in the budget.')
  assert.equal(bankBanner([c]), null)
  assert.equal(needsReconnect(conn({ status: 'revoked', expiresSoon: true })), false)
})

test('WB-30: Refresh is on only for a connected bank that is free to check; otherwise it says when', () => {
  assert.equal(canRefresh(conn(), NOW), true)
  assert.equal(canRefresh(conn({ status: 'trouble' }), NOW), true)
  assert.equal(canRefresh(conn({ status: 'importing' }), NOW), false)
  assert.equal(canRefresh(conn({ matchLinkId: 'l1' }), NOW), false, 'accounts wait to be matched')
  assert.equal(canRefresh(conn({ refreshAvailableAt: ISO(-10) }), NOW), false, 'checked within 15 minutes')
  assert.equal(canRefresh(conn({ refreshAvailableAt: ISO(1) }), NOW), true, 'the wait is over')
  assert.equal(refreshWaitText(conn({ refreshAvailableAt: ISO(-10) }), NOW), 'You can check again in 10 minutes')
  assert.equal(refreshWaitText(conn(), NOW), null)
  assert.equal(refreshWaitText(conn({ refreshAvailableAt: ISO(1) }), NOW), null)
  assert.equal(refreshWaitText(conn({ status: 'needs_login', refreshAvailableAt: ISO(-10) }), NOW), null)
})

test('WB-31: a refused Refresh (429) says when to try again; the other answers say what happened', () => {
  const e = new ApiError(429, 'Checked a moment ago.', { error: 'Checked a moment ago.', lastSyncedAt: ISO(3), availableAt: ISO(-12) })
  assert.equal(refreshTooSoonText(e, NOW), 'Checked just now. You can check again in 12 minutes.')
  assert.equal(refreshTooSoonText(new ApiError(429, 'Too many tries', { error: 'Too many tries' }), NOW), null)
  assert.equal(refreshTooSoonText(new ApiError(409, 'x', {}), NOW), null)
  assert.equal(refreshTooSoonText(new Error('x'), NOW), null)
  const ans = { status: 'ok' as const, lastSyncedAt: ISO(0), lastRefreshAt: ISO(0), checked: true, importing: false }
  assert.equal(refreshedText('Harbor Bank', ans).text, 'Checked Harbor Bank')
  assert.equal(refreshedText('Harbor Bank', { ...ans, importing: true }).text, 'Checked Harbor Bank. More is still coming in.')
  assert.deepEqual(refreshedText('Harbor Bank', { ...ans, checked: false, status: 'trouble' }), { text: "Couldn't reach Harbor Bank just now. We'll keep trying.", bad: true })
})

test('WB-32: Undo match says what happened to each side, from both rows the server sends back', () => {
  const row = (state: Transaction['state'] = 'uncategorized') => ({ state })
  assert.equal(unlinkedText([row(), row()]), 'Match undone: both sides are back in To sort')
  assert.equal(unlinkedText([row(), row('categorized')]), 'Match undone. A side you sorted keeps its category.')
})

test('WB-23: a matched pair is labeled Transfer or Card payment', () => {
  const tx = (p: Partial<Transaction>): Transaction => ({
    id: 't', accountId: 'a', source: 'plaid', pending: false, amountCents: 5000, date: '2026-12-01', budgetMonth: '2026-12', name: 'x', merchant: null, note: null, state: 'excluded', sortedBy: 'transfer',
    splits: [], needsReview: false, hint: null, version: 1, createdBy: null, ...p,
  })
  const keys = (x: Transaction) => transactionBadges(x).map(b => `${b.key}:${b.text}`)
  assert.deepEqual(keys(tx({ linkKind: 'card_payment' })), ['not-in-budget:Not in budget', 'link:Card payment'])
  assert.deepEqual(keys(tx({ linkKind: 'transfer' })), ['not-in-budget:Not in budget', 'link:Transfer'])
  assert.deepEqual(keys(tx({ linkKind: null, state: 'uncategorized', sortedBy: null, hint: 'transfer' })), ['hint:Looks like a transfer or card payment'])
})

test('WB-24: the bank calls go through the Budget transport, with the connection id in the path and nothing in a query but the delete choice', async () => {
  const calls: { path: string; init: any }[] = []
  setBudgetTransport(async (path, init) => { calls.push({ path, init }); return {} })
  await budgetApi.connect(); await budgetApi.connect('c 1'); await budgetApi.checkConnect('l1'); await budgetApi.matchConnect('l1', [{ plaidAccountId: 'p', accountId: null }])
  await budgetApi.refreshConnection('c1'); await budgetApi.disconnect('c1', false); await budgetApi.disconnect('c1', true); await budgetApi.unlinkTransaction('t/1')
  assert.deepEqual(calls.map(c => `${c.init.method} ${c.path}`), [
    'POST api/budget/connect', 'POST api/budget/connect', 'POST api/budget/connect/l1/check', 'POST api/budget/connect/l1/match',
    'POST api/budget/connections/c1/refresh', 'DELETE api/budget/connections/c1', 'DELETE api/budget/connections/c1?deleteTransactions=true', 'POST api/budget/transactions/t%2F1/unlink',
  ])
  assert.deepEqual(JSON.parse(calls[1].init.body), { connectionId: 'c 1' })
})

test("WB-25: a 429 from Refresh keeps the server's plain message", async () => {
  setBudgetTransport(async () => { throw new ApiError(429, 'Checked a moment ago. Try again in a few minutes.', { error: 'Checked a moment ago. Try again in a few minutes.' }) })
  await assert.rejects(budgetApi.refreshConnection('c1'), (e: Error) => e.message === 'Checked a moment ago. Try again in a few minutes.')
})

test('WB-26: the accounts screen never shows the words Budget must not say', () => {
  const src = readFileSync(new URL('../src/BudgetAccounts.tsx', import.meta.url), 'utf8') + readFileSync(new URL('../src/budget-bank.ts', import.meta.url), 'utf8')
  const text = [...src.matchAll(/\bt[cn]?\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g)].map(m => m[2]).join('\n')
  assert.ok(text.length > 200)
  assert.doesNotMatch(text, /\bItem\b|excluded|allocation|link token|access token/i)
})

test('WB-27: the Budget screen says which bank needs you, or that one is importing', () => {
  assert.equal(bankBanner([conn()]), null)
  assert.deepEqual(bankBanner([conn({ id: 'y', status: 'needs_login', institutionName: 'Blue Credit' })]), { kind: 'reconnect', connectionId: 'y', text: 'Blue Credit needs you to sign in again.' })
  assert.deepEqual(bankBanner([conn({ id: 'y', expiresSoon: true })]), { kind: 'reconnect', connectionId: 'y', text: "Harbor Bank says Kinwall's access will end soon." })
  assert.equal(bankBanner([conn({ id: 'a', status: 'needs_login' }), conn({ id: 'b', status: 'needs_login', institutionName: 'Blue Credit' })])?.text, 'Harbor Bank needs you to sign in again. 1 more bank needs it too.')
  assert.equal(bankBanner([conn({ id: 'a', status: 'needs_login' }), conn({ id: 'b', status: 'needs_login' }), conn({ id: 'c', status: 'needs_login' })])?.text, 'Harbor Bank needs you to sign in again. 2 more banks need it too.')
  assert.deepEqual(bankBanner([conn({ status: 'importing' })]), { kind: 'importing', connectionId: 'c1', text: 'Importing from Harbor Bank…' })
  assert.equal(bankBanner([conn({ status: 'importing' }), conn({ id: 'z', status: 'needs_login' })])?.kind, 'reconnect', 'a bank that needs you comes first')
  assert.equal(bankBanner([conn({ status: 'disconnected', expiresSoon: true })]), null)
})

test('WB-28: a matched row explains what Undo match does', () => {
  assert.equal(matchedNotice('card_payment'), 'Card payment: left out of the budget so it isn\'t counted twice. To count it anyway, undo the match and pick a category.')
  assert.equal(matchedNotice('transfer'), 'Transfer: left out of the budget so it isn\'t counted twice. To count it anyway, undo the match and pick a category.')
})
