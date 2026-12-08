// The Budget session on a shared device (R2A.6-2A.8): the token lives in this module's memory and
// nowhere else (never localStorage, sessionStorage, IndexedDB or a cookie), so a reload, an app
// restart or a sign-out leaves Budget locked. The server also enforces 5 minutes idle and 30 in
// total; these timers only make the screen clear itself at the same moments.

/** Screensaver.tsx SAVER_START_EVENT, repeated so this file loads without React (a test checks they match). */
export const SAVER_START = 'kinwall:screensaver-start'
/** Ends the session after this long with the page hidden (R2A.7 asks for 5 minutes). */
export const HIDDEN_MS = 5 * 60 * 1000

type Timing = { idleMs: number; maxMs: number }
const DEFAULTS: Timing = { idleMs: 5 * 60 * 1000, maxMs: 30 * 60 * 1000 }

let token: string | null = null
let timing: Timing = DEFAULTS
let idleTimer: ReturnType<typeof setTimeout> | undefined
let maxTimer: ReturnType<typeof setTimeout> | undefined
let hiddenTimer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<(open: boolean) => void>()

const clearTimers = () => { clearTimeout(idleTimer); clearTimeout(maxTimer); clearTimeout(hiddenTimer); idleTimer = maxTimer = hiddenTimer = undefined }
const tell = (open: boolean) => listeners.forEach(l => l(open))

/** The token for the X-Budget-Session header, or null when there is no open session. */
export const sessionToken = (): string | null => token
export const sessionOpen = (): boolean => token !== null

/** Calls `listener` with true when a session opens and false when it ends. Returns the unsubscribe. */
export function onSessionChange(listener: (open: boolean) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Keeps `value` in memory and starts the idle and total timers. `answer` is the server's answer (seconds). */
export function startSession(value: string, answer: { idleSeconds?: number; maxSeconds?: number } = {}): void {
  clearTimers()
  token = value
  timing = { idleMs: (answer.idleSeconds ?? DEFAULTS.idleMs / 1000) * 1000, maxMs: (answer.maxSeconds ?? DEFAULTS.maxMs / 1000) * 1000 }
  idleTimer = setTimeout(() => endSession(), timing.idleMs)
  maxTimer = setTimeout(() => endSession(), timing.maxMs)
  tell(true)
}

/** A tap or a key press: the idle timer starts over (the 30-minute cap does not). */
export function touchSession(): void {
  if (token === null) return
  clearTimeout(idleTimer)
  idleTimer = setTimeout(() => endSession(), timing.idleMs)
}

/** Forgets the token and stops every timer. Whoever listens clears the screen. Safe to call when nothing is open. */
export function endSession(): void {
  const was = token !== null
  token = null
  clearTimers()
  if (was) tell(false)
}

type Target = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>
type Env = { win: Target; doc: Target & { visibilityState?: string } }

/** While the Budget screen is open: taps and keys keep the session alive, the screensaver or Night
 * screen starting ends it, and so does the page being hidden for 5 minutes. Returns the cleanup,
 * which also ends the session (leaving the screen is one of the ways it ends). */
export function watchSession(env: Env = { win: window, doc: document }): () => void {
  const { win, doc } = env
  let hiddenAt: number | null = null
  const alive = () => touchSession()
  const saver = () => endSession()
  const visibility = () => {
    if (doc.visibilityState === 'hidden') {
      hiddenAt = Date.now()
      clearTimeout(hiddenTimer)
      hiddenTimer = setTimeout(() => endSession(), HIDDEN_MS)
    } else {
      clearTimeout(hiddenTimer)
      hiddenTimer = undefined
      // Timers can run late in a hidden tab, so check the clock too.
      if (hiddenAt !== null && Date.now() - hiddenAt >= HIDDEN_MS) endSession()
      hiddenAt = null
    }
  }
  win.addEventListener('pointerdown', alive)
  win.addEventListener('keydown', alive)
  win.addEventListener(SAVER_START, saver)
  doc.addEventListener('visibilitychange', visibility)
  return () => {
    win.removeEventListener('pointerdown', alive)
    win.removeEventListener('keydown', alive)
    win.removeEventListener(SAVER_START, saver)
    doc.removeEventListener('visibilitychange', visibility)
    endSession()
  }
}
