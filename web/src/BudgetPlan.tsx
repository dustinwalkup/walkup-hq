// Budget's Plan tab: one month at a time. "Left to budget" says how many planned dollars still need a
// job; each group lists its categories with planned, spent and what's left; the sort buttons start
// sorting. Pending charges are information only: they count zero here (R6.2).
import { useEffect, useId, useMemo, useState } from 'react'
import { useApp } from './AppContext.tsx'
import { LoadError } from './a11y.tsx'
import Sheet from './Sheet.tsx'
import { ChevronLeft, ChevronRight } from './icons.tsx'
import { money, t } from './i18n.ts'
import { budgetApi, BudgetConflictError, type BudgetCategory, type GroupsAnswer, type MonthCategory, type MonthGroup, type MonthView } from './budget-api.ts'
import { addMonths, amountField, canGoBack, categoryLabel, groupKinds, leftToBudget, monthLabel, needsReviewText, parseAmount, pendingText, remainingStatus, spentPercent, toSortText } from './budget.ts'
import { applyPlan } from './budget-math.ts'
import type { Jump } from './Budget.tsx'

type Props = { month: string; setMonth: (m: string) => void; current: string; data: GroupsAnswer; startMonth: string | null; tick: number; reload: () => void; onSort: (j: Jump) => void }

/** The month switcher: back never goes before the start month, forward goes one month past this one (to plan ahead). */
export function MonthSwitcher({ month, setMonth, current, startMonth }: { month: string; setMonth: (m: string) => void; current: string; startMonth: string | null }) {
  const last = addMonths(current, 1)
  return (
    <div className="budget-month" role="group" aria-label={t('Month')}>
      <button type="button" className="icon-btn" aria-label={t('Previous month')} disabled={!canGoBack(month, startMonth)} onClick={() => setMonth(addMonths(month, -1))}><ChevronLeft /></button>
      <strong aria-live="polite">{monthLabel(month)}</strong>
      <button type="button" className="icon-btn" aria-label={t('Next month')} disabled={month >= last} onClick={() => setMonth(addMonths(month, 1))}><ChevronRight /></button>
      {month !== current && <button type="button" className="btn btn-secondary" onClick={() => setMonth(current)}>{t('This month')}</button>}
    </div>
  )
}

export default function BudgetPlan({ month, setMonth, current, data, startMonth, tick, reload, onSort }: Props) {
  const { toast } = useApp()
  const [view, setView] = useState<MonthView | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [typed, setTyped] = useState<Record<string, number>>({}) // plan amounts saved but not yet read back
  const [planning, setPlanning] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    budgetApi.month(month).then(v => { if (live) { setView(v); setTyped({}); setError(null) } }, e => { if (live) setError(e) })
    return () => { live = false }
  }, [month, tick])
  useEffect(() => { setView(null) }, [month])

  const kinds = useMemo(() => groupKinds(data.groups), [data.groups])
  if (error && !view) return <LoadError what={t('Budget')} error={error} onRetry={reload} />
  if (!view) return <div aria-busy="true" />

  // Plan amounts typed but not yet read back stand in at once, so "Left to budget" follows (R8.3).
  const shown = Object.entries(typed).reduce((v, [id, cents]) => applyPlan(v, kinds, id, cents), view)
  const left = leftToBudget(shown.leftToBudgetCents)
  const catOf = (id: string) => data.categories.find(c => c.id === id)
  const groupOf = (id: string) => data.groups.find(g => g.id === id)
  const start = async (copyFrom?: string) => {
    setBusy(true)
    try { await budgetApi.startMonth(month, copyFrom); reload() } catch (e) { toast(e instanceof Error ? e.message : t("Couldn't start this month. Try again."), true) } finally { setBusy(false) }
  }

  const switcher = <MonthSwitcher month={month} setMonth={setMonth} current={current} startMonth={startMonth} />
  if (!view.hasPlan) {
    const before = addMonths(month, -1)
    const canCopy = canGoBack(month, startMonth)
    return (
      <div className="budget-plan">
        {switcher}
        <div className="state-card budget-start">
          <h2>{t('Nothing planned for {month} yet', { month: monthLabel(month) })}</h2>
          <p className="field-hint">{t('Give every dollar of income a job, one category at a time.')}</p>
          <div className="budget-start-actions">
            {canCopy && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void start(before)}>{t("Copy last month's plan")}</button>}
            <button type="button" className={`btn ${canCopy ? 'btn-secondary' : 'btn-primary'}`} disabled={busy} onClick={() => void start()}>{t('Start from zero')}</button>
          </div>
        </div>
      </div>
    )
  }

  const groups = shown.groups.filter(g => g.categories.length > 0)
  const sorting = view.toSort.count + view.needsReview.count
  const pending = pendingText(view.pendingCents)
  const editing = planning ? catOf(planning) : undefined
  return (
    <div className="budget-plan">
      {switcher}
      <div className={`budget-left board-card is-${left.state}`} role="status">
        <span className="budget-left-icon" aria-hidden="true">{left.state === 'zero' ? '✓' : left.state === 'over' ? '!' : '＋'}</span>
        <div>
          <strong className="budget-left-text">{left.text}</strong>
          <span className="field-hint">{t('{planned} of income planned, {received} received so far', { planned: money(shown.incomePlannedCents), received: money(view.incomeReceivedCents) })}</span>
        </div>
      </div>
      <div className="budget-sort-row">
        {sorting > 0 ? <>
          {view.toSort.count > 0 && <button type="button" className="btn btn-primary" onClick={() => onSort({ filter: 'to-sort' })}>{toSortText(view.toSort.count)}</button>}
          {view.needsReview.count > 0 && <button type="button" className="btn btn-secondary" onClick={() => onSort({ filter: 'needs-review' })}>{needsReviewText(view.needsReview.count)}</button>}
        </> : <span className="chip chip-static">{t('Everything is sorted')}</span>}
        {pending && <button type="button" className="budget-pending link-btn" onClick={() => onSort({ filter: 'pending' })}>{pending}</button>}
      </div>
      <div className="budget-groups">
        {groups.map(g => <GroupCard key={g.id} group={g} name={groupOf(g.id)?.name ?? ''} income={kinds.get(g.id) === 'income'} catOf={catOf} onPick={setPlanning} />)}
      </div>
      {editing && <PlanSheet category={editing} month={month} row={groups.flatMap(g => g.categories).find(c => c.id === editing.id)} income={kinds.get(editing.groupId) === 'income'}
        onClose={() => setPlanning(null)} onShow={() => { setPlanning(null); onSort({ categoryId: editing.id }) }}
        onSave={async cents => {
          const row = view.groups.flatMap(g => g.categories).find(c => c.id === editing.id)
          setTyped(p => ({ ...p, [editing.id]: cents }))
          setPlanning(null)
          try { await budgetApi.setPlan(month, editing.id, cents, row?.planVersion ?? null); reload() } catch (e) {
            setTyped(p => { const { [editing.id]: _drop, ...rest } = p; return rest })
            toast(e instanceof Error ? e.message : t("Couldn't save. Try again."), true)
            if (e instanceof BudgetConflictError) reload()
          }
        }} />}
    </div>
  )
}

