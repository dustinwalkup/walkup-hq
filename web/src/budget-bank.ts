// Budget's bank connections, as words and rules (BudgetAccounts.tsx draws them). No React, so node tests
// load it. Every word here is what a family reads: "bank connection", never "Item"; a status is always
// words, never only a color. The server's own messages (budget/connect.ts) are English; the screen shows
// these translated words for each outcome instead.
import { intlLocale, t, tn } from './i18n.ts'
import { ApiError } from './apiError.ts'
import type { BankConnection, BudgetAccount, CheckAnswer, DisconnectAnswer, LinkKind, MatchAsk, MatchCandidate, RefreshAnswer, Transaction } from './budget-api.ts'

/** How often the screen asks whether the bank sign-in finished, and when it stops asking. */
export const POLL_MS = 3000
export const POLL_GIVE_UP_MS = 30 * 60 * 1000
export const pollGivesUp = (elapsedMs: number): boolean => elapsedMs >= POLL_GIVE_UP_MS

/** The answer value in the matching sheet for "A new account" (a real account id is never this). */
export const NEW_ACCOUNT = 'new'

// --- Time -------------------------------------------------------------------------------------------

/** "5 minutes ago", in the family's language. */
export function timeAgo(iso: string, now = Date.now()): string {
  const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto' })
  const s = (new Date(iso).getTime() - now) / 1000
  for (const [unit, secs] of [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]] as const) {
    if (Math.abs(s) >= secs) return rtf.format(Math.round(s / secs), unit)
  }
  return rtf.format(0, 'minute')
}

/** "Last updated 5 minutes ago", or that nothing has come in yet. */
export const lastUpdatedText = (c: Pick<BankConnection, 'lastSyncedAt'>, now = Date.now()): string =>
  c.lastSyncedAt ? t('Last updated {time}', { time: timeAgo(c.lastSyncedAt, now) }) : t('Not updated yet')

// --- Status -----------------------------------------------------------------------------------------

export type StatusKey = 'importing' | 'ok' | 'needs_login' | 'revoked' | 'trouble' | 'disconnected' | 'expires'
export type StatusChip = { key: StatusKey; text: string; attention: boolean }

/** Whether Reconnect is offered: the bank needs a new sign-in, or says access ends soon (R4.2). Never for a disconnected one. */
export const needsReconnect = (c: Pick<BankConnection, 'status' | 'expiresSoon'>): boolean =>
  c.status === 'needs_login' || (c.expiresSoon && c.status !== 'disconnected' && c.status !== 'revoked')
export const connectionsNeedingReconnect = (list: BankConnection[]): BankConnection[] => list.filter(needsReconnect)

/** Refresh ("check now") is for a bank that is connected, not importing, not waiting for its accounts to be matched, and not checked in the last 15 minutes. */
export const canRefresh = (c: Pick<BankConnection, 'status' | 'matchLinkId' | 'refreshAvailableAt'>, now = Date.now()): boolean =>
  showsRefresh(c) && !(c.refreshAvailableAt && new Date(c.refreshAvailableAt).getTime() > now)
/** The Refresh button is there for a connected bank, but turned off (with the wait said) while it was just checked. */
export const showsRefresh = (c: Pick<BankConnection, 'status' | 'matchLinkId'>): boolean => (c.status === 'ok' || c.status === 'trouble') && !c.matchLinkId

/** Under a Refresh that is off because the bank was just checked: when it works again. Null when it works now or isn't the reason. */
export function refreshWaitText(c: Pick<BankConnection, 'status' | 'matchLinkId' | 'refreshAvailableAt'>, now = Date.now()): string | null {
  if ((c.status !== 'ok' && c.status !== 'trouble') || c.matchLinkId || !c.refreshAvailableAt || new Date(c.refreshAvailableAt).getTime() <= now) return null
  return t('You can check again {time}', { time: timeAgo(c.refreshAvailableAt, now) })
}

/** A 429 from Refresh that says when it works again; null for any other error (the screen shows the server's own message then). */
export function refreshTooSoonText(e: unknown, now = Date.now()): string | null {
  if (!(e instanceof ApiError) || e.status !== 429) return null
  const at = (e.body as { availableAt?: unknown } | undefined)?.availableAt
  return typeof at === 'string' ? t('Checked just now. You can check again {time}.', { time: timeAgo(at, now) }) : null
}

