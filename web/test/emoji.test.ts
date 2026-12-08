// node --test test/ (npm test). Member avatars: the initials offered from a person's name.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialsOf, isValidAvatar } from '../src/emoji.ts'

test('initialsOf: the first letter, capitalized', () => {
  assert.deepEqual(initialsOf('maya'), ['M'])
  assert.deepEqual(initialsOf('  Leo '), ['L'])
})

test('initialsOf: two words also offer first and last initials', () => {
  assert.deepEqual(initialsOf('Alex Rivera'), ['A', 'AR'])
  assert.deepEqual(initialsOf('sam j. lee'), ['S', 'SL'])
})

test('initialsOf: only initials an avatar can be', () => {
  assert.deepEqual(initialsOf(''), [])
  assert.deepEqual(initialsOf('🦊 Fox'), ['F'], 'skips words that do not start with a letter')
  assert.deepEqual(initialsOf('Émile'), [], 'avatars allow A–Z initials only')
  for (const i of initialsOf('Alex Rivera')) assert.ok(isValidAvatar(i))
})
