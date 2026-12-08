// Every Budget call (server: routes/budget*.ts). They go through `request` from api.ts and never
// through `get`, so no Budget answer is kept in the offline cache (R17.4). A Budget session token,
// when there is one, goes along in X-Budget-Session. 409 and 401 "locked" answers become typed
// errors so a screen can reload a sheet or clear itself.
import { endSession, sessionToken } from './budget-session.ts'
import { ApiError } from './apiError.ts'

// --- Shapes (the server's budget/types.ts, as JSON) ------------------------------------------------

export type BudgetAccess = 'direct' | 'session-required' | 'denied'
export type AccessAnswer = { access: BudgetAccess; pinSet: boolean; passkeys: boolean; enabled: boolean }
export type SessionAnswer = { token: string; idleSeconds: number; maxSeconds: number }
export type BudgetSettings = { startMonth: string | null; connectionsUsed: number; connectionLimit: number; plaidConfigured: boolean }
export type GroupKind = 'income' | 'spending'
export type BudgetGroup = { id: string; name: string; kind: GroupKind; sort: number; archived: boolean; version: number }
export type BudgetCategory = { id: string; groupId: string; name: string; emoji: string | null; sort: number; archived: boolean; version: number }
export type GroupsAnswer = { groups: BudgetGroup[]; categories: BudgetCategory[] }
export type MonthCategory = { id: string; plannedCents: number; spentCents: number; remainingCents: number; pendingCents: number; planVersion: number | null }
export type MonthGroup = { id: string; plannedCents: number; spentCents: number; remainingCents: number; pendingCents: number; categories: MonthCategory[] }
export type CountAmount = { count: number; cents: number }
export type MonthView = {
  month: string; hasPlan: boolean; groups: MonthGroup[]
  incomePlannedCents: number; incomeReceivedCents: number; leftToBudgetCents: number; pendingCents: number
  toSort: CountAmount; needsReview: CountAmount
}
export type TransactionState = 'uncategorized' | 'categorized' | 'excluded'
export type Split = { id?: string; categoryId: string; amountCents: number }
/** How two matched rows are labeled: `linkKind` is set on both sides of a matched pair, null or missing otherwise. */
export type LinkKind = 'transfer' | 'card_payment'
export type Transaction = {
  id: string; accountId: string | null; source: 'plaid' | 'manual'; pending: boolean; amountCents: number; date: string; budgetMonth: string
  name: string; merchant: string | null; note: string | null; state: TransactionState; sortedBy: 'person' | 'rule' | 'transfer' | 'carried' | null
  splits: Split[]; needsReview: boolean; hint: string | null; version: number
  /** Member id of the grown-up who added it by hand; null for bank rows and for a device with no grown-up behind it. */
  createdBy: string | null
  /** Set on both sides of an automatic match, "Transfer" or "Card payment". Missing or null when not matched. */
  linkKind?: LinkKind | null
}
export type TransactionPage = { transactions: Transaction[]; cursor: string | null }
export type TransactionFilter = 'all' | 'to-sort' | 'needs-review' | 'pending' | 'not-in-budget'
export type TransactionQuery = { month?: string; filter?: TransactionFilter; accountId?: string; categoryId?: string; q?: string; cursor?: string }
export type TransactionInput = { accountId?: string | null; date: string; amountCents: number; name: string; merchant?: string | null; note?: string | null; splits?: Split[] }
export type TransactionPatch = {
  version: number; splits?: Split[]; state?: TransactionState; note?: string | null; budgetMonth?: string; makeRule?: boolean
  /** Only for a row added by hand: a bank row answers 403. */
  date?: string; amountCents?: number; name?: string; merchant?: string | null
}
export type RuleField = 'merchant' | 'description'
export type RuleMatch = 'is' | 'contains'
export type RuleOutcome = 'category' | 'excluded'
export type BudgetRule = {
  id: string; field: RuleField; match: RuleMatch; pattern: string; outcome: RuleOutcome; categoryId: string | null; accountId: string | null
  sort: number; enabled: boolean; hits: number; lastHitAt: string | null; version: number
  /** Turned off because its category was removed: it asks for a new one. */
  needsCategory: boolean
  /** Member id of who made it; null when no grown-up was behind the device. */
  createdBy: string | null
}
export type DeleteResult = { result: 'deleted' | 'archived' }
export type RuleInput = { field: RuleField; match: RuleMatch; pattern: string; outcome: RuleOutcome; categoryId?: string | null; accountId?: string | null }
export type RulePatch = Partial<RuleInput> & { enabled?: boolean; version: number }

