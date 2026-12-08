// Sorting one transaction (R10): five recent categories as one-tap chips (open the sheet, tap one:
// two taps), every category in a picker, parts for a split, "Not in budget", a note and the month it
// counts in. A row in review (R6.7) opens on its parts with one chip per part to add the difference.
// A 409 reloads the row and keeps what was typed (R2.9). Also here: adding a purchase by hand.
import { useId, useMemo, useState } from 'react'
import { useApp } from './AppContext.tsx'
import { Switch } from './a11y.tsx'
import { useDialog } from './dialog.tsx'
import Sheet from './Sheet.tsx'
import PickField, { Choose } from './PickField.tsx'
import { PlusIcon, TrashIcon } from './icons.tsx'
import { formatDate, t, tn } from './i18n.ts'
import { budgetApi, BudgetConflictError, type GroupsAnswer, type Split, type Transaction, type TransactionPatch } from './budget-api.ts'
import {
  addDifference, addDifferenceLabel, categoryOptions, usableCategories, addMonths, amountField, amountText, categoryLabel, directionText, monthLabel, monthOf, parseAmount, reviewText, splitDifference, splitsHint, transactionBadges,
} from './budget.ts'
import { checkSplits } from './budget-math.ts'
import { matchedNotice, unlinkedText } from './budget-bank.ts'

type Part = { categoryId: string; text: string }

