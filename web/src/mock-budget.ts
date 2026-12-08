// In-memory Budget for VITE_MOCK only (the server: routes/budget*.ts). The demo family (all made up:
// Alex and Sam plan the household money) has a month in progress that shows every case the screen
// handles: a pending charge, a split, a row in review, a refund, a card payment that looks like a
// transfer, an over-budget category, one bought by hand and one left out of the budget. The month
// numbers are worked out here from the rows by the same rules as the server (posted only; a row in
// review counts its parts and the rest is "Needs review"). `?budget=empty` starts with no categories,
// to see the first-run choice. A shared screen (`?birthdayDevice=shared`) asks for the PIN 123456.
import { mock } from './mock.ts'
import { dateKey } from './date.ts'
import { ApiError } from './apiError.ts'
import { addMonths, monthOf } from './budget.ts'
import { money } from './i18n.ts'
import type { AccessAnswer, BankConnection, BudgetAccount, BudgetCategory, BudgetGroup, BudgetRule, CheckAnswer, MatchAsk, MonthView, Split, Transaction } from './budget-api.ts'

const copy = <T,>(x: T): T => structuredClone(x)
const uid = () => crypto.randomUUID()
const today = dateKey(new Date())
const thisMonth = monthOf(today)
const day = (monthsBack: number, d: number) => `${addMonths(thisMonth, -monthsBack)}-${String(d).padStart(2, '0')}`
const daysAgo = (n: number) => dateKey(new Date(Date.now() - n * 86_400_000))
const MOCK_PIN = '123456'

type Group = BudgetGroup
let groups: Group[] = []
let categories: BudgetCategory[] = []
const plans = new Map<string, { plannedCents: number; version: number }>() // `${month}|${categoryId}`
const months = new Set<string>() // months that have a plan
let transactions: Transaction[] = []
let rules: BudgetRule[] = []
let rev = 1
// Release 2: bank connections. Fake banks only. `?bank=off` shows Plaid not set up; `?bank=full` has every connection used;
// `?bank=plaid-fails` makes Disconnect say the bank may still list Kinwall (and Refresh not reach the bank);
// `?bank=left2` has 8 of 10 used; `?bank=revoked` adds a bank whose access was removed; `?bank=expires` makes Harbor Bank's access end soon;
// `?bank=checked` has Harbor Bank just checked, so Refresh says when it works again;
// `?bank=restored` adds a bank that came back from a backup: "Disconnected: reconnect to resume importing".
let connections: BankConnection[] = []
let connectionsUsed = 2
const links = new Map<string, { connectionId: string | null; polls: number; reconnect: string | null; outcome: CheckAnswer['status'] | null }>()
const pairs = new Map<string, string>() // a matched row's id -> the other side's id
let newBanks = 0
let importingUntil = 0
const bankMode = () => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('bank'))
let startMonth: string = addMonths(thisMonth, -1)
let pinSet = true
let token: string | null = null
let wrongPins = 0

const STARTER: [string, 'income' | 'spending', string[]][] = [
  ['Income', 'income', ['Paycheck 1', 'Paycheck 2']],
  ['Giving', 'spending', ['Church', 'Charity']],
  ['Saving', 'spending', ['Emergency fund']],
  ['Housing', 'spending', ['Mortgage or rent', 'Electricity', 'Internet']],
  ['Transportation', 'spending', ['Gas', 'Car maintenance']],
  ['Food', 'spending', ['Groceries', 'Restaurants']],
  ['Personal', 'spending', ['Fun money', 'Subscriptions']],
  ['Health', 'spending', ['Doctor visits', 'Medicine and vitamins']],
]
const EMOJI: Record<string, string> = { Groceries: '🛒', Restaurants: '🍕', Gas: '⛽', 'Fun money': '🎈', Church: '⛪', 'Emergency fund': '🛟', Internet: '🌐', Electricity: '💡', 'Paycheck 1': '💵', 'Paycheck 2': '💵' }
const cat = (name: string) => categories.find(c => c.name === name)!.id

function seedGroups() {
  groups = []; categories = []
  STARTER.forEach(([name, kind, cats], gi) => {
    const g: Group = { id: `g${gi}`, name, kind, sort: gi, archived: false, version: 1 }
    groups.push(g)
    cats.forEach((c, ci) => categories.push({ id: `c-${gi}-${ci}`, groupId: g.id, name: c, emoji: EMOJI[c] ?? null, sort: ci, archived: false, version: 1 }))
  })
}

function seedPlans(month: string, scale = 1) {
  months.add(month)
  const planned: Record<string, number> = {
    'Paycheck 1': 210000, 'Paycheck 2': 180000, Church: 39000, Charity: 5000, 'Emergency fund': 30000, 'Mortgage or rent': 150000, Electricity: 14000, Internet: 7000,
    Gas: 18000, 'Car maintenance': 5000, Groceries: 60000, Restaurants: 15000, 'Fun money': 5000, Subscriptions: 4000, 'Doctor visits': 5000, 'Medicine and vitamins': 3000,
  }
  for (const [name, cents] of Object.entries(planned)) plans.set(`${month}|${cat(name)}`, { plannedCents: Math.round(cents * scale), version: 1 })
}