function GroupCard({ group, name, income, catOf, onPick }: { group: MonthGroup; name: string; income: boolean; catOf: (id: string) => BudgetCategory | undefined; onPick: (id: string) => void }) {
  const total = income
    ? t('{planned} planned, {received} received', { planned: money(group.plannedCents), received: money(group.spentCents) })
    : t('{planned} planned, {spent} spent', { planned: money(group.plannedCents), spent: money(group.spentCents) })
  const head = pendingText(group.pendingCents)
  return (
    <section className="board-card budget-group" aria-label={name}>
      <header className="budget-group-head">
        <h2>{name}</h2>
        <span className="budget-group-total">{total}{!income && ` · ${remainingStatus(group).text}`}</span>
        {head && <span className="chip chip-static">{head}</span>}
      </header>
      <ul className="budget-cats">
        {group.categories.map(c => {
          const cat = catOf(c.id)
          return cat ? <li key={c.id}><CategoryRow row={c} cat={cat} income={income} onPick={() => onPick(c.id)} /></li> : null
        })}
      </ul>
    </section>
  )
}

function CategoryRow({ row, cat, income, onPick }: { row: MonthCategory; cat: BudgetCategory; income: boolean; onPick: () => void }) {
  const status = income
    ? { kind: 'left' as const, text: t('{received} of {planned} received', { received: money(row.spentCents), planned: money(row.plannedCents) }) }
    : remainingStatus(row)
  const pct = spentPercent(row.plannedCents, row.spentCents)
  const pending = pendingText(row.pendingCents)
  return (
    <button type="button" className={`budget-cat ${status.kind === 'over' ? 'is-over' : ''}`} onClick={onPick}>
      <span className="budget-cat-name">{categoryLabel(cat)}{cat.archived && <span className="chip chip-static">{t('Archived')}</span>}</span>
      <span className={`budget-cat-status is-${status.kind}`}>{status.text}</span>
      <span className="budget-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={t('{percent}% of the plan used', { percent: pct })}>
        <i style={{ width: `${pct}%` }} />
      </span>
      <span className="budget-cat-plan">{income ? t('Planned {amount}', { amount: money(row.plannedCents) }) : t('{spent} of {planned}', { spent: money(row.spentCents), planned: money(row.plannedCents) })}{pending && <> · {pending}</>}</span>
    </button>
  )
}

function PlanSheet({ category, month, row, income, onClose, onSave, onShow }: {
  category: BudgetCategory; month: string; row: MonthCategory | undefined; income: boolean
  onClose: () => void; onSave: (cents: number) => Promise<void>; onShow: () => void
}) {
  const id = useId()
  const [text, setText] = useState(amountField(row?.plannedCents ?? 0))
  const cents = parseAmount(text)
  return (
    <Sheet title={categoryLabel(category)} onClose={onClose} dirty="auto" actions={<>
      <button type="button" className="btn btn-secondary" onClick={onClose}>{t('Cancel')}</button>
      <button type="submit" form={id} className="btn btn-primary" disabled={cents === null}>{t('Save')}</button>
    </>}>
      <form id={id} onSubmit={e => { e.preventDefault(); if (cents !== null) void onSave(cents) }}>
        <div className="field">
          <label htmlFor={`${id}-amount`}>{income ? t('Planned income for {month}', { month: monthLabel(month) }) : t('Planned for {month}', { month: monthLabel(month) })}</label>
          <input id={`${id}-amount`} type="text" inputMode="decimal" autoFocus enterKeyHint="done" value={text} onChange={e => setText(e.target.value)} aria-invalid={cents === null} />
          {cents === null && <p className="field-hint" role="alert">{t('Type an amount like 120 or 120.50.')}</p>}
        </div>
      </form>
      {row && <p className="field-hint">{income ? t('{received} received so far', { received: money(row.spentCents) }) : t('{spent} spent so far', { spent: money(row.spentCents) })}</p>}
      <div className="sheet-links"><button type="button" className="sheet-link" onClick={onShow}><span>{t('Show this month’s transactions')}</span></button></div>
    </Sheet>
  )
}
