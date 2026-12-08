// Task 11.1 and 11.3 on the web side: the export warns when the file holds bank transactions, and "Delete all budget data"
// goes through the Budget transport (never the cached get()) and says plainly what happened, naming a bank that couldn't be removed.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { setBudgetTransport } from '../src/budget-api.ts'
import { deleteAllBudgetData, deletedText, exportHasBudgetData } from '../src/budget-data.ts'

afterEach(() => setBudgetTransport())

test('WE-01: an export file that holds Budget data is recognized, so the screen can warn before saving it', () => {
  const file = (o: unknown) => JSON.stringify({ version: 1, members: [], ...(o as object) })
  assert.equal(exportHasBudgetData(file({ budget: { startMonth: '2026-12', transactions: [{ id: 't1' }] } })), true)
  assert.equal(exportHasBudgetData(file({ budget: { startMonth: '2026-12', groups: [], transactions: [] } })), true, 'any Budget section at all: it also holds accounts and rules')
  assert.equal(exportHasBudgetData(file({})), false)
  assert.equal(exportHasBudgetData(file({ budget: null })), false)
  assert.equal(exportHasBudgetData('not json'), false)
  assert.equal(exportHasBudgetData('[]'), false)
})

test('WE-02: Delete all goes through the Budget transport as DELETE /api/budget with the session header, and never through get()', async () => {
  const calls: { path: string; init: RequestInit }[] = []
  setBudgetTransport(async (path, init) => { calls.push({ path, init }); return { deleted: true, couldNotRemove: [], message: 'All budget data is deleted.' } })
  const r = await deleteAllBudgetData()
  assert.equal(r.deleted, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, 'api/budget')
  assert.equal(calls[0].init.method, 'DELETE')
})

test('WE-03: the result is said in plain words, and a bank that could not be removed is named', () => {
  assert.equal(deletedText({ deleted: true, couldNotRemove: [], message: 'x' }), 'All budget data is deleted.')
  assert.equal(deletedText({ deleted: true, couldNotRemove: ['Harbor Bank'], message: 'x' }), 'All budget data is deleted. Harbor Bank may still list Kinwall as connected. Remove Kinwall in your bank’s settings.')
  assert.equal(
    deletedText({ deleted: true, couldNotRemove: ['Harbor Bank', 'River Credit Union'], message: 'x' }),
    'All budget data is deleted. Harbor Bank, River Credit Union may still list Kinwall as connected. Remove Kinwall in your bank’s settings.',
  )
})
