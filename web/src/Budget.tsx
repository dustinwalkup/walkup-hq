// Budget (docs/using/budget.md; server: routes/budget*.ts): a shared, zero-based monthly budget for
// the grown-ups. This screen checks who is asking first (GET /api/budget/access): a grown-up's own
// device opens it, a shared device shows the lock (BudgetLock), and a kid's device never gets here.
// Nothing from the budget is kept offline (budget-api.ts never uses the cached `get`), and a Budget
// session on a shared device lives in memory only (budget-session.ts).
import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { useApp } from './AppContext.tsx'
import { LoadError, Segmented } from './a11y.tsx'
import { LockIcon } from './icons.tsx'
import { todayKeyInTz } from './date.ts'
import { msg, t, tm } from './i18n.ts'
import { budgetApi, type AccessAnswer, type BudgetSettings, type GroupsAnswer, type TransactionFilter } from './budget-api.ts'
import { endSession, onSessionChange, sessionOpen, watchSession } from './budget-session.ts'
import { watchRev } from './budget-live.ts'
import { budgetAccessHint, monthOf } from './budget.ts'
import BudgetLock from './BudgetLock.tsx'
import BudgetPlan from './BudgetPlan.tsx'
import BudgetTransactions from './BudgetTransactions.tsx'
import BudgetRules from './BudgetRules.tsx'
import { BudgetCategories, BudgetSetup } from './BudgetCategories.tsx'
import './meals.css'
import './budget.css'

const TABS = [
  { key: 'plan', label: msg('Plan') },
  { key: 'transactions', label: msg('Transactions') },
  { key: 'rules', label: msg('Rules') },
] as const
type Tab = (typeof TABS)[number]['key']
export type Jump = { filter?: TransactionFilter; categoryId?: string }

export default function Budget() {
  const [access, setAccess] = useState<AccessAnswer | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [retry, setRetry] = useState(0)
  const [session, setSession] = useState(sessionOpen)
  const { members } = useApp()
  const [setOwner, setSetOwner] = useState(false)
  useEffect(() => {
    let live = true
    setError(null)
    budgetApi.access().then(a => { if (live) setAccess(a) }, e => { if (live) setError(e) })
    return () => { live = false }
  }, [retry])
  useEffect(() => onSessionChange(setSession), [])
  // A full-access sign-in that belongs to nobody gets the hint on how to make this a grown-up's own device (R2.2).
  useEffect(() => { api.meStrict().then(me => setSetOwner(budgetAccessHint(me, members).setOwner), () => {}) }, [members])
  const shared = access?.access === 'session-required'
  // On a shared device the session ends when the screen is left, goes idle, hides or the saver starts.
  useEffect(() => {
    if (!shared) return
    const stop = watchSession()
    return () => { void budgetApi.closeSession().catch(() => {}); stop() }
  }, [shared])

  if (error && !access) return <div className="meals-view scroll-y"><LoadError what={t('Budget')} error={error} onRetry={() => setRetry(n => n + 1)} /></div>
  if (!access) return <div className="meals-view scroll-y" aria-busy="true" />
  if (access.access === 'denied') return <div className="meals-view scroll-y"><div className="state-card" role="status">{t("Budget isn't open on this device. Ask a grown-up to open it on their own.")}</div></div>
  if (shared && !session) return <BudgetLock access={access} setOwnerHint={setOwner} />
  return <BudgetShell shared={shared} />
}

/** The signed-in Budget: tabs for the plan, the transactions and the rules. */
function BudgetShell({ shared }: { shared: boolean }) {
  const { settings, toast } = useApp()
  const tz = settings.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone
  const current = monthOf(todayKeyInTz(tz))
  const [tab, setTab] = useState<Tab>('plan')
  const [month, setMonth] = useState(current)
  const [data, setData] = useState<GroupsAnswer | null>(null)
  const [conf, setConf] = useState<BudgetSettings | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [tick, setTick] = useState(0) // goes up when something changed: here, or on the other grown-up's screen
  const [jump, setJump] = useState<Jump>({})
  const [editing, setEditing] = useState(false)
  const reload = useCallback(() => setTick(n => n + 1), [])

  // The other grown-up's changes show up within 20 seconds (R2.8); stops with the screen.
  useEffect(() => watchRev(budgetApi.rev, reload), [reload])
  useEffect(() => {
    let live = true
    Promise.all([budgetApi.groups(), budgetApi.settings()]).then(([g, s]) => { if (live) { setData(g); setConf(s); setError(null) } }, e => { if (live) setError(e) })
    return () => { live = false }
  }, [tick])
  // Back on the first load only: a month before the start month isn't offered.
  const startedAt = useRef(false)
  useEffect(() => {
    if (!conf || startedAt.current) return
    startedAt.current = true
    if (conf.startMonth && month < conf.startMonth) setMonth(conf.startMonth)
  }, [conf, month])

  if (error && !data) return <div className="meals-view scroll-y"><LoadError what={t('Budget')} error={error} onRetry={reload} /></div>
  if (!data || !conf) return <div className="meals-view scroll-y" aria-busy="true" />
  if (!data.groups.length) return <div className="meals-view scroll-y budget-view"><BudgetSetup onDone={reload} toast={toast} /></div>

  const showTransactions = (j: Jump) => { setJump(j); setTab('transactions') }
  return (
    <div className="meals-view scroll-y budget-view">
      <div className="meals-heading">
        <div><h1>{t('Budget')}</h1><p className="field-hint">{t('Plan the month, then sort what you spend.')}</p></div>
        <div className="budget-head-actions">
          {tab === 'plan' && <button type="button" className="btn btn-secondary" onClick={() => setEditing(true)}>{t('Edit categories')}</button>}
          {shared && <button type="button" className="btn btn-secondary" onClick={() => { void budgetApi.closeSession().catch(() => {}); endSession() }}><LockIcon aria-hidden="true" /> {t('Lock now')}</button>}
        </div>
      </div>
      <Segmented label={t('Budget')} tabs value={tab} onChange={k => { if (k !== 'transactions') setJump({}); setTab(k) }} className="budget-tabs"
        options={TABS.map(x => ({ key: x.key, label: tm(x.label) }))} />
      {tab === 'plan' && <BudgetPlan month={month} setMonth={setMonth} current={current} data={data} startMonth={conf.startMonth} tick={tick} reload={reload} onSort={showTransactions} />}
      {tab === 'transactions' && <BudgetTransactions key={`${jump.filter ?? ''}|${jump.categoryId ?? ''}`} month={month} setMonth={setMonth} current={current} data={data} startMonth={conf.startMonth} tick={tick} reload={reload} initial={jump} />}
      {tab === 'rules' && <BudgetRules data={data} tick={tick} reload={reload} />}
      {editing && <BudgetCategories data={data} onClose={() => setEditing(false)} reload={reload} />}
    </div>
  )
}
