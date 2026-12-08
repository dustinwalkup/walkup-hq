// Budget's sign-in on a shared device (R2A): a PIN pad and a passkey button. Nothing from the budget
// shows until a grown-up opens a session (budget-session.ts keeps its token in memory only).
import { useEffect, useRef, useState } from 'react'
import { startAuthentication } from '@simplewebauthn/browser'
import { passkeysSupported } from './webauthn.ts'
import { budgetApi, type AccessAnswer } from './budget-api.ts'
import { startSession } from './budget-session.ts'
import { passkeyErrorText } from './failureMessage.ts'
import { LockIcon } from './icons.tsx'
import { t } from './i18n.ts'
import { waitText } from './budget.ts'

const MAX_PIN = 12
const MIN_PIN = 6
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', 'ok'] as const

export default function BudgetLock({ access, setOwnerHint }: { access: AccessAnswer; setOwnerHint: boolean }) {
  const [entry, setEntry] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [shake, setShake] = useState(0)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const canPin = access.pinSet
  const canPasskey = access.passkeys && passkeysSupported()

  const open = async (get: () => Promise<{ token: string; idleSeconds: number; maxSeconds: number }>) => {
    setBusy(true); setMessage('')
    try {
      const answer = await get()
      startSession(answer.token, answer)
    } catch (e) {
      if (!alive.current) return
      setMessage(waitText(e) ?? (e instanceof Error ? e.message : t("Couldn't open Budget. Try again.")))
      setShake(n => n + 1)
    } finally {
      if (alive.current) { setBusy(false); setEntry('') }
    }
  }
  const submit = () => { if (!busy && entry.length >= MIN_PIN) void open(() => budgetApi.openWithPin(entry)) }
  const press = (k: string) => {
    if (busy) return
    if (k === 'ok') submit()
    else if (k === 'back') { setEntry(e => e.slice(0, -1)); setMessage('') }
    else { setEntry(e => (e.length < MAX_PIN ? e + k : e)); setMessage('') }
  }
  const passkey = () => open(async () => {
    try {
      const options = await budgetApi.passkeyOptions()
      const response = await startAuthentication({ optionsJSON: options as never })
      return await budgetApi.passkeyVerify(response)
    } catch (e) {
      throw new Error(passkeyErrorText(e))
    }
  })
  // Digits and Backspace from a keyboard work too; Enter opens (a focused key clicks itself).
  const onKey = (e: React.KeyboardEvent) => {
    if (/^\d$/.test(e.key)) press(e.key)
    else if (e.key === 'Backspace') press('back')
    else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) press('ok')
  }

  return (
    <div className="meals-view scroll-y budget-lock-view">
      <div className="budget-lock board-card" onKeyDown={onKey}>
        <LockIcon aria-hidden="true" className="budget-lock-icon" />
        <h1>{t('Budget is locked')}</h1>
        <p className="field-hint">{canPin || canPasskey ? t('A grown-up can open it with their passkey or the Budget PIN.') : t('A grown-up needs to set a Budget PIN on their own device, or add a passkey, before Budget can open here.')}</p>
        {setOwnerHint && <p className="field-hint">{t('Set whose device this is to open Budget directly.')} <a href="#/settings">{t('Open Settings')}</a></p>}
        {canPin && <>
          <div className={`budget-pin-dots ${shake ? 'budget-pin-shake' : ''}`} key={shake} role="img" aria-label={t('{n} digits entered', { n: entry.length })}>
            {[...entry].map((_, i) => <span key={i} />)}
          </div>
          <div className="budget-pin-message" role="status">{message}</div>
          <div className="budget-pad" role="group" aria-label={t('Budget PIN')}>
            {KEYS.map(k => (
              <button key={k} type="button" className="budget-key" disabled={busy || (k === 'ok' && entry.length < MIN_PIN)} aria-label={k === 'back' ? t('Delete') : k === 'ok' ? t('Open Budget') : undefined} onClick={() => press(k)}>
                {k === 'back' ? '⌫' : k === 'ok' ? '✓' : k}
              </button>
            ))}
          </div>
        </>}
        {!canPin && message && <div className="budget-pin-message" role="status">{message}</div>}
        {canPasskey && <button type="button" className="btn btn-secondary budget-passkey" disabled={busy} onClick={() => void passkey()}>{t('Use a passkey')}</button>}
      </div>
    </div>
  )
}