const base = (p: Partial<Transaction> & Pick<Transaction, 'id' | 'date' | 'amountCents' | 'name'>): Transaction => ({
  accountId: 'acct-checking', source: 'plaid', pending: false, budgetMonth: monthOf(p.date), merchant: null, note: null, state: 'uncategorized', sortedBy: null,
  splits: [], needsReview: false, hint: null, version: 1, createdBy: null, ...p,
})
const one = (name: string, cents: number): Split[] => [{ id: uid(), categoryId: cat(name), amountCents: cents }]

function seedTransactions() {
  const d = (n: number) => daysAgo(n)
  const sorted = (p: Partial<Transaction> & Pick<Transaction, 'id' | 'date' | 'amountCents' | 'name'>, category: string, by: Transaction['sortedBy'] = 'person') =>
    base({ ...p, state: 'categorized', sortedBy: by, splits: one(category, p.amountCents) })
  transactions = [
    base({ id: 'tx-pending', date: d(0), amountCents: 4000, name: 'Corner Market', merchant: 'Corner Market', pending: true, state: 'categorized', sortedBy: 'person', splits: one('Groceries', 4000) }),
    base({ id: 'tx-review', date: d(1), amountCents: 5230, name: 'Pizza Palace', merchant: 'Pizza Palace', state: 'categorized', sortedBy: 'person', needsReview: true, splits: one('Restaurants', 4800), note: 'Tip was bigger than we thought' }),
    base({ id: 'tx-hint', date: d(1), amountCents: 30000, name: 'Online payment, thank you', hint: 'transfer', accountId: 'acct-card' }),
    base({ id: 'tx-uncat', date: d(2), amountCents: 1899, name: 'Sunny Streaming', merchant: 'Sunny Streaming' }),
    base({ id: 'tx-uncat2', date: d(2), amountCents: 3150, name: 'Hardware Barn', merchant: 'Hardware Barn' }),
    base({ id: 'tx-income2', date: d(3), amountCents: -180000, name: 'Direct deposit: Sam’s work', merchant: null }),
    sorted({ id: 'tx-income1', date: d(3), amountCents: -210000, name: 'Direct deposit: Alex’s work' }, 'Paycheck 1'),
    sorted({ id: 'tx-groc1', date: d(4), amountCents: 8642, name: 'Green Basket Grocery', merchant: 'Green Basket' }, 'Groceries'),
    base({
      id: 'tx-split', date: d(5), amountCents: 12000, name: 'Big Box Store', merchant: 'Big Box Store', state: 'categorized', sortedBy: 'person',
      splits: [{ id: uid(), categoryId: cat('Groceries'), amountCents: 8000 }, { id: uid(), categoryId: cat('Fun money'), amountCents: 4000 }],
    }),
    sorted({ id: 'tx-gas', date: d(6), amountCents: 4210, name: 'Fuel Stop 12', merchant: 'Fuel Stop' }, 'Gas', 'rule'),
    sorted({ id: 'tx-out1', date: d(7), amountCents: 7420, name: 'Taco Town', merchant: 'Taco Town' }, 'Restaurants'),
    sorted({ id: 'tx-out2', date: d(8), amountCents: 10800, name: 'Harbor Grill', merchant: 'Harbor Grill' }, 'Restaurants'),
    sorted({ id: 'tx-fun', date: d(9), amountCents: 1200, name: 'Trail Outfitters', merchant: 'Trail Outfitters' }, 'Fun money'),
    sorted({ id: 'tx-refund', date: d(10), amountCents: -3000, name: 'Trail Outfitters refund', merchant: 'Trail Outfitters' }, 'Fun money'),
    base({ id: 'tx-hand', date: d(11), amountCents: 2300, name: 'Farmers market (cash)', accountId: null, source: 'manual', state: 'categorized', sortedBy: 'person', splits: one('Groceries', 2300), createdBy: 'm2' }),
    base({ id: 'tx-out-of', date: d(12), amountCents: 50000, name: 'Move to savings', merchant: null, state: 'excluded', sortedBy: 'person' }),
    sorted({ id: 'tx-old1', date: day(1, 20), amountCents: 9100, name: 'Green Basket Grocery', merchant: 'Green Basket' }, 'Groceries'),
    sorted({ id: 'tx-old2', date: day(1, 14), amountCents: 5600, name: 'Taco Town', merchant: 'Taco Town' }, 'Restaurants'),
  ].map(x => ({ ...x, budgetMonth: x.budgetMonth }))
  // Money from the first days of a month that already ended belongs to that month (the rows above use "days ago").
}

const account = (p: Partial<BudgetAccount> & Pick<BudgetAccount, 'id' | 'name'>): BudgetAccount => ({
  connectionId: null, institutionName: null, mask: null, type: 'depository', subtype: 'checking', inBudget: true, balanceCents: null, availableCents: null, balanceAt: null, version: 1, ...p,
})
function seedBank() {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
  connections = [
    {
      id: 'c-harbor', institutionName: 'Harbor Bank', status: 'ok', expiresSoon: false, lastSyncedAt: ago(12), createdBy: 'm1', refreshAvailableAt: null, matchLinkId: null, restored: false,
      accounts: [
        account({ id: 'acct-checking', connectionId: 'c-harbor', institutionName: 'Harbor Bank', name: 'Everyday Checking', mask: '1234' }),
        account({ id: 'acct-savings', connectionId: 'c-harbor', institutionName: 'Harbor Bank', name: 'Rainy Day Savings', mask: '5678', subtype: 'savings', inBudget: false }),
      ],
    },
    {
      id: 'c-blue', institutionName: 'Blue Credit', status: 'needs_login', expiresSoon: false, lastSyncedAt: ago(60 * 30), createdBy: 'm2', refreshAvailableAt: null, matchLinkId: null, restored: false,
      accounts: [account({ id: 'acct-card', connectionId: 'c-blue', institutionName: 'Blue Credit', name: 'Rewards Card', mask: '4321', type: 'credit', subtype: 'credit card' })],
    },
  ]
  connectionsUsed = 2
}
const matched = (id: string, date: string, accountId: string, cents: number, name: string, kind: 'transfer' | 'card_payment') =>
  base({ id, date, accountId, amountCents: cents, name, state: 'excluded', sortedBy: 'transfer', linkKind: kind })