export function BudgetSortSheet({ tx: given, data, recent, addedBy, onClose, onChanged }: {
  tx: Transaction; data: GroupsAnswer; recent: string[]; addedBy: string | null; onClose: () => void; onChanged: () => void
}) {
  const { toast } = useApp()
  const dialog = useDialog()
  const id = useId()
  const [tx, setTx] = useState(given)
  const [note, setNote] = useState(given.note ?? '')
  const [month, setMonth] = useState(given.budgetMonth)
  // A row added by hand can be edited: its words, amount, direction and date (a bank row can't: the server says 403).
  const manual = tx.source === 'manual'
  const [name, setName] = useState(given.name)
  const [amountText_, setAmountText] = useState(amountField(Math.abs(given.amountCents)))
  const [direction, setDirection] = useState<'out' | 'in'>(given.amountCents < 0 ? 'in' : 'out')
  const [date, setDate] = useState(given.date)
  const typedCents = parseAmount(amountText_)
  const amountNow = manual ? (typedCents === null ? null : typedCents * (direction === 'in' ? -1 : 1)) : tx.amountCents
  const detailsOk = !manual || (name.trim().length > 0 && !!typedCents && typedCents > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date))
  const changedDetails = manual && detailsOk && (name.trim() !== tx.name || amountNow !== tx.amountCents || date !== tx.date)
  const sign = (amountNow ?? tx.amountCents) < 0 ? -1 : 1
  const [parts, setParts] = useState<Part[] | null>(() => (given.needsReview || given.splits.length > 1 ? given.splits.map(s => ({ categoryId: s.categoryId, text: amountField(Math.abs(s.amountCents)) })) : null))
  const [rule, setRule] = useState(false)
  const [busy, setBusy] = useState(false)
  const usable = useMemo(() => usableCategories(data, amountNow ?? tx.amountCents), [data, amountNow, tx.amountCents])
  const usableIds = new Set(usable.map(c => c.id))
  const nameOf = (cid: string) => data.categories.find(c => c.id === cid)?.name ?? ''
  const options = useMemo(() => categoryOptions(data, usable), [data, usable])
  const chips = recent.filter(r => usableIds.has(r)).slice(0, 5)
  const changedNote = note.trim() !== (tx.note ?? '')
  const changedMonth = month !== tx.budgetMonth

  const run = async (patch: Partial<TransactionPatch>, after?: () => void) => {
    setBusy(true)
    const body: TransactionPatch = {
      version: tx.version, ...(changedNote ? { note: note.trim() || null } : {}), ...(changedMonth ? { budgetMonth: month } : {}),
      ...(changedDetails && amountNow !== null ? { name: name.trim(), amountCents: amountNow, date } : {}), ...patch,
    }
    try {
      await budgetApi.patchTransaction(tx.id, body)
      onChanged(); onClose(); after?.()
    } catch (e) {
      if (e instanceof BudgetConflictError) {
        // Someone saved first: show their version, keep what was typed here.
        if (e.current) setTx(e.current as unknown as Transaction)
        toast(e.message, true)
        onChanged()
      } else toast(e instanceof Error ? e.message : t("Couldn't save. Try again."), true)
    } finally { setBusy(false) }
  }
  const sortInto = (categoryId: string) => {
    const merchant = tx.merchant
    void run({ splits: [{ categoryId, amountCents: amountNow ?? tx.amountCents }], makeRule: rule && !!merchant }, () => {
      toast(t('Sorted: {category}', { category: nameOf(categoryId) }), false, merchant && !rule
        ? { label: t('Always put {merchant} in {category}', { merchant, category: nameOf(categoryId) }), run: () => { void budgetApi.createRule({ field: 'merchant', match: 'is', pattern: merchant, outcome: 'category', categoryId }).then(() => toast(t('Saved: {merchant} goes in {category}', { merchant, category: nameOf(categoryId) }))).catch(e => toast(e instanceof Error ? e.message : t("Couldn't save. Try again."), true)) } }
        : undefined)
    })
  }

  const cents = (p: Part) => { const v = parseAmount(p.text); return v === null ? null : v * sign }
  const asSplits = (list: Part[]): Split[] | null => {
    const out: Split[] = []
    for (const p of list) { const c = cents(p); if (!p.categoryId || c === null || c === 0) return null; out.push({ categoryId: p.categoryId, amountCents: c }) }
    return out
  }
  const splits = parts ? asSplits(parts) : null
  const total = amountNow ?? tx.amountCents
  const incomeIds = new Set(data.groups.filter(g => g.kind === 'income').map(g => g.id).flatMap(g => data.categories.filter(c => c.groupId === g).map(c => c.id)))
  const check = splits ? checkSplits({ amountCents: total, splits, incomeCategoryIds: incomeIds, inReview: tx.needsReview }) : null
  const diff = splits ? splitDifference(total, splits) : null
  const canSaveParts = !!check && check.ok && detailsOk
  const review = tx.needsReview ? reviewText(tx.amountCents, tx.splits) : null
  const remove = async () => {
    if (!(await dialog.confirm({ title: t('Delete “{name}”?', { name: tx.name }), confirmLabel: t('Delete'), danger: true }))) return
    setBusy(true)
    try { await budgetApi.deleteTransaction(tx.id); onChanged(); onClose() } catch (e) { toast(e instanceof Error ? e.message : t("Couldn't delete. Try again."), true) } finally { setBusy(false) }
  }
  // A matched transfer or card payment can be undone: both sides go back to To sort (R12.5).
  const undoMatch = async () => {
    setBusy(true)
    try { const done = await budgetApi.unlinkTransaction(tx.id); onChanged(); onClose(); toast(unlinkedText(done.transactions)) } catch (e) { toast(e instanceof Error ? e.message : t("Couldn't save. Try again."), true) } finally { setBusy(false) }
  }
  const purchaseMonth = monthOf(tx.date)
  const monthChoices = [addMonths(purchaseMonth, -1), purchaseMonth, addMonths(purchaseMonth, 1)]
  const badges = transactionBadges(tx, addedBy)

  return (
    <Sheet title={tx.merchant || tx.name} onClose={() => { if (!busy) onClose() }} dismissable={!busy} dirty="auto" actions={<>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
      <button type="submit" form={id} className="btn btn-primary" disabled={busy || !detailsOk || (!changedNote && !changedMonth && !changedDetails && !(parts && canSaveParts))}>{busy ? t('Saving…') : t('Save')}</button>
    </>}>
      <form id={id} onSubmit={e => { e.preventDefault(); void run(parts && canSaveParts && splits ? { splits, makeRule: rule && !!tx.merchant } : {}) }}>
        <div className="budget-sheet-head">
          <strong className="budget-amount">{amountText(tx.amountCents)}</strong>
          <span className="field-hint">{directionText(tx.amountCents)} · {formatDate(new Date(`${tx.date}T12:00:00`), { weekday: 'short', month: 'short', day: 'numeric' })}</span>
          {badges.length > 0 && <div className="chip-row">{badges.map(b => <span key={b.key} className="chip chip-static">{b.text}</span>)}</div>}
        </div>
        {tx.name !== (tx.merchant || tx.name) && <p className="field-hint">{tx.name}</p>}

        {manual && <section className="budget-sort">
          <h3>{t('What you added')}</h3>
          <div className="field"><label htmlFor={`${id}-name`}>{t('What was it?')}</label><input id={`${id}-name`} type="text" maxLength={120} value={name} onChange={e => setName(e.target.value)} aria-invalid={name.trim() === ''} /></div>
          <div className="field">
            <label htmlFor={`${id}-amount`}>{t('Amount')}</label>
            <input id={`${id}-amount`} type="text" inputMode="decimal" value={amountText_} onChange={e => setAmountText(e.target.value)} aria-invalid={!typedCents} />
            {!typedCents && <p className="field-hint" role="alert">{t('Type an amount like 12 or 12.50.')}</p>}
          </div>
          <div className="field"><label htmlFor={`${id}-dir`}>{t('Money in or out')}</label>
            <Choose hideLabel label={t('Money in or out')} id={`${id}-dir`} value={direction} onChange={setDirection} options={[{ value: 'out', label: t('Money out') }, { value: 'in', label: t('Money in') }]} /></div>
          <div className="field"><label htmlFor={`${id}-date`}>{t('Date')}</label><input id={`${id}-date`} type="date" value={date} onChange={e => setDate(e.target.value)} /></div>
        </section>}

        {tx.hint && tx.state === 'uncategorized' && <div className="budget-notice" role="note">
          <strong>{t('Looks like a transfer or card payment')}</strong>
          <p className="field-hint">{t('Left out of the budget, it won’t count twice. Or pick a category if it should count.')}</p>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void run({ state: 'excluded' })}>{t('Not in budget')}</button>
        </div>}

        {tx.linkKind && <div className="budget-notice" role="note">
          <strong>{t('Matched')}</strong>
          <p>{matchedNotice(tx.linkKind)}</p>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void undoMatch()}>{t('Undo match')}</button>
        </div>}

        {review && <div className="budget-notice" role="note">
          <strong>{t('Needs review')}</strong>
          <p>{review}</p>
          {splitDifference(tx.amountCents, tx.splits) !== 0 && <div className="chip-row">
            {tx.splits.map(s => <button key={s.id ?? s.categoryId} type="button" className="chip" disabled={busy}
              onClick={() => void run({ splits: addDifference(tx.amountCents, tx.splits, s.categoryId) })}>{addDifferenceLabel(splitDifference(tx.amountCents, tx.splits), nameOf(s.categoryId))}</button>)}
          </div>}
        </div>}

        {!parts && <section className="budget-sort" aria-labelledby={`${id}-cat`}>
          <h3 id={`${id}-cat`}>{t('Category')}</h3>
          {chips.length > 0 && <div className="chip-row">
            {chips.map(c => <button key={c} type="button" className={`chip ${tx.state === 'categorized' && tx.splits.length === 1 && tx.splits[0].categoryId === c ? 'active' : ''}`} disabled={busy} onClick={() => sortInto(c)}>
              {categoryLabel(data.categories.find(x => x.id === c)!)}</button>)}
          </div>}
          <PickField id={`${id}-pick`} label={t('All categories')} title={t('Pick a category')} options={options} value={[]} none={t('Pick a category')} search={options.length > 8}
            onChange={v => { if (v[0]) sortInto(v[0]) }} />
          {tx.merchant && <Switch checked={rule} onChange={setRule} label={t('Always put {merchant} in the category I pick', { merchant: tx.merchant })} />}
        </section>}

        <section className="budget-sort">
          <h3>{t('Split it')}</h3>
          {!parts
            ? <button type="button" className="btn btn-secondary" onClick={() => setParts([{ categoryId: '', text: '' }, { categoryId: '', text: '' }])}>{t('Split between categories')}</button>
            : <div className="budget-parts">
              {parts.map((p, i) => (
                <div key={i} className="budget-part">
                  <PickField id={`${id}-part-${i}`} label={t('Part {n}', { n: i + 1 })} title={t('Pick a category')} options={options} value={p.categoryId ? [p.categoryId] : []} none={t('Pick a category')} search={options.length > 8}
                    onChange={v => setParts(list => list && list.map((x, j) => (j === i ? { ...x, categoryId: v[0] ?? '' } : x)))} />
                  <input type="text" inputMode="decimal" className="budget-part-amount" aria-label={t('Amount of part {n}', { n: i + 1 })} placeholder="0" value={p.text}
                    onChange={e => setParts(list => list && list.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))} />
                  {parts.length > 1 && <button type="button" className="icon-btn" aria-label={t('Remove part {n}', { n: i + 1 })} onClick={() => setParts(list => list && list.filter((_, j) => j !== i))}><TrashIcon /></button>}
                </div>
              ))}
              <button type="button" className="btn btn-secondary budget-add-part" onClick={() => setParts(list => (list ?? []).concat({ categoryId: '', text: '' }))}><PlusIcon aria-hidden="true" /> {t('Add a part')}</button>
              <p className={`budget-diff ${diff === 0 ? 'is-even' : ''}`} role="status">{splitsHint({ amountCents: total, splits: splits ?? [], incomeCategoryIds: incomeIds, inReview: tx.needsReview })}</p>
              {!tx.needsReview && <button type="button" className="link-btn" onClick={() => setParts(null)}>{t('Use one category instead')}</button>}
            </div>}
        </section>

        <section className="budget-sort">
          <h3>{t('Not counting it')}</h3>
          <div className="chip-row">
            {tx.state !== 'excluded' && <button type="button" className="chip" disabled={busy} onClick={() => void run({ state: 'excluded' })}>{t('Not in budget')}</button>}
            {tx.state !== 'uncategorized' && <button type="button" className="chip" disabled={busy} onClick={() => void run({ state: 'uncategorized' })}>{t('Back to To sort')}</button>}
          </div>
        </section>

        <div className="field">
          <label htmlFor={`${id}-note`}>{t('Note')}</label>
          <textarea id={`${id}-note`} rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)} />
          <p className="field-hint">{t('{n} of 500', { n: note.length })}</p>
        </div>
        <div className="field">
          <label htmlFor={`${id}-month`}>{t('Counts in')}</label>
          <Choose hideLabel label={t('Counts in')} id={`${id}-month`} value={month} onChange={setMonth} options={monthChoices.map(m => ({ value: m, label: monthLabel(m) }))} />
          {changedMonth && <p className="field-hint">{tn(1, 'This moves it to {month}.', 'This moves it to {month}.', { month: monthLabel(month) })}</p>}
        </div>
      </form>
      {tx.source === 'manual' && <div className="sheet-danger-zone"><button type="button" className="link-btn link-danger" disabled={busy} onClick={() => void remove()}>{t('Delete this purchase')}</button></div>}
    </Sheet>
  )
}

