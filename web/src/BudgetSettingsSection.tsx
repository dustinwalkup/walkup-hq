// Settings → Budget (R7.7, R2A.3): the month Budget starts from, and the Budget PIN for shared
// screens. The PIN can be set, changed or removed only on a grown-up's own device, so the PIN row
// shows only when the server says this device opens Budget directly.
import { useEffect, useId, useState } from 'react'
import { useApp } from './AppContext.tsx'
import { useDialog } from './dialog.tsx'
import Sheet from './Sheet.tsx'
import { Choose } from './PickField.tsx'
import { budgetApi, type AccessAnswer, type BudgetSettings } from './budget-api.ts'
import { deleteAllBudgetData, deletedText } from './budget-data.ts'
import { addMonths, monthLabel, monthOf } from './budget.ts'
import { todayKeyInTz } from './date.ts'
import { t } from './i18n.ts'

const say = (e: unknown) => (e instanceof Error ? e.message : t("Couldn't save. Try again."))

export default function BudgetSettingsSection() {
  const { settings, toast } = useApp()
  const [conf, setConf] = useState<BudgetSettings | null>(null)
  const [access, setAccess] = useState<AccessAnswer | null>(null)
  const [pinSheet, setPinSheet] = useState(false)
  const dialog = useDialog()
  const id = useId()
  useEffect(() => {
    // A shared screen without a Budget session is refused here, and shows nothing.
    budgetApi.access().then(setAccess, () => {})
    budgetApi.settings().then(setConf, () => {})
  }, [])
  if (!conf || !access || access.access === 'denied') return <p className="settings-row-sub">{t('Budget settings show on a grown-up’s own device.')}</p>
  const current = monthOf(todayKeyInTz(settings.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone))
  const start = conf.startMonth ?? current
  const months: string[] = []
  for (let m = addMonths(start, -1); m <= current; m = addMonths(m, 1)) months.push(m)
  const direct = access.access === 'direct'
  const removePin = async () => {
    if (!(await dialog.confirm({ title: t('Remove the Budget PIN?'), body: t('Shared screens will open Budget with a passkey only.'), confirmLabel: t('Remove'), danger: true }))) return
    try { await budgetApi.removePin(); setAccess({ ...access, pinSet: false }); toast(t('Budget PIN removed')) } catch (e) { toast(say(e), true) }
  }
  const deleteAll = async () => {
    if (!(await dialog.confirm({
      title: t('Delete all budget data?'),
      body: t('This removes every bank connection, transaction, category, plan and rule from Kinwall. It can’t be undone. Download an export first if you want a copy.'),
      confirmLabel: t('Delete all'), danger: true,
    }))) return
    try {
      const done = await deleteAllBudgetData()
      toast(deletedText(done), done.couldNotRemove.length > 0)
      budgetApi.settings().then(setConf, () => {})
      budgetApi.access().then(setAccess, () => {})
    } catch (e) { toast(say(e), true) }
  }
  return (
    <>
      <div className="field">
        <label htmlFor={`${id}-start`}>{t('Budget starts in')}</label>
        <Choose hideLabel label={t('Budget starts in')} id={`${id}-start`} sheet value={start}
          onChange={m => { budgetApi.setStartMonth(m).then(setConf, e => toast(say(e), true)) }}
          options={months.map(m => ({ value: m, label: monthLabel(m) }))} />
        <p className="field-hint">{t('Months before this aren’t shown. You can start one month earlier than the month you turned Budget on.')}</p>
      </div>
      {direct && <div className="field">
        <strong>{t('Budget PIN')}</strong>
        <p className="settings-row-sub">{access.pinSet ? t('A PIN is set. Grown-ups use it to open Budget on shared screens.') : t('Set a PIN so a grown-up can open Budget on the kitchen screen. At least 6 digits.')}</p>
        <div className="budget-start-actions">
          <button type="button" className="btn btn-secondary" onClick={() => setPinSheet(true)}>{access.pinSet ? t('Change PIN') : t('Set a PIN')}</button>
          {access.pinSet && <button type="button" className="btn btn-secondary" onClick={() => void removePin()}>{t('Remove PIN')}</button>}
        </div>
      </div>}
      <div className="sheet-danger-zone">
        <button type="button" className="link-btn link-danger" onClick={() => void deleteAll()}>{t('Delete all budget data')}</button>
      </div>
      {pinSheet && <PinSheet onClose={() => setPinSheet(false)} onSaved={() => { setAccess({ ...access, pinSet: true }); toast(t('Budget PIN saved')) }} />}
    </>
  )
}

function PinSheet({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { toast } = useApp()
  const id = useId()
  const [pin, setPin] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const valid = /^\d{6,12}$/.test(pin)
  const ok = valid && pin === again
  const save = async () => {
    setBusy(true)
    try { await budgetApi.setPin(pin); onSaved(); onClose() } catch (e) { toast(say(e), true) } finally { setBusy(false) }
  }
  return (
    <Sheet title={t('Budget PIN')} onClose={() => { if (!busy) onClose() }} dismissable={!busy} dirty="auto" actions={<>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
      <button type="submit" form={id} className="btn btn-primary" disabled={busy || !ok}>{busy ? t('Saving…') : t('Save')}</button>
    </>}>
      <form id={id} onSubmit={e => { e.preventDefault(); if (ok) void save() }}>
        <div className="field"><label htmlFor={`${id}-pin`}>{t('New PIN')}</label>
          <input id={`${id}-pin`} type="password" inputMode="numeric" autoComplete="new-password" autoFocus maxLength={12} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ''))} />
          <p className="field-hint">{t('6 to 12 digits.')}</p></div>
        <div className="field"><label htmlFor={`${id}-again`}>{t('Type it again')}</label>
          <input id={`${id}-again`} type="password" inputMode="numeric" autoComplete="new-password" maxLength={12} value={again} onChange={e => setAgain(e.target.value.replace(/\D/g, ''))} />
          {again !== '' && pin !== again && <p className="field-hint" role="alert">{t('The two PINs don’t match.')}</p>}</div>
      </form>
    </Sheet>
  )
}