function seedPairs() {
  transactions.push(
    matched('tx-xfer-out', daysAgo(13), 'acct-checking', 20000, 'Transfer to Rainy Day Savings', 'transfer'), matched('tx-xfer-in', daysAgo(13), 'acct-savings', -20000, 'Transfer from Everyday Checking', 'transfer'),
    matched('tx-pay-out', daysAgo(14), 'acct-checking', 15000, 'Blue Credit card payment', 'card_payment'), matched('tx-pay-in', daysAgo(14), 'acct-card', -15000, 'Payment received, thank you', 'card_payment'),
  )
  pairs.set('tx-xfer-out', 'tx-xfer-in'); pairs.set('tx-xfer-in', 'tx-xfer-out'); pairs.set('tx-pay-out', 'tx-pay-in'); pairs.set('tx-pay-in', 'tx-pay-out')
}

function seedRules() {
  rules = [
    { id: 'rule-1', field: 'merchant', match: 'is', pattern: 'Corner Market', outcome: 'category', categoryId: cat('Groceries'), accountId: null, sort: 0, enabled: true, hits: 14, lastHitAt: new Date().toISOString(), version: 1, needsCategory: false, createdBy: 'm1' },
    { id: 'rule-2', field: 'merchant', match: 'contains', pattern: 'Fuel Stop', outcome: 'category', categoryId: cat('Gas'), accountId: null, sort: 1, enabled: true, hits: 9, lastHitAt: new Date().toISOString(), version: 1, needsCategory: false, createdBy: 'm2' },
    { id: 'rule-3', field: 'description', match: 'contains', pattern: 'Sunny Streaming', outcome: 'category', categoryId: cat('Subscriptions'), accountId: null, sort: 2, enabled: true, hits: 0, lastHitAt: null, version: 1, needsCategory: false, createdBy: 'm1' },
    { id: 'rule-4', field: 'description', match: 'contains', pattern: 'Move to savings', outcome: 'excluded', categoryId: null, accountId: null, sort: 3, enabled: true, hits: 3, lastHitAt: new Date().toISOString(), version: 1, needsCategory: false, createdBy: 'm1' },
  ]
}

let ready = false
function init() {
  if (ready) return
  ready = true
  const empty = typeof location !== 'undefined' && new URLSearchParams(location.search).get('budget') === 'empty'
  seedBank()
  if (bankMode() === 'full') connectionsUsed = 10
  if (bankMode() === 'left2') connectionsUsed = 8
  if (bankMode() === 'expires') connections[0].expiresSoon = true
  if (bankMode() === 'checked') refreshedAt.set('c-harbor', Date.now() - 3 * 60_000)
  if (bankMode() === 'revoked') {
    connections.push({
      id: 'c-green', institutionName: 'Green Valley Bank', status: 'revoked', expiresSoon: false, lastSyncedAt: new Date(Date.now() - 86_400_000 * 3).toISOString(), createdBy: 'm1', refreshAvailableAt: null, matchLinkId: null, restored: false,
      accounts: [account({ id: 'acct-green', connectionId: 'c-green', institutionName: 'Green Valley Bank', name: 'Joint Checking', mask: '7788' })],
    })
    connectionsUsed = 3
  }
  if (bankMode() === 'restored') {
    connections.push({
      id: 'restored:lakeside bank', institutionName: 'Lakeside Bank', status: 'disconnected', expiresSoon: false, lastSyncedAt: null, createdBy: null, refreshAvailableAt: null, matchLinkId: null, restored: true,
      accounts: [account({ id: 'acct-lakeside', connectionId: 'restored:lakeside bank', institutionName: 'Lakeside Bank', name: 'Family Checking', mask: '4321' })],
    })
  }
  if (empty) { startMonth = thisMonth; return }
  seedGroups()
  seedPlans(thisMonth)
  seedPlans(addMonths(thisMonth, -1), 0.95)
  seedTransactions()
  seedPairs()
  seedRules()
}

// --- The month, worked out from the rows (the server's monthView rules) ---------------------------

const kindOfCategory = (id: string) => groups.find(g => g.id === categories.find(c => c.id === id)?.groupId)?.kind