/** Add a purchase made in cash or anywhere that isn't a connected account (R14). */
export function BudgetAddSheet({ data, today, onClose, onChanged }: { data: GroupsAnswer; today: string; onClose: () => void; onChanged: () => void }) {
  const { toast } = useApp()
  const id = useId()
  const [name, setName] = useState('')
  const [amount, setAmount] = useState('')
  const [direction, setDirection] = useState<'out' | 'in'>('out')
  const [date, setDate] = useState(today)
  const [categoryId, setCategoryId] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const cents = parseAmount(amount)
  const sign = direction === 'in' ? -1 : 1
  const options = useMemo(() => categoryOptions(data, usableCategories(data, sign)), [data, sign])
  const ok = name.trim().length > 0 && cents !== null && cents > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date)
  const save = async () => {
    if (!ok || cents === null) return
    setBusy(true)
    try {
      const total = cents * sign
      await budgetApi.createTransaction({ date, amountCents: total, name: name.trim(), note: note.trim() || null, ...(categoryId ? { splits: [{ categoryId, amountCents: total }] } : {}) })
      toast(t('Saved: {name}', { name: name.trim() })); onChanged(); onClose()
    } catch (e) { toast(e instanceof Error ? e.message : t("Couldn't save. Try again."), true) } finally { setBusy(false) }
  }
  return (
    <Sheet title={t('Add by hand')} onClose={() => { if (!busy) onClose() }} dismissable={!busy} dirty="auto" actions={<>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
      <button type="submit" form={id} className="btn btn-primary" disabled={busy || !ok}>{busy ? t('Saving…') : t('Save')}</button>
    </>}>
      <form id={id} onSubmit={e => { e.preventDefault(); void save() }}>
        <div className="field"><label htmlFor={`${id}-name`}>{t('What was it?')}</label><input id={`${id}-name`} type="text" maxLength={120} autoFocus value={name} onChange={e => setName(e.target.value)} placeholder={t('Farmers market, babysitter…')} /></div>
        <div className="field">
          <label htmlFor={`${id}-amount`}>{t('Amount')}</label>
          <input id={`${id}-amount`} type="text" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} aria-invalid={amount !== '' && cents === null} />
          {amount !== '' && (cents === null || cents === 0) && <p className="field-hint" role="alert">{t('Type an amount like 12 or 12.50.')}</p>}
        </div>
        <div className="field"><label htmlFor={`${id}-dir`}>{t('Money in or out')}</label>
          <Choose hideLabel label={t('Money in or out')} id={`${id}-dir`} value={direction} onChange={v => { setDirection(v); setCategoryId('') }} options={[{ value: 'out', label: t('Money out') }, { value: 'in', label: t('Money in') }]} /></div>
        <div className="field"><label htmlFor={`${id}-date`}>{t('Date')}</label><input id={`${id}-date`} type="date" value={date} onChange={e => setDate(e.target.value)} /></div>
        <div className="field"><label id={`${id}-cat`}>{t('Category')}</label>
          <PickField id={`${id}-catpick`} label={t('Category')} title={t('Pick a category')} options={options} value={categoryId ? [categoryId] : []} none={t('Sort it later')} search={options.length > 8} onChange={v => setCategoryId(v[0] ?? '')} />
          <p className="field-hint">{t('Leave it empty to sort it later.')}</p></div>
        <div className="field"><label htmlFor={`${id}-note`}>{t('Note')}</label><textarea id={`${id}-note`} rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)} /></div>
      </form>
    </Sheet>
  )
}
