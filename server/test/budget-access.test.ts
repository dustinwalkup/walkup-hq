// The Budget access decision (budget/guard.ts budgetAccess), pure: test plan 5.2 "AC". One
// table-driven test, so a new caller kind can't be skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { budgetAccess, type AccessInput } from '../src/budget/guard.ts';
import type { ResolvedKey } from '../src/auth.ts';
import type { BudgetAccess } from '../src/budget/types.ts';

const admin = { name: 'ADMIN_API_KEY', scope: 'admin', kind: 'api' } as ResolvedKey; // no id: the env's setup key
const key = (o: Partial<ResolvedKey>): ResolvedKey => ({ id: 'k1', name: 'key', scope: 'admin', kind: 'session', owner: null, deviceKind: null, ...o });

type Row = { id: string; caller: string; input: AccessInput; expect: BudgetAccess; hint?: boolean };
const rows: Row[] = [
  { id: 'AC-01', caller: 'ADMIN_API_KEY', input: { key: admin, connectedApp: false, ownerIsGrownUp: false }, expect: 'direct' },
  { id: 'AC-02', caller: 'full-access sign-in, owner Alex', input: { key: key({ owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true }, expect: 'direct' },
  { id: 'AC-03', caller: 'full-access sign-in, no owner', input: { key: key({}), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required', hint: true },
  { id: 'AC-04', caller: 'full-access sign-in, shared owner', input: { key: key({ owner: 'shared' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required', hint: true },
  { id: 'AC-05', caller: 'full-access sign-in, owner Leo (a kid)', input: { key: key({ owner: 'leo' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required' },
  { id: 'AC-06', caller: 'full-access sign-in, grown-up owner removed', input: { key: key({ owner: 'gone' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required' },
  { id: 'AC-07', caller: 'automation key, no owner', input: { key: key({ kind: 'api' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-07b', caller: 'automation key, owner is a kid', input: { key: key({ kind: 'api', owner: 'leo' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-07c', caller: 'automation key, shared owner', input: { key: key({ kind: 'api', owner: 'shared' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-08', caller: 'automation key owned by Alex', input: { key: key({ kind: 'api', owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true }, expect: 'direct' },
  { id: 'AC-09a', caller: 'wall, shared', input: { key: key({ scope: 'display', deviceKind: 'wall', owner: 'shared' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required' },
  { id: 'AC-09b', caller: 'wall, no owner', input: { key: key({ scope: 'display', deviceKind: 'wall' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required' },
  { id: 'AC-09c', caller: 'wall owned by Alex', input: { key: key({ scope: 'display', deviceKind: 'wall', owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true }, expect: 'session-required' },
  { id: 'AC-09d', caller: 'older wall with no kind, shared', input: { key: key({ scope: 'display', owner: 'shared' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required' },
  { id: 'AC-09e', caller: 'older wall with no kind or owner', input: { key: key({ scope: 'display' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required' },
  { id: 'AC-10', caller: "grown-up's everyday device, owner Alex", input: { key: key({ scope: 'display', deviceKind: 'grownup', owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true }, expect: 'denied' },
  { id: 'AC-10b', caller: 'display with no kind, owned by Alex', input: { key: key({ scope: 'display', owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true }, expect: 'denied' },
  { id: 'AC-11a', caller: "kid's tablet", input: { key: key({ scope: 'display', deviceKind: 'kid', owner: 'leo' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-11b', caller: 'widgets key, owner Alex', input: { key: key({ scope: 'display', deviceKind: 'widgets', owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true }, expect: 'denied' },
  { id: 'AC-11c', caller: 'widgets key, shared', input: { key: key({ scope: 'display', deviceKind: 'widgets', owner: 'shared' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-12a', caller: 'connected app (OAuth)', input: { key: key({ kind: 'oauth', owner: 'alex' }), connectedApp: true, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-12b', caller: 'MCP call with the setup key', input: { key: admin, connectedApp: true, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-12c', caller: "Kinwall's own app, owner Alex", input: { key: key({ kind: 'oauth', owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true }, expect: 'direct' },
  { id: 'AC-12d', caller: "Kinwall's own app, no owner", input: { key: key({ kind: 'oauth' }), connectedApp: false, ownerIsGrownUp: false }, expect: 'session-required', hint: true },
  { id: 'AC-13a', caller: 'media token', input: { key: key({ media: true, owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true }, expect: 'denied' },
  { id: 'AC-13b', caller: 'media token of the setup key', input: { key: { ...admin, media: true }, connectedApp: false, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-13c', caller: 'photo download link (no id, not the setup key)', input: { key: { name: 'Photo download link', scope: 'admin', kind: 'api' }, connectedApp: false, ownerIsGrownUp: false }, expect: 'denied' },
  { id: 'AC-14', caller: 'nobody', input: { key: null, connectedApp: false, ownerIsGrownUp: false }, expect: 'denied' },
];

test('budgetAccess: every row of the authorization matrix', () => {
  for (const r of rows) {
    const got = budgetAccess(r.input);
    assert.equal(got.access, r.expect, `${r.id} ${r.caller}`);
    assert.equal(got.setOwnerHint, r.hint ?? false, `${r.id} ${r.caller}: the "set whose device" hint`);
  }
});

test('budgetAccess: a grown-up owner alone never grants access to a display key', () => {
  for (const deviceKind of ['wall', 'kid', 'grownup', 'widgets'] as const) {
    const got = budgetAccess({ key: key({ scope: 'display', deviceKind, owner: 'alex' }), connectedApp: false, ownerIsGrownUp: true });
    assert.notEqual(got.access, 'direct', deviceKind);
  }
});