// --- Bank connections (server: budget/types.ts, routes/budget-plaid.ts) -----------------------------

export type ConnectionStatus = 'importing' | 'ok' | 'needs_login' | 'revoked' | 'trouble' | 'disconnected'
export type BudgetAccount = {
  id: string; connectionId: string | null; institutionName: string | null; name: string; mask: string | null; type: string | null; subtype: string | null
  inBudget: boolean; balanceCents: number | null; availableCents: number | null; balanceAt: string | null; version: number
}
export type BankConnection = {
  id: string; institutionName: string; status: ConnectionStatus; expiresSoon: boolean; lastSyncedAt: string | null; accounts: BudgetAccount[]
  createdBy: string | null
  /** When Refresh works again (once per 15 minutes per bank); null when it works now. */
  refreshAvailableAt: string | null
  matchLinkId: string | null
  /** The placeholder a restored backup made: accounts are here, no bank is connected yet (R15.5). */
  restored: boolean
}
export type ConnectionsAnswer = { connections: BankConnection[]; connectionsUsed: number; connectionLimit: number }
export type ConnectAnswer = { linkId: string; url: string; slotsLeft: number | null }
export type MatchCandidate = { accountId: string; name: string; mask: string | null }
export type MatchAsk = { plaidAccountId: string; name: string; mask: string | null; type: string | null; candidates: MatchCandidate[] }
export type ConnectOutcome = 'waiting' | 'exited' | 'finished' | 'needs_match' | 'duplicate'
export type CheckAnswer = { status: ConnectOutcome; message: string | null; connectionId: string | null; attached: MatchCandidate[]; asks: MatchAsk[] }
export type MatchPair = { plaidAccountId: string; accountId: string | null }
/** What Refresh answers. `checked` is false when the bank couldn't be reached just now; `importing` is true while more is still to come. */
export type RefreshAnswer = { status: ConnectionStatus; lastSyncedAt: string | null; lastRefreshAt: string; checked: boolean; importing: boolean }
/** What Disconnect answers. `removedAtPlaid: false` / `bankMayStillList` means Plaid's removal failed (the token is wiped anyway). `message` is the server's English; the screen words it itself. */
export type DisconnectAnswer = { removedAtPlaid: boolean; bankMayStillList: boolean; transactionsDeleted: boolean; message: string | null }
/** What Undo match answers: both sides of the pair, as they are now (a side someone re-sorted keeps its category). */
export type UnlinkAnswer = { transactions: Transaction[] }

// --- Errors ----------------------------------------------------------------------------------------

/** 401 `locked`: the Budget session is missing or over. The screen clears itself and shows the sign-in. */
export class BudgetLockedError extends Error {
  readonly locked = true
  constructor(message: string) { super(message) }
}
/** 409: someone saved first. `current` is the row as it is now; the message already names who changed it. */
export class BudgetConflictError extends Error {
  readonly current: Record<string, unknown> | null
  readonly changedBy: string | null
  constructor(message: string, current: Record<string, unknown> | null, changedBy: string | null) {
    super(message)
    this.current = current
    this.changedBy = changedBy
  }
}

/** Turns an ApiError into BudgetLockedError (401 with `locked`, which also ends the local session) or
 * BudgetConflictError (409). Anything else comes back unchanged. */
