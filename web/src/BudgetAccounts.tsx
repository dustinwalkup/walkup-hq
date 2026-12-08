// Budget's Accounts tab (R3, R4): the connected banks with what state each is in, the accounts under
// them (last 4 digits, and whether they count in the budget), and Connect, Reconnect, Refresh and
// Disconnect. Connecting uses Plaid's Hosted Link in the system browser (a new tab, never this page,
// so banks that sign in through their own app or site, like Chase and Wells Fargo, work); this screen
// shows "Waiting for your bank…" and asks the server every few seconds whether it finished.
// Nothing here ever holds a bank password or token: the server keeps those and never sends them.
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useApp } from './AppContext.tsx'
import { ApiError } from './apiError.ts'
import { LoadError, Switch } from './a11y.tsx'
import { useDialog } from './dialog.tsx'
import Sheet from './Sheet.tsx'
import { Choose } from './PickField.tsx'
import { ExternalIcon, PlusIcon } from './icons.tsx'
import { t } from './i18n.ts'
import {
  budgetApi, BudgetConflictError, type BankConnection, type BudgetAccount, type BudgetSettings, type CheckAnswer, type ConnectionsAnswer, type MatchAsk,
} from './budget-api.ts'
import {
  accountKind, accountLine, attachedText, showsRefresh, refreshedText, refreshTooSoonText, refreshWaitText, connectBlock, connectNotice, disconnectedText, lastUpdatedText, matchChoices, matchComplete, needsReconnect, NEW_ACCOUNT, outcomeText,
  pollGivesUp, POLL_MS, slotsLeftText, slotsText, statusChip, statusHelp,
} from './budget-bank.ts'

const say = (e: unknown) => (e instanceof Error ? e.message : t("Couldn't save. Try again."))

/** What to open straight away: a Reconnect started from the Budget screen's banner. */
export type AccountsIntent = { reconnect: string } | null

type Props = { conf: BudgetSettings; tick: number; reload: () => void; intent: AccountsIntent; onIntentDone: () => void }

export default function BudgetAccounts({ conf, tick, reload, intent, onIntentDone }: Props) {
  const { members } = useApp()
  const [data, setData] = useState<ConnectionsAnswer | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [connecting, setConnecting] = useState<{ reconnect?: BankConnection; resume?: string } | null>(null)
  const [managing, setManaging] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    budgetApi.connections().then(a => { if (live) { setData(a); setError(null) } }, e => { if (live) setError(e) })
    return () => { live = false }
  }, [tick])
  // Reconnect from the Budget screen's banner opens its sheet once the list is here.
  useEffect(() => {
    if (!intent || !data) return
    const c = data.connections.find(x => x.id === intent.reconnect)
    if (c) setConnecting({ reconnect: c })
    onIntentDone()
  }, [intent, data, onIntentDone])

  if (error && !data) return <LoadError what={t('Budget')} error={error} onRetry={reload} />
  if (!data) return <div aria-busy="true" />
  const block = connectBlock({ plaidConfigured: conf.plaidConfigured, connectionsUsed: data.connectionsUsed, connectionLimit: data.connectionLimit })
  const left = Math.max(0, data.connectionLimit - data.connectionsUsed)
  const managed = data.connections.find(c => c.id === managing) ?? null
  const used = Math.min(100, Math.round((data.connectionsUsed / Math.max(1, data.connectionLimit)) * 100))
  const who = (id: string | null) => members.find(m => m.id === id)?.name ?? null

  return (
    <div className="budget-accounts">
      <div className="budget-bank-top board-card">
        <div className="budget-bank-slots">
          <strong>{slotsText(data.connectionsUsed, data.connectionLimit)}</strong>
          <span className="budget-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={used} aria-label={slotsText(data.connectionsUsed, data.connectionLimit)}><i style={{ width: `${used}%` }} /></span>
          <span className="field-hint">{t('A bank connection is used when you connect a bank. Disconnecting one does not give it back.')}</span>
        </div>
        <button type="button" className="btn btn-primary" disabled={!!block} aria-describedby={block ? 'budget-connect-why' : undefined} onClick={() => setConnecting({})}><PlusIcon aria-hidden="true" /> {t('Connect a bank')}</button>
      </div>
      {block && <p id="budget-connect-why" className="budget-notice" role="status">{block}</p>}
      {!block && left <= 2 && <p className="budget-notice" role="status">{slotsLeftText(left)}</p>}

      {data.connections.length === 0
        ? <div className="state-card" role="status">{conf.plaidConfigured ? t('No banks connected yet. Connect one to bring its transactions in, or add them by hand on the Transactions tab.') : t('You can still add transactions by hand on the Transactions tab.')}</div>
        : <ul className="budget-banks">
          {data.connections.map(c => <li key={c.id}><BankCard c={c} addedBy={who(c.createdBy)} reload={reload}
            onReconnect={() => setConnecting({ reconnect: c })} onMatch={() => c.matchLinkId && setConnecting({ resume: c.matchLinkId })} onMore={() => setManaging(c.id)} /></li>)}
        </ul>}

      {connecting && <ConnectSheet conf={conf} data={data} reconnect={connecting.reconnect} resume={connecting.resume} block={block} onClose={() => setConnecting(null)} onChanged={reload} />}
      {managed && <BankSheet c={managed} addedBy={who(managed.createdBy)} onClose={() => setManaging(null)} onChanged={reload} />}
    </div>
  )
}

