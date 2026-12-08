// Matching transfers and card payments (task 9.2; design D11, R12.2 to R12.8), pure: no database, no
// sealing, no logging. A pair is matched only when a hint is on at least one side. A hint is Plaid's
// transfer or card payment category, or money arriving on a credit card. Two equal and opposite amounts
// with no hint are never matched. Only the importer sets `excluded` this way, and only for a matched pair.
import type { PlaidTransaction } from './plaid.ts';

/** How far apart the two sides may be (R12.3). */
export const MATCH_DAYS = 5;

export type LinkKind = 'transfer' | 'card_payment';
/** The `hint` column: what Plaid's category suggests. Shown as "Looks like a transfer or card payment". */
export type Hint = LinkKind;

/** A posted, unsorted, unlinked row that may be matched. Amounts are Plaid's sign: positive = money out. */
export type TransferRow = {
  id: string;
  accountId: string;
  /** Credit card account: money arriving on it counts as a hint, and a pair with it is a card payment. */
  isCredit: boolean;
  amountCents: number;
  /** YYYY-MM-DD */
  date: string;
  /** The stored hint (Plaid's category), if any. */
  hint: Hint | null;
};
export type TransferMatch = { a: string; b: string; kind: LinkKind };

/** The hint Plaid's category gives (not the credit-card-arrival hint, which depends on the account). Check
 * deposits are income-like, not transfers, so they give none. */
export function hintFromCategory(pfc: PlaidTransaction['personal_finance_category'] | undefined | null): Hint | null {
  const detailed = pfc?.detailed ?? '';
  const primary = pfc?.primary ?? '';
  if (detailed === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT') return 'card_payment';
  if (detailed === 'TRANSFER_IN_DEPOSIT') return null;
  if (primary === 'TRANSFER_IN' || primary === 'TRANSFER_OUT') return 'transfer';
  return null;
}

/** Whether a row looks like a transfer or card payment: a stored hint, or money arriving on a credit card. */
export const looksLikeTransfer = (r: Pick<TransferRow, 'hint' | 'isCredit' | 'amountCents'>): boolean => !!r.hint || (r.isCredit && r.amountCents < 0);

/** Whole days between two YYYY-MM-DD days, by string parts (never through the local timezone). */
export function daysBetween(a: string, b: string): number {
  const ms = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
  return Math.round((ms(b) - ms(a)) / 86_400_000);
}

/** Pairs up transfers. `candidates` are the rows the page brought (they start a match); `pool` is every row a
 * counterpart may be: the page's own rows and unsorted rows from earlier pages. The counterpart has the
 * opposite amount, another account, a date within 5 days and a hint on at least one side; the nearest date
 * wins, then the lowest id. A row is in at most one pair. Candidates are tried by date, then id, so the
 * answer doesn't depend on the order the bank listed them in. */
export function matchTransfers(candidates: TransferRow[], pool: TransferRow[]): TransferMatch[] {
  const taken = new Set<string>();
  const out: TransferMatch[] = [];
  const ordered = [...candidates].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  for (const c of ordered) {
    if (taken.has(c.id)) continue;
    let best: { row: TransferRow; days: number } | null = null;
    for (const p of pool) {
      if (p.id === c.id || taken.has(p.id) || p.accountId === c.accountId || p.amountCents !== -c.amountCents || c.amountCents === 0) continue;
      const days = Math.abs(daysBetween(c.date, p.date));
      if (days > MATCH_DAYS) continue;
      if (!looksLikeTransfer(c) && !looksLikeTransfer(p)) continue;
      if (!best || days < best.days || (days === best.days && p.id < best.row.id)) best = { row: p, days };
    }
    if (!best) continue;
    taken.add(c.id);
    taken.add(best.row.id);
    const card = c.isCredit || best.row.isCredit || c.hint === 'card_payment' || best.row.hint === 'card_payment';
    out.push({ a: c.id, b: best.row.id, kind: card ? 'card_payment' : 'transfer' });
  }
  return out;
}