function monthView(month: string): MonthView {
  const rows = transactions.filter(x => x.budgetMonth === month)
  const posted = rows.filter(x => !x.pending && x.state !== 'excluded')
  const spent = new Map<string, number>(), pending = new Map<string, number>()
  let toSort = { count: 0, cents: 0 }, review = { count: 0, cents: 0 }, pendingTotal = 0
  for (const x of rows) {
    if (x.pending && x.state !== 'excluded') {
      pendingTotal += x.amountCents > 0 ? x.amountCents : 0
      for (const s of x.splits) if (s.amountCents > 0) pending.set(s.categoryId, (pending.get(s.categoryId) ?? 0) + s.amountCents)
    }
  }
  for (const x of posted) {
    const parts = x.splits.reduce((n, s) => n + s.amountCents, 0)
    for (const s of x.splits) spent.set(s.categoryId, (spent.get(s.categoryId) ?? 0) + s.amountCents)
    if (x.state === 'uncategorized') { toSort = { count: toSort.count + 1, cents: toSort.cents + x.amountCents } }
    else if (x.needsReview) review = { count: review.count + 1, cents: review.cents + (x.amountCents - parts) }
  }
  const view = groups.filter(g => !g.archived || categories.some(c => c.groupId === g.id && (plans.has(`${month}|${c.id}`) || spent.has(c.id)))).sort((a, b) => a.sort - b.sort).map(g => {
    const cats = categories.filter(c => c.groupId === g.id && (!c.archived || plans.has(`${month}|${c.id}`) || spent.has(c.id))).sort((a, b) => a.sort - b.sort).map(c => {
      const plan = plans.get(`${month}|${c.id}`)
      const plannedCents = plan?.plannedCents ?? 0
      const spentCents = g.kind === 'income' ? 0 - (spent.get(c.id) ?? 0) : spent.get(c.id) ?? 0
      return { id: c.id, plannedCents, spentCents, remainingCents: plannedCents - spentCents, pendingCents: pending.get(c.id) ?? 0, planVersion: plan?.version ?? null }
    })
    const sum = (k: 'plannedCents' | 'spentCents' | 'remainingCents' | 'pendingCents') => cats.reduce((n, c) => n + c[k], 0)
    return { id: g.id, plannedCents: sum('plannedCents'), spentCents: sum('spentCents'), remainingCents: sum('remainingCents'), pendingCents: sum('pendingCents'), categories: cats }
  })
  const income = view.filter(g => groups.find(x => x.id === g.id)?.kind === 'income')
  const incomePlanned = income.reduce((n, g) => n + g.plannedCents, 0)
  const spendPlanned = view.filter(g => !income.includes(g)).reduce((n, g) => n + g.plannedCents, 0)
  return {
    month, hasPlan: months.has(month), groups: view, incomePlannedCents: incomePlanned, incomeReceivedCents: income.reduce((n, g) => n + g.spentCents, 0),
    leftToBudgetCents: incomePlanned - spendPlanned, pendingCents: pendingTotal, toSort, needsReview: review,
  }
}

// --- The request handler ------------------------------------------------------------------------------

const fail = (status: number, message: string, body?: unknown) => new ApiError(status, message, body ?? { error: message })
/** The server's English text with its {placeholders} filled in. */
const say = (text: string, vars: Record<string, string | number> = {}) => text.replace(/\{(\w+)\}/g, (all, k: string) => (k in vars ? String(vars[k]) : all))
const bump = () => { rev++ }

function checkVersion(row: { version: number }, sent: number, current: unknown) {
  if (row.version === sent) return
  // The demo plays the other grown-up: "Sam changed this since you opened it."
  throw fail(409, say('{name} changed this since you opened it.', { name: 'Sam' }), { error: 'conflict', current: copy(current), changedBy: 'Sam' })
}

function validSplits(x: Transaction, splits: { categoryId: string; amountCents: number }[]) {
  const sum = splits.reduce((n, s) => n + s.amountCents, 0)
  for (const s of splits) {
    if (!categories.some(c => c.id === s.categoryId)) throw fail(400, 'That category does not exist.')
    if (kindOfCategory(s.categoryId) === 'income' && s.amountCents > 0) throw fail(400, say('Income categories only take money coming in.'))
  }
  if (sum !== x.amountCents && !x.needsReview) {
    const left = x.amountCents - sum
    throw fail(400, say('The parts add up to {sum}; the purchase is {amount} ({left} left).', { sum: money(Math.abs(sum)), amount: money(Math.abs(x.amountCents)), left: money(Math.abs(left)) }))
  }
  return sum
}

const accessAnswer = (): AccessAnswer => ({ access: mock.demoKid() ? 'denied' : mock.demoWall() ? 'session-required' : 'direct', pinSet, passkeys: false, enabled: true })