/** What to tell the grown-up after Refresh worked: how it went. `bad`: the bank couldn't be reached. */
export function refreshedText(bank: string, a: Pick<RefreshAnswer, 'checked' | 'importing'>): { text: string; bad: boolean } {
  if (!a.checked) return { text: t("Couldn't reach {bank} just now. We'll keep trying.", { bank }), bad: true }
  return { text: a.importing ? t('Checked {bank}. More is still coming in.', { bank }) : t('Checked {bank}', { bank }), bad: false }
}

/** What to tell the grown-up after Undo match, from both rows the server answers with. A side someone sorted since keeps its category. */
export const unlinkedText = (rows: Pick<Transaction, 'state'>[]): string =>
  rows.every(r => r.state === 'uncategorized') ? t('Match undone: both sides are back in To sort') : t('Match undone. A side you sorted keeps its category.')

/** The words for a connection's state (R4.1). `attention`: it needs a grown-up, so the chip gets a warning shape too. */
export function statusChip(c: BankConnection, now = Date.now()): StatusChip {
  if (c.status === 'importing') return { key: 'importing', text: t('Importing…'), attention: false }
  if (c.status === 'needs_login') return { key: 'needs_login', text: t('Needs you to sign in again'), attention: true }
  if (c.status === 'revoked') return { key: 'revoked', text: t('Bank access removed'), attention: true }
  if (c.status === 'trouble') return { key: 'trouble', text: t('Having trouble'), attention: true }
  if (c.status === 'disconnected') return { key: 'disconnected', text: c.restored ? t('Disconnected: reconnect to resume importing') : t('Disconnected'), attention: false }
  if (c.expiresSoon) return { key: 'expires', text: t('Access ends soon'), attention: true }
  return { key: 'ok', text: c.lastSyncedAt ? t('Up to date (checked {time})', { time: timeAgo(c.lastSyncedAt, now) }) : t('Up to date'), attention: false }
}

/** A line under a connection that needs help, saying what happens next. Null when there's nothing to add. */
export function statusHelp(c: BankConnection, bank = c.institutionName): string | null {
  if (c.status === 'trouble') return t("Having trouble: {bank} isn't responding. We'll keep trying.", { bank })
  if (c.status === 'needs_login') return t('Sign in to {bank} again to keep importing. Nothing you have here is lost.', { bank })
  if (c.status === 'revoked') return t('{bank} no longer lets Kinwall in. Disconnect it and connect it again to keep importing. Its transactions stay in the budget.', { bank })
  if (c.status === 'disconnected' && c.restored) return t('Connect {bank} again to resume importing. Its transactions stay in the budget.', { bank })
  if (c.status === 'disconnected') return t('Importing has stopped. Its transactions stay in the budget.')
  if (c.expiresSoon) return t("{bank} says Kinwall's access will end soon. Reconnect to keep importing.", { bank })
  return null
}

// --- Accounts and the connection count ------------------------------------------------------------------

/** "Everyday Checking ••1234". */
export const accountLine = (a: Pick<BudgetAccount, 'name' | 'mask'> | MatchCandidate): string => (a.mask ? `${a.name} ••${a.mask}` : a.name)

/** What kind of account, in words. */
export function accountKind(a: Pick<BudgetAccount, 'type' | 'subtype'>): string {
  if (a.subtype === 'savings') return t('Savings')
  if (a.subtype === 'checking') return t('Checking')
  if (a.type === 'credit') return t('Credit card')
  return t('Account')
}

export const slotsText = (used: number, limit: number): string => t('{used} of {limit} bank connections used', { used, limit })
/** How many are left, only when 2 or fewer are (R3.11); the server says null otherwise. */
export const slotsLeftText = (left: number | null): string | null =>
  left === null ? null : tn(left, '{n} bank connection left. A bank you disconnect or a duplicate still uses one.', '{n} bank connections left. A bank you disconnect or a duplicate still uses one.')

/** Why Connect is off, or null when it's on (R3.10, R3.12). */
export function connectBlock(s: { plaidConfigured: boolean; connectionsUsed: number; connectionLimit: number }): string | null {
  if (!s.plaidConfigured) return t("Bank connections aren't set up on this server. You can still add transactions by hand.")
  if (s.connectionsUsed >= s.connectionLimit) return t('All {limit} bank connections are used. A bank you disconnect still counts, so you can add transactions by hand instead.', { limit: s.connectionLimit })
  return null
}