function BankCard({ c, addedBy, reload, onReconnect, onMatch, onMore }: { c: BankConnection; addedBy: string | null; reload: () => void; onReconnect: () => void; onMatch: () => void; onMore: () => void }) {
  const { toast } = useApp()
  const [busy, setBusy] = useState(false)
  const chip = statusChip(c)
  const help = statusHelp(c)
  const wait = refreshWaitText(c)
  const refresh = async () => {
    setBusy(true)
    try {
      const done = refreshedText(c.institutionName, await budgetApi.refreshConnection(c.id))
      toast(done.text, done.bad); reload()
    } catch (e) {
      toast(refreshTooSoonText(e) ?? say(e), true)
      reload() // the list says when Refresh works again, or what state the bank is in now
    } finally { setBusy(false) }
  }
  return (
    <section className="board-card budget-bank" aria-label={c.institutionName}>
      <header className="budget-bank-head">
        <h2>{c.institutionName}</h2>
        <span className={`chip chip-static budget-status is-${chip.key} ${chip.attention ? 'is-attention' : ''}`}>{chip.text}</span>
      </header>
      {help && <p className="field-hint budget-bank-help">{help}</p>}
      <p className="field-hint budget-bank-meta">{lastUpdatedText(c)}{addedBy && ` · ${t('Added by {name}', { name: addedBy })}`}</p>
      {c.matchLinkId && <div className="budget-notice" role="note">
        <strong>{t('Tell us which account is which')}</strong>
        <p>{t('Some new accounts may be ones you had before. Nothing is imported until you choose.')}</p>
        <button type="button" className="btn btn-primary" onClick={onMatch}>{t('Choose accounts')}</button>
      </div>}
      <ul className="budget-accounts-list">
        {c.accounts.map(a => <li key={a.id}><AccountRow a={a} reload={reload} disabled={c.status === 'disconnected'} /></li>)}
      </ul>
      <div className="budget-bank-actions">
        {needsReconnect(c) && <button type="button" className="btn btn-primary" onClick={onReconnect}>{t('Reconnect')}</button>}
        {showsRefresh(c) && <button type="button" className="btn btn-secondary" disabled={busy || !!wait} onClick={() => void refresh()}>{busy ? t('Checking…') : t('Refresh')}</button>}
        <button type="button" className="btn btn-secondary" onClick={onMore}>{t('More…')}</button>
      </div>
      {wait && <p className="field-hint budget-bank-wait" role="status">{wait}</p>}
    </section>
  )
}