export async function mockBudgetRequest(path: string, options: RequestInit & { headers?: HeadersInit }) {
  init()
  const url = new URL(path, 'https://demo.invalid')
  const parts = url.pathname.split('/').slice(3) // /api/budget/{what}/{id}/{action}
  const [what, id, action, third] = parts
  const q = url.searchParams
  const method = options.method ?? 'GET'
  const body = options.body ? JSON.parse(String(options.body)) : {}
  const headers = (options.headers ?? {}) as Record<string, string>
  const features = (await mock.getSettings()).features
  if (!features.budget) throw fail(404, 'Budget is turned off in Settings → General → Features')
  if (what === 'access') return accessAnswer()
  if (accessAnswer().access === 'denied') throw fail(403, "Budget isn't open to this device.")
  if (what === 'session') {
    if (method === 'DELETE') { token = null; return undefined }
    if (id === 'pin') {
      if (wrongPins >= 5) throw fail(429, say('Too many tries. Wait a few minutes.'), { error: 'Too many tries. Wait a few minutes.', waitMinutes: 15, retryAfterSeconds: 900 })
      if (!pinSet) throw fail(400, say('No Budget PIN is set. Open Budget with a grown-up’s passkey.'))
      if (body.pin !== MOCK_PIN) { wrongPins++; throw fail(400, say("That PIN didn't work")) }
      wrongPins = 0; token = uid()
      return { token, idleSeconds: 300, maxSeconds: 1800 }
    }
    throw fail(400, 'Passkeys need a real server.')
  }
  if (accessAnswer().access === 'session-required' && (!token || headers['X-Budget-Session'] !== token)) throw fail(401, say('Sign in to open Budget.'), { error: 'Sign in to open Budget.', locked: true })

  if (what === 'rev') return { rev }
  if (!what && method === 'DELETE') { groups = []; categories = []; plans.clear(); months.clear(); transactions = []; rules = []; connections = []; pinSet = false; token = null; bump(); return { deleted: true, couldNotRemove: [], message: 'All budget data is deleted.' } } // Delete all (task 11.3)
  if (what === 'settings') {
    if (method === 'PATCH') { startMonth = body.startMonth; bump() }
    return { startMonth, connectionsUsed, connectionLimit: 10, plaidConfigured: bankMode() !== 'off' }
  }
  if (what === 'pin') {
    if (accessAnswer().access !== 'direct') throw fail(403, "Budget isn't open to this device.")
    if (method === 'PUT' && !/^\d{6,12}$/.test(String(body.pin ?? ''))) throw fail(400, say('The PIN must be 6 to 12 digits'))
    pinSet = method === 'PUT'; bump(); return undefined
  }
  if (what === 'setup') {
    if (!groups.length) {
      if (body.starter) { seedGroups(); seedPlans(thisMonth, 0); seedRules() }
      else { groups = [{ id: 'g0', name: 'Income', kind: 'income', sort: 0, archived: false, version: 1 }]; categories = [] }
      months.add(thisMonth)
      bump()
    }
    return { groups: copy(groups), categories: copy(categories) }
  }
  if (what === 'groups') return groupsRoute(method, id, body)
  if (what === 'categories') return categoriesRoute(method, id, body)
  if (what === 'months') {
    const month = id
    if (action === 'start') {
      if (body.copyFrom) for (const c of categories) { const p = plans.get(`${body.copyFrom}|${c.id}`); if (p) plans.set(`${month}|${c.id}`, { plannedCents: p.plannedCents, version: 1 }) }
      months.add(month); bump()
      return monthView(month)
    }
    if (action === 'plans') {
      const key = `${month}|${third}`
      const was = plans.get(key)
      if (month < startMonth) throw fail(400, say('That month is before your budget starts.'))
      if (was && body.version === undefined) throw fail(409, say('{name} changed this since you opened it.', { name: 'Sam' }), { error: 'conflict', current: copy({ month, categoryId: third, ...was }), changedBy: 'Sam' })
      if (!was && body.version !== undefined) throw fail(400, say('That plan changed. Reload the month.'))
      if (was) checkVersion(was, body.version, { month, categoryId: third, ...was })
      plans.set(key, { plannedCents: body.plannedCents, version: (was?.version ?? 0) + 1 })
      months.add(month); bump()
      return monthView(month)
    }
    return monthView(month)
  }
  if (what === 'connections' || what === 'connect' || what === 'accounts') return bankRoute(what, method, id, action, q, body)
  if (what === 'transactions' && action === 'unlink') return unlink(id)
  if (what === 'transactions') return transactionsRoute(method, id, q, body)
  if (what === 'rules') return rulesRoute(method, id, action, body)
  throw fail(404, 'Not found')
}

function groupsRoute(method: string, id: string | undefined, body: any) {
  if (method === 'GET') return { groups: copy(groups), categories: copy(categories) }
  if (method === 'POST') {
    const g: Group = { id: uid(), name: body.name, kind: body.kind, sort: groups.length, archived: false, version: 1 }
    groups.push(g); bump(); return copy(g)
  }
  const g = groups.find(x => x.id === id)
  if (!g) throw fail(404, 'Group not found')
  if (method === 'PATCH') {
    checkVersion(g, body.version, g)
    const { version: _v, ...rest } = body
    Object.assign(g, rest, { version: g.version + 1 }); bump(); return copy(g)
  }
  if (g.kind === 'income' && groups.filter(x => x.kind === 'income' && !x.archived).length === 1) throw fail(400, say('Keep at least one income group.'))
  if (categories.some(c => c.groupId === g.id && !c.archived)) throw fail(400, say('Move or remove its categories first.'))
  if (categories.some(c => c.groupId === g.id)) { g.archived = true; g.version += 1; bump(); return { result: 'archived' as const } }
  groups = groups.filter(x => x.id !== id); bump(); return { result: 'deleted' as const }
}

function categoriesRoute(method: string, id: string | undefined, body: any) {
  if (method === 'POST') {
    if (categories.some(c => c.groupId === body.groupId && !c.archived && c.name.toLowerCase() === body.name.toLowerCase())) throw fail(400, say('This group already has a category with that name.'))
    const c: BudgetCategory = { id: uid(), groupId: body.groupId, name: body.name, emoji: body.emoji ?? null, sort: categories.filter(x => x.groupId === body.groupId).length, archived: false, version: 1 }
    categories.push(c); bump(); return copy(c)
  }
  const c = categories.find(x => x.id === id)
  if (!c) throw fail(404, 'Category not found')
  if (method === 'PATCH') {
    checkVersion(c, body.version, c)
    const { version: _v, ...rest } = body
    Object.assign(c, rest, { version: c.version + 1 })
    if (c.archived) rules.forEach(r => { if (r.categoryId === c.id) { r.enabled = false; r.needsCategory = true } })
    bump(); return copy(c)
  }
  const used = transactions.some(x => x.splits.some(s => s.categoryId === c.id)) || [...plans.keys()].some(k => k.endsWith(`|${c.id}`))
  rules.forEach(r => { if (r.categoryId === c.id) { r.enabled = false; r.needsCategory = true } })
  if (used) { c.archived = true; c.version += 1; bump(); return { result: 'archived' as const } }
  categories = categories.filter(x => x.id !== id); bump(); return { result: 'deleted' as const }
}

