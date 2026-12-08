import { test, mock, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { endSession, HIDDEN_MS, onSessionChange, SAVER_START, sessionOpen, sessionToken, startSession, touchSession, watchSession } from '../src/budget-session.ts'

const MIN = 60 * 1000
afterEach(() => { endSession(); mock.timers.reset() })
const clock = () => mock.timers.enable({ apis: ['setTimeout', 'Date'] })

test('WS-01: a tap at 4:59 keeps the session open', () => {
  clock()
  startSession('tok')
  mock.timers.tick(4 * MIN + 59_000)
  assert.equal(sessionOpen(), true)
  touchSession()
  mock.timers.tick(4 * MIN + 59_000)
  assert.equal(sessionToken(), 'tok')
})

test('WS-02: five minutes without a tap locks, and the token is gone', () => {
  clock()
  const seen: boolean[] = []
  const off = onSessionChange(open => seen.push(open))
  startSession('tok')
  mock.timers.tick(5 * MIN)
  assert.equal(sessionToken(), null)
  assert.deepEqual(seen, [true, false])
  off()
})

test('WS-03: taps every minute still end at 30 minutes in total', () => {
  clock()
  startSession('tok')
  for (let i = 0; i < 29; i++) { mock.timers.tick(MIN); touchSession() }
  assert.equal(sessionOpen(), true)
  mock.timers.tick(MIN)
  assert.equal(sessionOpen(), false)
})

test('the server answer sets the timings', () => {
  clock()
  startSession('tok', { idleSeconds: 60, maxSeconds: 120 })
  mock.timers.tick(60_000)
  assert.equal(sessionOpen(), false)
})

test('ending twice, or touching with nothing open, does nothing', () => {
  const seen: boolean[] = []
  const off = onSessionChange(open => seen.push(open))
  touchSession(); endSession(); endSession()
  assert.deepEqual(seen, [])
  off()
})

function fakeEnv(visibility = 'visible') {
  const handlers = new Map<string, Set<() => void>>()
  const target = {
    addEventListener: (type: string, h: () => void) => { (handlers.get(type) ?? handlers.set(type, new Set()).get(type)!).add(h) },
    removeEventListener: (type: string, h: () => void) => { handlers.get(type)?.delete(h) },
  }
  const doc = Object.assign({ ...target }, { visibilityState: visibility })
  const fire = (type: string) => handlers.get(type)?.forEach(h => h())
  return { env: { win: target, doc }, doc, fire, count: () => [...handlers.values()].reduce((n, s) => n + s.size, 0) }
}

test('WS-04: the screensaver starting, and leaving the screen, lock at once', () => {
  clock()
  const a = fakeEnv()
  const stop = watchSession(a.env)
  startSession('tok')
  a.fire(SAVER_START)
  assert.equal(sessionOpen(), false)
  startSession('tok2')
  stop()
  assert.equal(sessionOpen(), false)
  assert.equal(a.count(), 0, 'every listener is removed')
})

test('taps and keys keep the session alive while watching', () => {
  clock()
  const a = fakeEnv()
  const stop = watchSession(a.env)
  startSession('tok')
  mock.timers.tick(4 * MIN)
  a.fire('pointerdown')
  mock.timers.tick(4 * MIN)
  a.fire('keydown')
  mock.timers.tick(4 * MIN)
  assert.equal(sessionOpen(), true)
  stop()
})

test('WS-05: hidden for five minutes locks; coming back sooner does not', () => {
  clock()
  const a = fakeEnv()
  const stop = watchSession(a.env)
  startSession('tok', { idleSeconds: 3600, maxSeconds: 7200 })
  a.doc.visibilityState = 'hidden'; a.fire('visibilitychange')
  mock.timers.tick(HIDDEN_MS - 1000)
  a.doc.visibilityState = 'visible'; a.fire('visibilitychange')
  assert.equal(sessionOpen(), true)
  a.doc.visibilityState = 'hidden'; a.fire('visibilitychange')
  mock.timers.tick(HIDDEN_MS)
  assert.equal(sessionOpen(), false)
  stop()
})

test('a late timer in a hidden tab is caught by the clock when the page returns', () => {
  clock()
  const a = fakeEnv()
  const stop = watchSession(a.env)
  startSession('tok', { idleSeconds: 3600, maxSeconds: 7200 })
  a.doc.visibilityState = 'hidden'; a.fire('visibilitychange')
  mock.timers.tick(HIDDEN_MS - 10) // the hidden timer has not fired yet
  mock.timers.reset()
  mock.timers.enable({ apis: ['Date'], now: HIDDEN_MS + 10 }) // the clock moved on while timers were held back
  a.doc.visibilityState = 'visible'; a.fire('visibilitychange')
  assert.equal(sessionOpen(), false)
  stop()
})

test('WS-06: the token is never written to storage or cookies', () => {
  const src = readFileSync(new URL('../src/budget-session.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, ''), /localStorage|sessionStorage|indexedDB|document\.cookie/)
})

test('the screensaver event name matches Screensaver.tsx', () => {
  const src = readFileSync(new URL('../src/Screensaver.tsx', import.meta.url), 'utf8')
  assert.match(src, new RegExp(`SAVER_START_EVENT = '${SAVER_START}'`))
})
