// Sealing Budget text at rest (design D6, R18.2-18.3). Descriptions, merchant names, notes, rule
// patterns and the bank access token are stored only as 'enc:v1:<iv>:<ciphertext>': the same
// AES-256-GCM format and the same family ENCRYPTION_KEY as crypto.ts' seal()/unseal(), so
// crypto.ts can open anything sealed here. The difference is speed: the AES key is imported once
// per isolate (importing per call would eat the 10 ms CPU budget of an import page, D7).
// Every value is bound to its row and column by AAD ('budget:<table>:<id>:<column>').
// Sealing without ENCRYPTION_KEY throws, so a caller stores nothing (R18.3). openText refuses
// plaintext: Budget keeps no unsealed text, so a plain value in a sealed column is a bug.
import { EncryptionKeyMissingError, isSealed, type EncryptionEnv } from '../crypto.ts';

const PREFIX = 'enc:v1:';
const enc = new TextEncoder();

/** A stored value that should be sealed isn't. An internal error, never shown to people. */
export class UnsealedTextError extends Error {
  constructor() {
    super('budget_text_not_sealed'); // a code for logs, not copy for people
    this.name = 'UnsealedTextError';
  }
}

type Keys = { aes: Promise<CryptoKey>; mac: Promise<CryptoKey> };
let cached: { secret: string; keys: Keys } | null = null;

function b64(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function keysFor(env: EncryptionEnv): Keys {
  const secret = env.ENCRYPTION_KEY;
  if (!secret) throw new EncryptionKeyMissingError();
  if (cached?.secret === secret) return cached.keys;
  const raw = unb64(secret) as BufferSource;
  const aes = crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  // The MAC key is derived (HKDF) for this one purpose, so it is never the encryption key itself.
  const mac = crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']).then((base) =>
    crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: enc.encode('budget:text-mac') }, base, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']));
  const keys = { aes, mac };
  cached = { secret, keys };
  // A bad key must not stay cached as a rejected promise.
  const forget = () => { if (cached?.keys === keys) cached = null; };
  aes.catch(forget); mac.catch(forget);
  return keys;
}

/** The AAD for a sealed column: binds the value to its table, row and column. */
export const budgetAad = (table: string, id: string, column: string) => `budget:${table}:${id}:${column}`;

export async function sealText(env: EncryptionEnv, plaintext: string, aad: string): Promise<string> {
  const key = await keysFor(env).aes;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(plaintext));
  return `${PREFIX}${b64(iv)}:${b64(new Uint8Array(ct))}`;
}

/** Opens a sealed value. Throws for a value that is not sealed, the wrong AAD, the wrong key or
 * tampering, so a caller never mistakes a failure for empty text and writes over it. */
export async function openText(env: EncryptionEnv, value: string, aad: string): Promise<string> {
  if (!isSealed(value)) throw new UnsealedTextError();
  const key = await keysFor(env).aes;
  const [iv, ct] = value.slice(PREFIX.length).split(':');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) as BufferSource, additionalData: enc.encode(aad) }, key, unb64(ct) as BufferSource);
  return new TextDecoder().decode(pt);
}

/** Lower case, trimmed, runs of whitespace collapsed to one space. */
export const normalizeText = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** A stable HMAC (base64url) of the normalized text, for de-duplication without keeping the text
 * readable. Same text up to case and spacing gives the same value; another key gives another one. */
export async function textMac(env: EncryptionEnv, text: string): Promise<string> {
  const key = await keysFor(env).mac;
  const mac = b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(normalizeText(text)))));
  return mac.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