// --- Bank connections --------------------------------------------------------------------------------

const slotsLeft = () => Math.max(0, 10 - connectionsUsed)
const candidate = (a: BudgetAccount) => ({ accountId: a.id, name: a.name, mask: a.mask })

// What the server does: both sides leave the match and go back to Uncategorized, except a side someone re-sorted, which keeps its choice.
function unlink(id: string | undefined) {
  const other = id ? pairs.get(id) : undefined
  const rows = transactions.filter(x => x.id === id || x.id === other)
  if (!rows.length) throw fail(404, 'Not found')
  if (!other) throw fail(400, say("This transaction isn't matched with another one."))
  for (const x of rows) {
    if (x.state === 'excluded' && x.sortedBy === 'transfer') { x.state = 'uncategorized'; x.splits = [] }
    x.linkKind = null; x.version += 1; pairs.delete(x.id)
  }
  bump()
  return { transactions: copy(rows) }
}

/** Refresh works once per bank every 15 minutes: `refreshAvailableAt` says when it works again. */
const REFRESH_MS = 15 * 60_000
const refreshedAt = new Map<string, number>()
const availableAt = (id: string) => { const at = (refreshedAt.get(id) ?? 0) + REFRESH_MS; return at > Date.now() ? new Date(at).toISOString() : null }
const withRefresh = (c: BankConnection): BankConnection => ({ ...copy(c), refreshAvailableAt: availableAt(c.id) })