/** What the grown-up sees before Plaid opens: the banks already connected (so a repeat is easy to spot) and where to fix one (R3.8). */
export function connectNotice(list: BankConnection[]): { banks: { id: string; name: string; accounts: string[] }[]; hint: string } {
  return {
    banks: list.filter(c => c.status !== 'disconnected').map(c => ({ id: c.id, name: c.institutionName, accounts: c.accounts.map(accountLine) })),
    hint: t('Already connected? Use Reconnect on that bank instead of connecting it again.'),
  }
}

// --- The sign-in's outcome --------------------------------------------------------------------------

/** The words for how a sign-in ended. Null while waiting. */
export function outcomeText(r: Pick<CheckAnswer, 'status'>): string | null {
  switch (r.status) {
    case 'exited': return t("Your bank wasn't connected.")
    case 'finished': return t('Your bank is connected. Importing its transactions now.')
    case 'duplicate': return t("That bank and those accounts were already connected, so the new connection was removed. It still used one of your bank connections, and that isn't given back.")
    case 'needs_match': return t('Tell us which account is which before importing.')
    default: return null
  }
}

/** "Kept its history: Everyday Checking ••1234 is the same account as before." (R3.8a). Null when none were attached. */
export function attachedText(attached: MatchCandidate[]): string | null {
  if (!attached.length) return null
  const names = attached.map(accountLine).join(', ')
  return tn(attached.length, 'Kept its history: {names} is the same account as before.', 'Kept their history: {names} are the same accounts as before.', { names })
}

/** The choices for one account that may be an old one: each candidate, then "A new account" (R3.8a). */
export const matchChoices = (ask: Pick<MatchAsk, 'candidates'>): { value: string; label: string }[] => [
  ...ask.candidates.map(c => ({ value: c.accountId, label: t('Same account as {account}', { account: accountLine(c) }) })),
  { value: NEW_ACCOUNT, label: t('A new account') },
]
export const matchComplete = (asks: Pick<MatchAsk, 'plaidAccountId'>[], answers: Record<string, string>): boolean => asks.every(a => answers[a.plaidAccountId] !== undefined)

// --- Disconnect ---------------------------------------------------------------------------------------

/** After Disconnect: when the bank couldn't be told, the token is wiped anyway and we say so (R4.7). */
export const disconnectedText = (bank: string, a: DisconnectAnswer): string =>
  a.bankMayStillList ? t('Disconnected here. {bank} may still list Kinwall as connected.', { bank })
    : a.transactionsDeleted ? t('Disconnected: {bank}. Its transactions were deleted.', { bank }) : t('Disconnected: {bank}', { bank })

// --- On the Budget screen and the transaction list -------------------------------------------------------

export type BankBanner = { kind: 'reconnect' | 'importing'; connectionId: string; text: string }
/** One line above the Budget tabs: which bank needs a new sign-in (R4.2, with Reconnect), else which one is importing (R5.10). Null when nothing needs saying. */
export function bankBanner(list: BankConnection[]): BankBanner | null {
  const need = connectionsNeedingReconnect(list)
  if (need.length) {
    const first = need[0]
    const base = first.status === 'needs_login' ? t('{bank} needs you to sign in again.', { bank: first.institutionName }) : t("{bank} says Kinwall's access will end soon.", { bank: first.institutionName })
    const more = need.length - 1
    const text = more > 0 ? `${base} ${tn(more, '{n} more bank needs it too.', '{n} more banks need it too.')}` : base
    return { kind: 'reconnect', connectionId: first.id, text }
  }
  const importing = list.find(c => c.status === 'importing')
  return importing ? { kind: 'importing', connectionId: importing.id, text: t('Importing from {bank}…', { bank: importing.institutionName }) } : null
}

/** What a matched transfer or card payment says in its sheet (R12.8). */
export const matchedNotice = (kind: LinkKind): string =>
  t("{kind}: left out of the budget so it isn't counted twice. To count it anyway, undo the match and pick a category.", { kind: kind === 'card_payment' ? t('Card payment') : t('Transfer') })