export function mapBudgetError(e: unknown): unknown {
  if (!(e instanceof ApiError)) return e
  const body = (e.body && typeof e.body === 'object' ? e.body : {}) as { locked?: boolean; current?: Record<string, unknown> | null; changedBy?: string | null }
  if (e.status === 401 && body.locked === true) { endSession(); return new BudgetLockedError(e.message) }
  if (e.status === 409) return new BudgetConflictError(e.message, body.current ?? null, body.changedBy ?? null)
  return e
}

// --- Transport -------------------------------------------------------------------------------------

type Init = RequestInit & { quiet?: boolean }
export type Transport = (path: string, init: Init) => Promise<unknown>
const real: Transport = async (path, init) => (await import('./api.ts')).request(path, init)
let transport: Transport = real
/** For tests: replace what the calls go through. Call with no argument to restore it. */
export function setBudgetTransport(t?: Transport): void { transport = t ?? real }

/** One Budget call. Adds X-Budget-Session when a session is open; maps 409 and 401 `locked`. */
export async function budgetRequest<T>(path: string, init: Init = {}): Promise<T> {
  const token = sessionToken()
  const headers = { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { 'X-Budget-Session': token } : {}) }
  try {
    return (await transport(['api/budget', path].join(''), { ...init, headers })) as T
  } catch (e) {
    throw mapBudgetError(e)
  }
}

const json = (method: string, body?: unknown): Init => ({ method, body: body === undefined ? undefined : JSON.stringify(body) })
/** A path from segments, each encoded: seg('groups', id) -> /groups/the%20id. */
const seg = (...parts: string[]) => '/' + parts.map(encodeURIComponent).join('/')
export const queryString = (q: Record<string, string | undefined>): string => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(q)) if (v) p.set(k, v)
  const s = p.toString()
  return s ? `?${s}` : ''
}