function bankRoute(what: string, method: string, id: string | undefined, action: string | undefined, q: URLSearchParams, body: any) {
  if (what === 'accounts') {
    const a = connections.flatMap(c => c.accounts).find(x => x.id === id)
    if (!a) throw fail(404, 'Not found')
    checkVersion(a, body.version, a)
    if (body.name !== undefined) a.name = String(body.name)
    if (body.inBudget !== undefined) a.inBudget = !!body.inBudget
    a.version += 1; bump()
    return copy(a)
  }
  if (bankMode() === 'off' && what === 'connect') throw fail(503, "Bank connections aren't set up on this server. You can still add transactions by hand.")
  if (what === 'connections' && id) {
    const c = connections.find(x => x.id === id)
    if (!c) throw fail(404, 'Not found')
    if (method === 'POST' && action === 'refresh') {
      if (c.status === 'disconnected') throw fail(400, say('That bank was disconnected.'))
      if (c.status === 'needs_login' || c.status === 'revoked') throw fail(409, say('This bank needs you to sign in again. Use Reconnect.'))
      if (c.matchLinkId) throw fail(409, say('Choose which accounts are which first.'))
      const at = availableAt(c.id)
      if (at) throw fail(429, say('Checked a moment ago. Try again in a few minutes.'), { error: 'Checked a moment ago. Try again in a few minutes.', lastSyncedAt: c.lastSyncedAt, availableAt: at })
      const reachable = bankMode() !== 'plaid-fails'
      const now = new Date().toISOString()
      refreshedAt.set(c.id, Date.now())
      if (reachable) { c.lastSyncedAt = now; c.status = 'ok' } else c.status = 'trouble'
      bump()
      return { status: c.status, lastSyncedAt: c.lastSyncedAt, lastRefreshAt: now, checked: reachable, importing: false }
    }
    if (method === 'DELETE') {
      c.status = 'disconnected'; c.expiresSoon = false
      if (q.get('deleteTransactions') === 'true') { const ids = new Set(c.accounts.map(a => a.id)); transactions = transactions.filter(x => !x.accountId || !ids.has(x.accountId)) }
      bump()
      const removedAtPlaid = bankMode() !== 'plaid-fails'
      return { removedAtPlaid, bankMayStillList: !removedAtPlaid, transactionsDeleted: q.get('deleteTransactions') === 'true', message: removedAtPlaid ? null : say('Disconnected here. {bank} may still list Kinwall as connected.', { bank: c.institutionName }) }
    }
    throw fail(404, 'Not found')
  }
  if (what === 'connections') {
    // Importing finishes a few seconds after a bank is connected.
    if (importingUntil && Date.now() > importingUntil) { importingUntil = 0; for (const c of connections) if (c.status === 'importing') { c.status = 'ok'; c.lastSyncedAt = new Date().toISOString() } }
    return { connections: connections.map(withRefresh), connectionsUsed, connectionLimit: 10 }
  }
  // what === 'connect'
  if (!id) {
    const reconnect: string | null = body.connectionId ?? null
    if (reconnect) {
      const c = connections.find(x => x.id === reconnect)
      if (!c) throw fail(404, 'Not found')
      if (c.status === 'disconnected') throw fail(400, say('That bank was disconnected. Connect it as a new bank connection.'))
    } else if (slotsLeft() === 0) throw fail(409, say('All 10 bank connections are used.'))
    const linkId = uid()
    links.set(linkId, { connectionId: null, polls: 0, reconnect, outcome: null })
    return { linkId, url: 'about:blank#demo-bank-sign-in', slotsLeft: !reconnect && slotsLeft() <= 2 ? slotsLeft() : null }
  }
  const link = links.get(id)
  if (!link) throw fail(404, 'Not found')
  const answer = (status: CheckAnswer['status'], extra: Partial<CheckAnswer> = {}): CheckAnswer => ({ status, message: null, connectionId: link.connectionId, attached: [], asks: [], ...extra })
  if (action === 'match') {
    const conn = connections.find(c => c.id === link.connectionId)
    if (!conn) throw fail(400, 'Nothing to match.')
    const picked: MatchAsk['candidates'] = []
    for (const p of body.pairs as { plaidAccountId: string; accountId: string | null }[]) {
      const old = p.accountId ? connections.flatMap(c => c.accounts).find(a => a.id === p.accountId) : null
      if (!old) continue
      const from = connections.find(c => c.accounts.includes(old))
      if (from) from.accounts = from.accounts.filter(a => a !== old)
      old.connectionId = conn.id
      conn.accounts = conn.accounts.filter(a => a.id !== p.plaidAccountId)
      conn.accounts.push(old)
      picked.push(candidate(old))
    }
    conn.matchLinkId = null; conn.status = 'importing'; importingUntil = Date.now() + 4000; link.outcome = 'finished'; bump()
    return answer('finished', { attached: picked })
  }
  link.polls += 1
  if (link.polls < 3) return answer('waiting')
  if (link.outcome) return answer(link.outcome)
  if (link.reconnect) {
    const c = connections.find(x => x.id === link.reconnect)!
    c.status = 'importing'; c.expiresSoon = false; importingUntil = Date.now() + 4000; link.connectionId = c.id; link.outcome = 'finished'; bump()
    return answer('finished')
  }
  const disconnected = connections.filter(c => c.status === 'disconnected').flatMap(c => c.accounts)
  const turn = newBanks++ % 3 // finish, then the person leaves, then a duplicate
  if (!disconnected.length && turn === 1) { link.outcome = 'exited'; return answer('exited') }
  if (!disconnected.length && turn === 2) { connectionsUsed += 1; link.outcome = 'duplicate'; bump(); return answer('duplicate') }
  connectionsUsed += 1
  const cid = uid()
  const fresh = [
    account({ id: uid(), connectionId: cid, institutionName: 'Maple Credit Union', name: 'Family Checking', mask: '9012' }),
    account({ id: uid(), connectionId: cid, institutionName: 'Maple Credit Union', name: 'Rainy Savings', mask: '3456', subtype: 'savings', inBudget: false }),
  ]
  const conn: BankConnection = { id: cid, institutionName: 'Maple Credit Union', status: 'importing', expiresSoon: false, lastSyncedAt: null, accounts: fresh, createdBy: 'm1', refreshAvailableAt: null, matchLinkId: null, restored: false }
  connections.push(conn); link.connectionId = cid; bump()
  const asks = fresh.map(a => ({ plaidAccountId: a.id, name: a.name, mask: a.mask, type: a.type, candidates: disconnected.filter(d => d.subtype === a.subtype).map(candidate) })).filter(a => a.candidates.length)
  if (asks.length) { conn.matchLinkId = id; link.outcome = 'needs_match'; return answer('needs_match', { asks }) }
  importingUntil = Date.now() + 4000; link.outcome = 'finished'
  return answer('finished')
}

const nameOf = (x: Transaction) => `${x.name} ${x.merchant ?? ''} ${x.note ?? ''}`.toLowerCase()

