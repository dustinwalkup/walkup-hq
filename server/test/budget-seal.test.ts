// EN-01..EN-05 (test plan 5.1): sealing Budget text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unseal, isSealed, EncryptionKeyMissingError } from '../src/crypto.ts';
import { sealText, openText, textMac, budgetAad } from '../src/budget/seal.ts';
import { TEST_ENCRYPTION_KEY } from './budget-helpers.ts';

const env = { ENCRYPTION_KEY: TEST_ENCRYPTION_KEY };
const aad = budgetAad('budget_transactions', 't1', 'details');

test('budgetAad binds table, row and column', () => {
  assert.equal(aad, 'budget:budget_transactions:t1:details');
});

test('EN-01 sealText then openText gives the same text back, including emoji and empty text', async () => {
  for (const text of ['Luigi’s Trattoria 🍝', '', '{"name":"x","merchant":null}']) {
    assert.equal(await openText(env, await sealText(env, text, aad), aad), text);
  }
});

test('EN-02 the sealed value is enc:v1: text that crypto.ts unseal() opens, and never shows the text', async () => {
  const sealed = await sealText(env, 'Luigi’s', aad);
  assert.ok(sealed.startsWith('enc:v1:') && isSealed(sealed));
  assert.ok(!sealed.includes('Luigi'));
  assert.equal(await unseal(env, sealed, aad), 'Luigi’s');
  assert.notEqual(await sealText(env, 'Luigi’s', aad), sealed, 'a fresh IV each time');
});

test('EN-03 another row or column AAD, another key, or tampering fails to open', async () => {
  const sealed = await sealText(env, 'secret', aad);
  await assert.rejects(openText(env, sealed, budgetAad('budget_transactions', 't2', 'details')));
  await assert.rejects(openText(env, sealed, budgetAad('budget_transactions', 't1', 'note')));
  await assert.rejects(openText({ ENCRYPTION_KEY: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=' }, sealed, aad));
  const parts = sealed.split(':');
  parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
  await assert.rejects(openText(env, parts.join(':'), aad));
});

test('openText refuses plaintext, so unsealed text never passes for stored data', async () => {
  await assert.rejects(openText(env, 'plain text', aad), /budget_text_not_sealed/);
});

test('EN-04 without ENCRYPTION_KEY, sealing and opening throw', async () => {
  await assert.rejects(sealText({}, 'x', aad), EncryptionKeyMissingError);
  await assert.rejects(sealText({ ENCRYPTION_KEY: '' }, 'x', aad), EncryptionKeyMissingError);
  const sealed = await sealText(env, 'x', aad);
  await assert.rejects(openText({}, sealed, aad), EncryptionKeyMissingError);
  await assert.rejects(textMac({}, 'x'), EncryptionKeyMissingError);
});

test('EN-05 textMac ignores case and spacing, differs for different text and for different keys', async () => {
  const a = await textMac(env, "LUIGI'S  Trattoria");
  assert.equal(a, await textMac(env, " luigi's trattoria "));
  assert.notEqual(a, await textMac(env, "luigi's pizzeria"));
  assert.notEqual(a, await textMac({ ENCRYPTION_KEY: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=' }, "luigi's trattoria"));
  assert.match(a, /^[A-Za-z0-9_-]+$/);
  assert.ok(!a.includes("luigi"));
});

test('the AES key is imported once per isolate, not once per call', async () => {
  const k = 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI='; // a key no other test uses
  const orig = crypto.subtle.importKey.bind(crypto.subtle);
  let imports = 0;
  (crypto.subtle as any).importKey = (...a: any[]) => { imports++; return (orig as any)(...a); };
  try {
    const e = { ENCRYPTION_KEY: k };
    for (let i = 0; i < 5; i++) await openText(e, await sealText(e, `n${i}`, aad), aad);
    await textMac(e, 'a'); await textMac(e, 'b');
    assert.ok(imports <= 3, `imports: ${imports}`); // one AES key, plus HKDF material and the HMAC key
  } finally { (crypto.subtle as any).importKey = orig; }
});
