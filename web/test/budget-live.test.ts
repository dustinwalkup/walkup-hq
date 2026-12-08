import { test, mock, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { REV_POLL_MS, watchRev } from '../src/budget-live.ts'

afterEach(() => mock.timers.reset())
const flush = () => new Promise<void>(r => setImmediate(r))

test('WL-01: the open screen reloads within 20 seconds of a change', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  let rev = 5
  let reloads = 0
  const stop = watchRev(async () => ({ rev }), () => { reloads++ })
  await flush()
  mock.timers.tick(REV_POLL_MS); await flush()
  assert.equal(reloads, 0, 'nothing changed')
  rev = 6
  mock.timers.tick(REV_POLL_MS); await flush()
  assert.equal(reloads, 1)
  mock.timers.tick(REV_POLL_MS); await flush()
  assert.equal(reloads, 1, 'the same number is not a change')
  stop()
})

test('WL-02: stopping ends the polling', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  let asked = 0
  const stop = watchRev(async () => ({ rev: ++asked }), () => {})
  await flush()
  stop()
  const before = asked
  mock.timers.tick(REV_POLL_MS * 3); await flush()
  assert.equal(asked, before)
})

test('an answer that arrives after stopping does nothing', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  let release: (v: { rev: number }) => void = () => {}
  let calls = 0
  let reloads = 0
  const stop = watchRev(() => (++calls === 1 ? Promise.resolve({ rev: 1 }) : new Promise(r => { release = r })), () => { reloads++ })
  await flush()
  mock.timers.tick(REV_POLL_MS); await flush()
  stop()
  release({ rev: 2 }); await flush()
  assert.equal(reloads, 0)
})

test('an error is ignored and the next poll goes on', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  const answers: (number | Error)[] = [1, new Error('offline'), 2]
  let reloads = 0
  const stop = watchRev(async () => { const a = answers.shift()!; if (a instanceof Error) throw a; return { rev: a } }, () => { reloads++ })
  await flush()
  mock.timers.tick(REV_POLL_MS); await flush()
  mock.timers.tick(REV_POLL_MS); await flush()
  assert.equal(reloads, 1)
  stop()
})

test('a slow answer is not asked for twice at once', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  let calls = 0
  const stop = watchRev(() => { calls++; return new Promise(() => {}) }, () => {})
  mock.timers.tick(REV_POLL_MS * 3); await flush()
  assert.equal(calls, 1)
  stop()
})