export const budgetApi = {
  access: () => budgetRequest<AccessAnswer>('/access'),
  rev: () => budgetRequest<{ rev: number }>('/rev', { quiet: true }),
  settings: () => budgetRequest<BudgetSettings>('/settings'),
  setStartMonth: (startMonth: string) => budgetRequest<BudgetSettings>('/settings', json('PATCH', { startMonth })),

  // Signing in on a shared device (R2A). Quiet: unlocking isn't a "Saved" moment.
  openWithPin: (pin: string) => budgetRequest<SessionAnswer>('/session/pin', { ...json('POST', { pin }), quiet: true }),
  passkeyOptions: () => budgetRequest<Record<string, unknown>>('/session/passkey/options', { method: 'POST', quiet: true }),
  passkeyVerify: (response: unknown) => budgetRequest<SessionAnswer>('/session/passkey/verify', { ...json('POST', { response }), quiet: true }),
  closeSession: () => budgetRequest<void>('/session', { method: 'DELETE', quiet: true }),
  setPin: (pin: string) => budgetRequest<void>('/pin', json('PUT', { pin })),
  removePin: () => budgetRequest<void>('/pin', { method: 'DELETE' }),

  setup: (starter: boolean) => budgetRequest<GroupsAnswer>('/setup', json('POST', { starter })),
  groups: () => budgetRequest<GroupsAnswer>('/groups'),
  createGroup: (body: { name: string; kind: GroupKind }) => budgetRequest<BudgetGroup>('/groups', json('POST', body)),
  patchGroup: (id: string, body: { name?: string; sort?: number; archived?: boolean; version: number }) => budgetRequest<BudgetGroup>(seg('groups', id), json('PATCH', body)),
  deleteGroup: (id: string) => budgetRequest<DeleteResult>(seg('groups', id), { method: 'DELETE' }),
  createCategory: (body: { groupId: string; name: string; emoji?: string | null }) => budgetRequest<BudgetCategory>('/categories', json('POST', body)),
  patchCategory: (id: string, body: { name?: string; emoji?: string | null; groupId?: string; sort?: number; archived?: boolean; version: number }) => budgetRequest<BudgetCategory>(seg('categories', id), json('PATCH', body)),
  deleteCategory: (id: string) => budgetRequest<DeleteResult>(seg('categories', id), { method: 'DELETE' }),

  month: (month: string) => budgetRequest<MonthView>(seg('months', month)),
  startMonth: (month: string, copyFrom?: string) => budgetRequest<MonthView>(seg('months', month, 'start'), json('POST', copyFrom ? { copyFrom } : {})),
  /** `version` is the plan's `planVersion` from the month view; leave it out for a category with no plan yet (null). Answers the month. */
  setPlan: (month: string, categoryId: string, plannedCents: number, version: number | null) => budgetRequest<MonthView>(seg('months', month, 'plans', categoryId), json('PUT', { plannedCents, ...(version === null ? {} : { version }) })),

  transactions: (q: TransactionQuery = {}) => budgetRequest<TransactionPage>(seg('transactions') + queryString(q)),
  createTransaction: (body: TransactionInput) => budgetRequest<Transaction>('/transactions', json('POST', body)),
  patchTransaction: (id: string, body: TransactionPatch) => budgetRequest<Transaction>(seg('transactions', id), json('PATCH', body)),
  deleteTransaction: (id: string) => budgetRequest<void>(seg('transactions', id), { method: 'DELETE' }),

  rules: async () => (await budgetRequest<{ rules: BudgetRule[] }>('/rules')).rules,
  createRule: (body: RuleInput) => budgetRequest<BudgetRule>('/rules', json('POST', body)),
  patchRule: (id: string, body: RulePatch) => budgetRequest<BudgetRule>(seg('rules', id), json('PATCH', body)),
  deleteRule: (id: string) => budgetRequest<void>(seg('rules', id), { method: 'DELETE' }),
  reorderRules: async (ids: string[]) => (await budgetRequest<{ rules: BudgetRule[] }>('/rules/order', json('PUT', { ids }))).rules,
  previewRule: (id: string) => budgetRequest<{ count: number }>(seg('rules', id, 'preview')),
  applyRule: (id: string) => budgetRequest<{ count: number }>(seg('rules', id, 'apply'), { method: 'POST' }),

  // Bank connections (Task 8; the server's routes/budget-plaid.ts). Quiet where the screen says its own words.
  connections: () => budgetRequest<ConnectionsAnswer>('/connections'),
  /** Starts Hosted Link; with `connectionId` it reconnects that bank and uses no slot. */
  connect: (connectionId?: string) => budgetRequest<ConnectAnswer>('/connect', { ...json('POST', connectionId ? { connectionId } : {}), quiet: true }),
  checkConnect: (linkId: string) => budgetRequest<CheckAnswer>(seg('connect', linkId, 'check'), { method: 'POST', quiet: true }),
  matchConnect: (linkId: string, pairs: MatchPair[]) => budgetRequest<CheckAnswer>(seg('connect', linkId, 'match'), json('POST', { pairs })),
  patchAccount: (id: string, body: { inBudget?: boolean; name?: string; version: number }) => budgetRequest<BudgetAccount>(seg('accounts', id), json('PATCH', body)),

  /** POST /connections/{id}/refresh: "Check now", once per 15 minutes per bank. A retry too soon is a 429 whose body has `availableAt`; 409 while the bank needs signing in or matching; 400 once disconnected. */
  refreshConnection: (id: string) => budgetRequest<RefreshAnswer>(seg('connections', id, 'refresh'), { method: 'POST', quiet: true }),
  /** DELETE /connections/{id}?deleteTransactions=: removes the bank and wipes its token. */
  disconnect: (id: string, deleteTransactions: boolean) => budgetRequest<DisconnectAnswer>(seg('connections', id) + (deleteTransactions ? '?deleteTransactions=true' : ''), { method: 'DELETE' }),
  /** POST /transactions/{id}/unlink: undo a transfer or card-payment match. Answers both sides; 400 when the row isn't matched. */
  unlinkTransaction: (id: string) => budgetRequest<UnlinkAnswer>(seg('transactions', id, 'unlink'), { method: 'POST' }),
}
