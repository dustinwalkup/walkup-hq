// Budget's merchant rules (R11): "when the merchant is Corner Market, put it in Groceries". The
// first rule that matches wins, so order matters. A rule never changes something a person sorted.
// Before a rule is applied the sheet says how many transactions it will change.
import { useEffect, useId, useMemo, useState } from 'react'
import { useApp } from './AppContext.tsx'
import { useDialog } from './dialog.tsx'
import { LoadError } from './a11y.tsx'
import Sheet from './Sheet.tsx'
import PickField, { Choose } from './PickField.tsx'
import { ChevronDown, PlusIcon } from './icons.tsx'
import { formatDate, t, tn } from './i18n.ts'
import { budgetApi, type BudgetRule, type GroupsAnswer, type RuleInput } from './budget-api.ts'
import { categoryLabel, categoryOptions } from './budget.ts'

const say = (e: unknown) => (e instanceof Error ? e.message : t("Couldn't save. Try again."))

export default function BudgetRules({ data, tick, reload }: { data: GroupsAnswer; tick: number; reload: () => void }) {
  const { toast, members } = useApp()
  const [rules, setRules] = useState<BudgetRule[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [editing, setEditing] = useState<BudgetRule | 'new' | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    budgetApi.rules().then(r => { if (live) { setRules(r); setError(null) } }, e => { if (live) setError(e) })
    return () => { live = false }
  }, [tick])
  const cat = (id: string | null) => data.categories.find(c => c.id === id)

  if (error && !rules) return <LoadError what={t('Budget')} error={error} onRetry={reload} />
  if (!rules) return <div aria-busy="true" />
  const sorted = [...rules].sort((a, b) => a.sort - b.sort)
  const move = async (i: number, dir: -1 | 1) => {
    const ids = sorted.map(r => r.id)
    ;[ids[i], ids[i + dir]] = [ids[i + dir], ids[i]]
    setBusy(true)
    try { await budgetApi.reorderRules(ids); reload() } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }
  return (
    <div className="budget-rules">
      <div className="budget-tools">
        <p className="field-hint">{t('Rules sort new transactions for you. The first rule that matches wins.')}</p>
        <button type="button" className="btn btn-primary" onClick={() => setEditing('new')}><PlusIcon aria-hidden="true" /> {t('Add a rule')}</button>
      </div>
      {sorted.length === 0 ? <div className="state-card" role="status">{t('No rules yet. Sort a transaction and choose “Always put it in this category”, or add one here.')}</div>
        : <ul className="budget-rule-list">
          {sorted.map((r, i) => {
            const c = cat(r.categoryId)
            const needs = r.needsCategory || (r.outcome === 'category' && (!c || c.archived))
            const result = r.outcome === 'excluded' ? t('Not in budget') : c ? categoryLabel(c) : t('A category that’s gone')
            const by = members.find(m => m.id === r.createdBy)?.name
            return (
              <li key={r.id} className="budget-rule">
                <button type="button" className="budget-rule-main" onClick={() => setEditing(r)}>
                  <strong>{r.match === 'is' ? t('{field} is “{pattern}”', { field: r.field === 'merchant' ? t('Merchant') : t('Description'), pattern: r.pattern }) : t('{field} contains “{pattern}”', { field: r.field === 'merchant' ? t('Merchant') : t('Description'), pattern: r.pattern })}</strong>
                  <span>{t('Goes to {result}', { result })}</span>
                  <span className="field-hint">{tn(r.hits, 'Sorted {n} transaction', 'Sorted {n} transactions')}{r.lastHitAt && ` · ${t('last on {date}', { date: formatDate(new Date(r.lastHitAt), { month: 'short', day: 'numeric' }) })}`}{by && ` · ${t('Added by {name}', { name: by })}`}</span>
                  <span className="budget-tx-badges">
                    {needs && <span className="chip chip-static">{t('Needs a new category')}</span>}
                    {!r.enabled && !needs && <span className="chip chip-static">{t('Off')}</span>}
                  </span>
                </button>
                <span className="budget-move">
                  <button type="button" className="icon-btn" aria-label={t('Move rule up')} disabled={busy || i === 0} onClick={() => void move(i, -1)}><ChevronDown style={{ transform: 'rotate(180deg)' }} /></button>
                  <button type="button" className="icon-btn" aria-label={t('Move rule down')} disabled={busy || i === sorted.length - 1} onClick={() => void move(i, 1)}><ChevronDown /></button>
                </span>
              </li>
            )
          })}
        </ul>}
      {editing && <RuleSheet rule={editing === 'new' ? null : editing} data={data} onClose={() => setEditing(null)} onSaved={reload} />}
    </div>
  )
}