function transactionsRoute(method: string, id: string | undefined, q: URLSearchParams, body: any) {
  if (method === 'GET') {
    const filter = q.get('filter') ?? 'all', month = q.get('month'), search = (q.get('q') ?? '').toLowerCase(), account = q.get('accountId'), category = q.get('categoryId')
    let rows = transactions.filter(x => (!month || x.budgetMonth === month) && (!account || x.accountId === account) && (!category || x.splits.some(s => s.categoryId === category)) && (!search || nameOf(x).includes(search)))
    if (filter === 'to-sort') rows = rows.filter(x => x.state === 'uncategorized' && !x.pending)
    if (filter === 'needs-review') rows = rows.filter(x => x.needsReview)
    if (filter === 'pending') rows = rows.filter(x => x.pending)
    if (filter === 'not-in-budget') rows = rows.filter(x => x.state === 'excluded')
    rows = [...rows].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    const from = Number(q.get('cursor') ?? 0)
    const page = rows.slice(from, from + 50)
    return { transactions: copy(page), cursor: from + 50 < rows.length ? String(from + 50) : null }
  }
  if (method === 'POST') {
    const x = base({ id: uid(), date: body.date, amountCents: body.amountCents, name: body.name, merchant: body.merchant ?? null, note: body.note ?? null, accountId: body.accountId ?? null, source: 'manual' })
    x.createdBy = 'm1'
    if (body.splits?.length) { validSplits(x, body.splits); x.splits = body.splits.map((s: Split) => ({ ...s, id: uid() })); x.state = 'categorized'; x.sortedBy = 'person' }
    transactions.unshift(x); bump(); return copy(x)
  }
  const x = transactions.find(r => r.id === id)
  if (!x) throw fail(404, 'Transaction not found')
  if (method === 'DELETE') {
    if (x.source !== 'manual') throw fail(403, say("Bank transactions can't be deleted. Mark them Not in budget instead."))
    transactions = transactions.filter(r => r.id !== id); bump(); return undefined
  }
  checkVersion(x, body.version, x)
  if (['date', 'amountCents', 'name', 'merchant'].some(k => body[k] !== undefined)) {
    if (x.source !== 'manual') throw fail(403, say("A transaction from the bank can't be edited. You can sort it, or mark it Not in budget."))
    if (body.amountCents === 0) throw fail(400, say('The amount can’t be 0.'))
    if (body.name !== undefined) x.name = String(body.name).trim()
    if (body.merchant !== undefined) x.merchant = body.merchant ? String(body.merchant).trim() : null
    if (body.date !== undefined) { x.date = body.date; if (body.budgetMonth === undefined) x.budgetMonth = monthOf(body.date) }
    if (body.amountCents !== undefined) {
      x.amountCents = body.amountCents
      if (x.splits.length === 1 && body.splits === undefined) x.splits = [{ ...x.splits[0], amountCents: body.amountCents }]
    }
  }
  if (body.note !== undefined) x.note = body.note
  if (body.budgetMonth !== undefined) {
    const step = (body.budgetMonth > x.budgetMonth ? 1 : -1)
    if (body.budgetMonth !== x.budgetMonth && addMonths(monthOf(x.date), step) !== body.budgetMonth && body.budgetMonth !== monthOf(x.date)) throw fail(400, say('A purchase can move one month either way.'))
    x.budgetMonth = body.budgetMonth
  }
  if (body.splits) {
    validSplits(x, body.splits)
    x.splits = body.splits.map((s: Split) => ({ id: uid(), categoryId: s.categoryId, amountCents: s.amountCents }))
    x.state = 'categorized'; x.sortedBy = 'person'
    x.needsReview = x.splits.reduce((n, s) => n + s.amountCents, 0) !== x.amountCents
    if (body.makeRule && x.splits[0] && (x.merchant || x.name)) {
      const pattern = x.merchant ?? x.name
      if (!rules.some(r => r.pattern.toLowerCase() === pattern.toLowerCase())) rules.push({ id: uid(), field: x.merchant ? 'merchant' : 'description', match: 'is', pattern, outcome: 'category', categoryId: x.splits[0].categoryId, accountId: null, sort: rules.length, enabled: true, hits: 0, lastHitAt: null, version: 1, needsCategory: false, createdBy: 'm1' })
    }
  }
  if (body.state === 'excluded') { x.state = 'excluded'; x.splits = []; x.needsReview = false; x.sortedBy = 'person'; x.hint = null }
  if (body.state === 'uncategorized') { x.state = 'uncategorized'; x.splits = []; x.needsReview = false; x.sortedBy = null }
  x.version += 1; bump()
  return copy(x)
}

const matches = (r: BudgetRule, x: Transaction) => {
  const text = (r.field === 'merchant' ? x.merchant ?? '' : x.name).toLowerCase(), p = r.pattern.toLowerCase()
  return r.enabled && (r.match === 'is' ? text === p : text.includes(p))
}
const rulePreview = (r: BudgetRule) => transactions.filter(x => matches(r, x) && x.state === 'uncategorized' && !x.pending).length

function rulesRoute(method: string, id: string | undefined, action: string | undefined, body: any) {
  if (method === 'GET' && !id) return { rules: copy([...rules].sort((a, b) => a.sort - b.sort)) }
  if (method === 'POST' && !id) {
    const r: BudgetRule = { id: uid(), field: body.field, match: body.match, pattern: body.pattern, outcome: body.outcome, categoryId: body.categoryId ?? null, accountId: body.accountId ?? null, sort: rules.length, enabled: true, hits: 0, lastHitAt: null, version: 1, needsCategory: false, createdBy: 'm1' }
    rules.push(r); bump(); return copy(r)
  }
  if (method === 'PUT' && id === 'order') {
    rules.forEach(r => { r.sort = (body.ids as string[]).indexOf(r.id) }); rules.sort((a, b) => a.sort - b.sort); bump(); return { rules: copy(rules) }
  }
  const r = rules.find(x => x.id === id)
  if (!r) throw fail(404, 'Rule not found')
  if (action === 'preview') return { count: rulePreview(r) }
  if (action === 'apply') {
    if (!r.enabled) throw fail(400, say('This rule is turned off. Turn it on, or pick a category for it, first.'))
    let count = 0
    for (const x of transactions) {
      if (!matches(r, x) || x.state !== 'uncategorized' || x.pending) continue
      if (r.outcome === 'excluded') { x.state = 'excluded'; x.sortedBy = 'rule' }
      else if (r.categoryId) { x.state = 'categorized'; x.sortedBy = 'rule'; x.splits = [{ id: uid(), categoryId: r.categoryId, amountCents: x.amountCents }] }
      else continue
      x.version += 1; count++
    }
    r.hits += count; r.lastHitAt = new Date().toISOString(); bump()
    return { count }
  }
  if (method === 'DELETE') { rules = rules.filter(x => x.id !== id); bump(); return undefined }
  checkVersion(r, body.version, r)
  const { version: _v, ...rest } = body
  Object.assign(r, rest, { version: r.version + 1 })
  if (body.categoryId || body.outcome === 'excluded') { r.needsCategory = false; r.enabled = body.enabled ?? true }
  bump(); return copy(r)
}
