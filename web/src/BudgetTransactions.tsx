// Budget's Transactions tab: the month's transactions, newest first, with filters and a search that
// the server runs (R10.1). Tap one to sort it. Pending and "Needs review" are shown in words.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from './AppContext.tsx'
import { LoadError } from './a11y.tsx'
import PickField, { Choose } from './PickField.tsx'
import { PlusIcon } from './icons.tsx'
import { todayKeyInTz } from './date.ts'
import { formatDate, msg, t, tm } from './i18n.ts'
import { budgetApi, type GroupsAnswer, type Transaction, type TransactionFilter } from './budget-api.ts'
import { amountText, categoryLabel, categoryOptions, directionText, recentCategories, transactionBadges } from './budget.ts'
import { BudgetAddSheet, BudgetSortSheet } from './BudgetSortSheet.tsx'
import { MonthSwitcher } from './BudgetPlan.tsx'
import type { Jump } from './Budget.tsx'

const FILTERS: { value: TransactionFilter; label: string }[] = [
  { value: 'all', label: msg('All') }, { value: 'to-sort', label: msg('To sort') }, { value: 'needs-review', label: msg('Needs review') },
  { value: 'pending', label: msg('Pending') }, { value: 'not-in-budget', label: msg('Not in budget') },
]

type Props = { month: string; setMonth: (m: string) => void; current: string; data: GroupsAnswer; startMonth: string | null; tick: number; reload: () => void; initial: Jump }

export default function BudgetTransactions({ month, setMonth, current, data, startMonth, tick, reload, initial }: Props) {
  const { members, settings } = useApp()
  const [filter, setFilter] = useState<TransactionFilter>(initial.filter ?? 'all')
  const [categoryId, setCategoryId] = useState(initial.categoryId ?? '')
  const [search, setSearch] = useState('')
  const [q, setQ] = useState('') // what was typed, once it has rested for a moment
  const [rows, setRows] = useState<Transaction[] | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [more, setMore] = useState(false)
  const [recentRows, setRecentRows] = useState<Transaction[]>([])
  useEffect(() => { const id = setTimeout(() => setQ(search.trim()), 300); return () => clearTimeout(id) }, [search])
  const today = todayKeyInTz(settings.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone)

  const gen = useRef(0)
  useEffect(() => {
    const mine = ++gen.current
    budgetApi.transactions({ month, filter: filter === 'all' ? undefined : filter, categoryId: categoryId || undefined, q: q || undefined })
      .then(p => { if (mine === gen.current) { setRows(p.transactions); setCursor(p.cursor); setError(null) } }, e => { if (mine === gen.current) setError(e) })
  }, [month, filter, categoryId, q, tick])
  // The five categories used most recently, for the sort sheet's chips (any month).
  useEffect(() => { budgetApi.transactions({}).then(p => setRecentRows(p.transactions), () => {}) }, [tick])

  const loadMore = async () => {
    if (!cursor) return
    setMore(true)
    try {
      const p = await budgetApi.transactions({ month, filter: filter === 'all' ? undefined : filter, categoryId: categoryId || undefined, q: q || undefined, cursor })
      setRows(r => [...(r ?? []), ...p.transactions]); setCursor(p.cursor)
    } catch (e) { setError(e) } finally { setMore(false) }
  }

  const recent = useMemo(() => recentCategories(recentRows, data.categories), [recentRows, data.categories])
  const catName = (id: string) => data.categories.find(c => c.id === id)
  const nameOfMember = (id?: string | null) => members.find(m => m.id === id)?.name ?? null
  const sheet = rows?.find(r => r.id === open) ?? null
  const options = [{ value: '', label: t('Any category') }, ...categoryOptions(data, data.categories.filter(c => !c.archived))]

  return (
    <div className="budget-transactions">
      <MonthSwitcher month={month} setMonth={setMonth} current={current} startMonth={startMonth} />
      <div className="budget-tools">
        <input type="search" className="budget-search" aria-label={t('Search transactions')} placeholder={t('Search names and notes')} value={search} onChange={e => setSearch(e.target.value)} />
        <button type="button" className="btn btn-primary" onClick={() => setAdding(true)}><PlusIcon aria-hidden="true" /> {t('Add by hand')}</button>
      </div>
      <div className="budget-filters">
        <div className="field"><label htmlFor="budget-filter">{t('Show')}</label>
          <Choose hideLabel label={t('Show')} id="budget-filter" sheet value={filter} onChange={setFilter} options={FILTERS.map(f => ({ value: f.value, label: tm(f.label) }))} /></div>
        <div className="field"><label htmlFor="budget-cat-filter">{t('Category')}</label>
          <PickField id="budget-cat-filter" label={t('Category')} title={t('Category')} options={options} value={[categoryId]} none={t('Any category')} onChange={v => setCategoryId(v[0] ?? '')} /></div>
      </div>
      {error && !rows ? <LoadError what={t('Budget')} error={error} onRetry={reload} />
        : !rows ? <div aria-busy="true" />
        : rows.length === 0 ? <div className="state-card" role="status">{q || filter !== 'all' || categoryId ? t('Nothing matches. Try a different filter.') : t('No transactions this month yet.')}</div>
        : <ul className="budget-tx-list">
          {rows.map(x => {
            const cats = x.splits.map(s => catName(s.categoryId)).filter(<T,>(c: T | undefined): c is T => !!c)
            const where = x.state === 'excluded' ? t('Not in budget') : cats.length === 0 ? t('To sort') : cats.length === 1 ? categoryLabel(cats[0]) : t('Split: {categories}', { categories: cats.map(c => c.name).join(', ') })
            const badges = transactionBadges(x, nameOfMember((x as Transaction & { createdBy?: string | null }).createdBy))
            return (
              <li key={x.id}>
                <button type="button" className={`budget-tx ${x.pending ? 'is-pending' : ''}`} onClick={() => setOpen(x.id)}>
                  <span className="budget-tx-main">
                    <strong>{x.merchant || x.name}</strong>
                    <span className="budget-tx-sub">{formatDate(new Date(`${x.date}T12:00:00`), { month: 'short', day: 'numeric' })} · {where}</span>
                    {badges.length > 0 && <span className="budget-tx-badges">{badges.map(b => <span key={b.key} className="chip chip-static">{b.text}</span>)}</span>}
                  </span>
                  <span className={`budget-tx-amount ${x.amountCents < 0 ? 'is-in' : ''}`}>{amountText(x.amountCents)}<span className="sr-only"> {directionText(x.amountCents)}</span></span>
                </button>
              </li>
            )
          })}
        </ul>}
      {cursor && <button type="button" className="btn btn-secondary budget-more" disabled={more} onClick={() => void loadMore()}>{t('Show more')}</button>}
      {sheet && <BudgetSortSheet key={sheet.id} tx={sheet} data={data} recent={recent} addedBy={nameOfMember((sheet as Transaction & { createdBy?: string | null }).createdBy)} onClose={() => setOpen(null)} onChanged={reload} />}
      {adding && <BudgetAddSheet data={data} today={today} onClose={() => setAdding(false)} onChanged={reload} />}
    </div>
  )
}