function AccountRow({ a, reload, disabled }: { a: BudgetAccount; reload: () => void; disabled: boolean }) {
  const { toast } = useApp()
  const [busy, setBusy] = useState(false)
  const toggle = async (inBudget: boolean) => {
    setBusy(true)
    try { await budgetApi.patchAccount(a.id, { inBudget, version: a.version }); reload() } catch (e) { toast(say(e), true); if (e instanceof BudgetConflictError) reload() } finally { setBusy(false) }
  }
  return (
    <div className="budget-account" role="group" aria-label={accountLine(a)}>
      <div className="budget-account-name"><strong>{accountLine(a)}</strong><span className="field-hint">{accountKind(a)}</span></div>
      <Switch checked={a.inBudget} disabled={busy || disabled} onChange={v => void toggle(v)} label={t('Counts in the budget')} />
    </div>
  )
}

/** More about one bank connection, and the one rare action: Disconnect, in the sheet's danger zone (R4.5 to R4.7). */
function BankSheet({ c, addedBy, onClose, onChanged }: { c: BankConnection; addedBy: string | null; onClose: () => void; onChanged: () => void }) {
  const { toast } = useApp()
  const dialog = useDialog()
  const id = useId()
  const [busy, setBusy] = useState(false)
  const disconnect = async () => {
    const choice = { deleteTransactions: false }
    const ok = await dialog.confirm({
      title: t('Disconnect “{bank}”?', { bank: c.institutionName }), confirmLabel: t('Disconnect'), danger: true,
      body: <>
        <p>{t("Kinwall stops importing from this bank. The connection isn't given back: it still counts toward your bank connections.")}</p>
        <p>{t('Its transactions stay in your budget unless you also delete them.')}</p>
        <DeleteChoice choice={choice} />
      </>,
    })
    if (!ok) return
    setBusy(true)
    try {
      const answer = await budgetApi.disconnect(c.id, choice.deleteTransactions)
      toast(disconnectedText(c.institutionName, answer), answer.bankMayStillList)
      onChanged(); onClose()
    } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }
  const chip = statusChip(c)
  return (
    <Sheet title={c.institutionName} onClose={() => { if (!busy) onClose() }} dismissable={!busy} actions={<button type="button" className="btn btn-primary" disabled={busy} onClick={onClose}>{t('Done')}</button>}>
      <div className="budget-sheet-head">
        <span className={`chip chip-static budget-status is-${chip.key} ${chip.attention ? 'is-attention' : ''}`}>{chip.text}</span>
        <span className="field-hint">{lastUpdatedText(c)}{addedBy && ` · ${t('Added by {name}', { name: addedBy })}`}</span>
      </div>
      <section className="budget-sort" aria-labelledby={`${id}-kept`}>
        <h3 id={`${id}-kept`}>{t('What Kinwall keeps')}</h3>
        <p className="field-hint">{t("The bank's name, your accounts' names and last 4 digits, and your transactions. It never sees your bank password, and it can only read, never move money.")}</p>
      </section>
      {c.status !== 'disconnected' && <div className="sheet-danger-zone"><button type="button" className="link-btn link-danger" disabled={busy} onClick={() => void disconnect()}>{t('Disconnect this bank')}</button></div>}
    </Sheet>
  )
}

/** The "also delete its transactions" switch inside the Disconnect dialog; it writes its answer to `choice`, which the dialog's caller reads. */
function DeleteChoice({ choice }: { choice: { deleteTransactions: boolean } }) {
  const [on, setOn] = useState(false)
  return <Switch checked={on} onChange={v => { setOn(v); choice.deleteTransactions = v }} label={t('Also delete its transactions')} />
}

type Phase = 'ready' | 'starting' | 'waiting' | 'timeout' | 'match' | 'done'