function RuleSheet({ rule, data, onClose, onSaved }: { rule: BudgetRule | null; data: GroupsAnswer; onClose: () => void; onSaved: () => void }) {
  const { toast } = useApp()
  const dialog = useDialog()
  const id = useId()
  const [field, setField] = useState(rule?.field ?? 'merchant')
  const [match, setMatch] = useState(rule?.match ?? 'is')
  const [pattern, setPattern] = useState(rule?.pattern ?? '')
  const [outcome, setOutcome] = useState(rule?.outcome ?? 'category')
  const stale = rule?.categoryId && data.categories.find(c => c.id === rule.categoryId)?.archived
  const [categoryId, setCategoryId] = useState(stale ? '' : rule?.categoryId ?? '')
  const [busy, setBusy] = useState(false)
  const options = useMemo(() => categoryOptions(data, data.categories.filter(c => !c.archived)), [data])
  const ok = pattern.trim().length > 0 && (outcome === 'excluded' || !!categoryId)

  const save = async () => {
    setBusy(true)
    try {
      const body: RuleInput = { field, match, pattern: pattern.trim(), outcome, categoryId: outcome === 'category' ? categoryId : null }
      const saved = rule ? await budgetApi.patchRule(rule.id, { ...body, enabled: true, version: rule.version }) : await budgetApi.createRule(body)
      onSaved(); onClose()
      // Say how many it will change before it does (R11.4).
      const { count } = await budgetApi.previewRule(saved.id).catch(() => ({ count: 0 }))
      if (count > 0 && await dialog.confirm({ title: t('Apply this rule now?'), body: tn(count, 'It will change {n} transaction that still needs sorting or that this rule sorted before.', 'It will change {n} transactions that still need sorting or that this rule sorted before.'), confirmLabel: t('Apply'), cancelLabel: t('Not now') })) {
        await budgetApi.applyRule(saved.id); onSaved(); toast(tn(count, 'Sorted {n} transaction', 'Sorted {n} transactions'))
      }
    } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }
  const remove = async () => {
    if (!rule || !(await dialog.confirm({ title: t('Delete “{name}”?', { name: rule.pattern }), body: t('Transactions it already sorted stay where they are.'), confirmLabel: t('Delete'), danger: true }))) return
    setBusy(true)
    try { await budgetApi.deleteRule(rule.id); onSaved(); onClose() } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }
  return (
    <Sheet title={rule ? t('Change rule') : t('Add a rule')} onClose={() => { if (!busy) onClose() }} dismissable={!busy} dirty="auto" actions={<>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
      <button type="submit" form={id} className="btn btn-primary" disabled={busy || !ok}>{busy ? t('Saving…') : t('Save')}</button>
    </>}>
      <form id={id} onSubmit={e => { e.preventDefault(); void save() }}>
        {stale && <p className="field-hint" role="note">{t('This rule’s category was archived, so it is off. Pick a new category to turn it back on.')}</p>}
        <div className="field"><label htmlFor={`${id}-field`}>{t('Look at')}</label>
          <Choose hideLabel label={t('Look at')} id={`${id}-field`} value={field} onChange={setField} options={[{ value: 'merchant', label: t('Merchant') }, { value: 'description', label: t('Description') }]} /></div>
        <div className="field"><label htmlFor={`${id}-match`}>{t('When it')}</label>
          <Choose hideLabel label={t('When it')} id={`${id}-match`} value={match} onChange={setMatch} options={[{ value: 'is', label: t('is') }, { value: 'contains', label: t('contains') }]} /></div>
        <div className="field"><label htmlFor={`${id}-pattern`}>{t('This text')}</label><input id={`${id}-pattern`} type="text" maxLength={120} autoFocus={!rule} value={pattern} onChange={e => setPattern(e.target.value)} />
          <p className="field-hint">{t('Capital letters don’t matter.')}</p></div>
        <div className="field"><label htmlFor={`${id}-outcome`}>{t('Then')}</label>
          <Choose hideLabel label={t('Then')} id={`${id}-outcome`} value={outcome} onChange={setOutcome} options={[{ value: 'category', label: t('Put it in a category') }, { value: 'excluded', label: t('Leave it out of the budget') }]} /></div>
        {outcome === 'category' && <div className="field"><label>{t('Category')}</label>
          <PickField id={`${id}-cat`} label={t('Category')} title={t('Pick a category')} options={options} value={categoryId ? [categoryId] : []} none={t('Pick a category')} search={options.length > 8} onChange={v => setCategoryId(v[0] ?? '')} /></div>}
      </form>
      {rule && <div className="sheet-danger-zone"><button type="button" className="link-btn link-danger" disabled={busy} onClick={() => void remove()}>{t('Delete this rule')}</button></div>}
    </Sheet>
  )
}