/** Connect a bank, or reconnect one: the list of banks first, then Plaid in a new tab, then waiting, then the outcome. */
function ConnectSheet({ conf, data, reconnect, resume, block, onClose, onChanged }: {
  conf: BudgetSettings; data: ConnectionsAnswer; reconnect?: BankConnection; resume?: string; block: string | null; onClose: () => void; onChanged: () => void
}) {
  const { toast } = useApp()
  const [phase, setPhase] = useState<Phase>(resume ? 'waiting' : 'ready')
  const [linkId, setLinkId] = useState<string | null>(resume ?? null)
  const [url, setUrl] = useState<string | null>(null)
  const [asks, setAsks] = useState<MatchAsk[]>([])
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [result, setResult] = useState<CheckAnswer | null>(null)
  const [busy, setBusy] = useState(false)
  const startedAt = useRef(0) // when the wait began (set as it starts)
  const notice = connectNotice(data.connections)
  const left = Math.max(0, data.connectionLimit - data.connectionsUsed)
  const leftText = !reconnect ? slotsLeftText(left <= 2 ? left : null) : null
  const bank = reconnect?.institutionName ?? null

  const finish = useCallback((r: CheckAnswer) => {
    if (r.status === 'waiting') return false
    setResult(r)
    if (r.status === 'needs_match') { setAsks(r.asks); setAnswers({}); setPhase('match') } else setPhase('done')
    onChanged()
    return true
  }, [onChanged])

  // While waiting: ask every few seconds, and at once when the person comes back to this tab.
  useEffect(() => {
    if (phase !== 'waiting' || !linkId) return
    let live = true
    let busyNow = false
    if (!startedAt.current) startedAt.current = Date.now()
    const check = async () => {
      if (busyNow || !live) return
      if (pollGivesUp(Date.now() - startedAt.current)) { setPhase('timeout'); return }
      busyNow = true
      try { const r = await budgetApi.checkConnect(linkId); if (live) finish(r) } catch (e) {
        // A refusal (not the same person, Plaid not reachable) stops the wait and says why; a dropped connection just tries again.
        if (live && e instanceof ApiError && e.status >= 400 && e.status !== 429) { toast(e.message, true); setPhase('ready') }
      } finally { busyNow = false }
    }
    void check()
    const timer = setInterval(() => void check(), POLL_MS)
    const visible = () => { if (document.visibilityState === 'visible') void check() }
    document.addEventListener('visibilitychange', visible)
    return () => { live = false; clearInterval(timer); document.removeEventListener('visibilitychange', visible) }
  }, [phase, linkId, finish, toast])

  const start = async () => {
    setPhase('starting')
    // Opened on the tap itself, so a browser doesn't block it; pointed at Plaid once the server answers.
    const tab = window.open('', '_blank')
    if (tab) tab.opener = null
    try {
      const a = await budgetApi.connect(reconnect?.id)
      setLinkId(a.linkId); setUrl(a.url); startedAt.current = Date.now()
      if (tab) tab.location.href = a.url
      setPhase('waiting')
    } catch (e) {
      tab?.close()
      toast(say(e), true)
      setPhase('ready')
    }
  }
  const save = async () => {
    if (!linkId) return
    setBusy(true)
    try {
      const r = await budgetApi.matchConnect(linkId, asks.map(a => ({ plaidAccountId: a.plaidAccountId, accountId: answers[a.plaidAccountId] === NEW_ACCOUNT ? null : answers[a.plaidAccountId] })))
      setResult(r); setPhase('done'); onChanged()
    } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }

  const title = phase === 'match' ? t('Which account is which?') : reconnect ? t('Reconnect “{bank}”', { bank: reconnect.institutionName }) : t('Connect a bank')
  const waiting = phase === 'waiting' || phase === 'starting'
  const message = result ? outcomeText(result) : null
  const kept = result ? attachedText(result.attached) : null
  const failed = result?.status === 'exited' || result?.status === 'duplicate'
  return (
    <Sheet title={title} onClose={() => { if (!busy) onClose() }} dismissable={!busy && phase !== 'match'} actions={<>
      {phase === 'ready' && <>
        <button type="button" className="btn btn-secondary" onClick={onClose}>{t('Cancel')}</button>
        <button type="button" className="btn btn-primary" disabled={!!block && !reconnect} onClick={() => void start()}>{reconnect ? t('Sign in to {bank}', { bank: reconnect.institutionName }) : t('Continue to your bank')}</button>
      </>}
      {waiting && <button type="button" className="btn btn-secondary" onClick={onClose}>{t('Cancel')}</button>}
      {phase === 'timeout' && <>
        <button type="button" className="btn btn-secondary" onClick={onClose}>{t('Close')}</button>
        <button type="button" className="btn btn-primary" onClick={() => { startedAt.current = Date.now(); setPhase('waiting') }}>{t('Check again')}</button>
      </>}
      {phase === 'match' && <button type="button" className="btn btn-primary" disabled={busy || !matchComplete(asks, answers)} onClick={() => void save()}>{busy ? t('Saving…') : t('Save')}</button>}
      {phase === 'done' && <>
        {failed && !reconnect && !block && <button type="button" className="btn btn-secondary" onClick={() => { setResult(null); setPhase('ready') }}>{t('Try again')}</button>}
        <button type="button" className="btn btn-primary" onClick={onClose}>{t('Done')}</button>
      </>}
    </>}>
      {phase === 'ready' && <>
        {reconnect
          ? <p>{t('You will sign in to {bank} again on your bank’s page. This keeps your accounts and transactions, and it does not use another bank connection.', { bank: reconnect.institutionName })}</p>
          : <>
            <p>{t('You will sign in on your bank’s own page, in a new tab. Kinwall never sees your password, and it can only read your transactions.')}</p>
            {notice.banks.length > 0 && <section className="budget-sort" aria-labelledby="budget-connected">
              <h3 id="budget-connected">{t('Already connected')}</h3>
              <ul className="budget-connected-list">
                {notice.banks.map(b => <li key={b.id}><strong>{b.name}</strong><span className="field-hint">{b.accounts.join(', ')}</span></li>)}
              </ul>
              <p className="field-hint">{notice.hint}</p>
            </section>}
            {leftText && <p className="budget-notice" role="status">{leftText}</p>}
          </>}
        {!conf.plaidConfigured && <p className="budget-notice" role="status">{connectBlock({ plaidConfigured: false, connectionsUsed: 0, connectionLimit: 0 })}</p>}
      </>}
      {waiting && <div className="budget-waiting" role="status" aria-live="polite">
        <strong>{t('Waiting for your bank…')}</strong>
        <p className="field-hint">{t('Sign in on your bank’s page. When you are done, come back here: this page notices by itself.')}</p>
        {url && <a className="btn btn-secondary budget-open-bank" href={url} target="_blank" rel="noopener noreferrer"><ExternalIcon aria-hidden="true" width={18} height={18} /> {t('Open your bank’s page again')}</a>}
      </div>}
      {phase === 'timeout' && <p role="status">{t('We stopped waiting. If you finished signing in, choose Check again.')}</p>}
      {phase === 'match' && <MatchForm asks={asks} answers={answers} setAnswers={setAnswers} />}
      {phase === 'done' && <div className="budget-notice" role="status">
        <strong>{failed ? t('Nothing new was saved') : t('All set')}</strong>
        {message && <p>{message}</p>}
        {kept && <p>{kept}</p>}
        {bank && result?.status === 'finished' && <p className="field-hint">{t('{bank} is importing again.', { bank })}</p>}
      </div>}
    </Sheet>
  )
}

/** One question per new account that may be one the family had before (R3.8a). */
function MatchForm({ asks, answers, setAnswers }: { asks: MatchAsk[]; answers: Record<string, string>; setAnswers: (a: Record<string, string>) => void }) {
  const id = useId()
  return (
    <div className="budget-match">
      <p>{t('These new accounts look like ones you disconnected before. Pick the old account each one is, or say it is a new account. Nothing is imported until you choose.')}</p>
      {asks.map((a, i) => (
        <div key={a.plaidAccountId} className="field">
          <label htmlFor={`${id}-${i}`}>{accountLine(a)}</label>
          <Choose hideLabel sheet label={accountLine(a)} id={`${id}-${i}`} none={t('Choose…')} value={answers[a.plaidAccountId] ?? ''} options={matchChoices(a)}
            onChange={v => setAnswers({ ...answers, [a.plaidAccountId]: v })} />
        </div>
      ))}
    </div>
  )
}
