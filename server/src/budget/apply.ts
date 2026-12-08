// Applying one page of bank changes (task 9.1; design D9, D10, D19, D20 and "Applying one page"), pure: it
// reads what the importer already loaded and answers with what to write. No database, no sealing, no clock
// and no logging, so it is tested with plain objects. Worked out here, in the design's order:
// 1. a posted row that points at a pending one takes that row over in place (its choices, note and month
//    stay); a single part follows the new amount, several parts stay and the difference needs review;
// 2. anything else new is added, then the merchant rules sort it (rows nobody sorted only);
// 3. `modified` rows are updated, keeping every choice;
// 4. `removed`: a pending row becomes a hidden tombstone, a posted row is deleted;
// 5. transfers and card payments are matched (transfers.ts), the only place the importer sets `excluded`
//    without a rule;
// 6. a row before the start month is never stored (and one that moves there is deleted);
// 7. every update says which version it read; the importer skips a row a person changed meanwhile.
// Applying the same page twice gives the same rows. Amounts are cents in Plaid's sign (positive = out).
import { stored } from '../i18n.ts';
import { classifyByRules, type Rule } from './classify.ts';
import { budgetMonthOf, compareMonths } from './math.ts';
import type { PlaidTransaction } from './plaid.ts';
import { hintFromCategory, looksLikeTransfer, matchTransfers, type Hint, type LinkKind, type TransferRow } from './transfers.ts';
import type { SortedBy, TransactionState } from './types.ts';

/** Plaid's dollars as a float to whole cents; null for a value that isn't a finite number. */
export const centsOf = (amount: unknown): number | null => (typeof amount === 'number' && Number.isFinite(amount) ? Math.round(amount * 100) : null);

export type Part = { categoryId: string; amountCents: number };
/** A stored row as the importer read it. */
export type CtxRow = {
  id: string; accountId: string | null; plaidTransactionId: string | null; plaidConnectionId: string | null; pending: boolean; removedAt: string | null;
  amountCents: number; date: string; authorizedDate: string | null; budgetMonth: string; monthMoved: boolean; pfcPrimary: string | null; pfcDetailed: string | null;
  state: TransactionState; sortedBy: SortedBy | null; ruleId: string | null; hint: Hint | null; needsReview: boolean; linkId: string | null; linkKind: string | null;
  version: number; parts: Part[];
};
/** A bank account of this connection, found by Plaid's account id. */
export type CtxAccount = { plaidAccountId: string; id: string; inBudget: boolean; isCredit: boolean };
/** A stored, posted, unsorted, unlinked row from an earlier page that a new row may be matched with. */
export type PoolRow = TransferRow & { version: number };

export type ApplyInput = {
  page: { added: PlaidTransaction[]; modified: PlaidTransaction[]; removed: { transaction_id: string }[] };
  connectionId: string;
  accounts: CtxAccount[];
  /** Stored rows with a Plaid id the page names (its own ids, pending ids and removed ids). */
  rows: CtxRow[];
  /** Rows with no Plaid id on this connection's accounts (restored from a backup) that a new row may adopt (R15.6). */
  adoptable?: (CtxRow & { detailsMac: string | null })[];
  /** The HMAC of a description, for adopting; only given when there is something to adopt. */
  macOf?: (name: string) => string | undefined;
  pool?: PoolRow[];
  /** The rules that can fire, already opened and in order (classify.ts `activeRules`). */
  rules: Rule[];
  incomeCategoryIds?: ReadonlySet<string>;
  startMonth: string;
  /** ISO time of this run: the tombstone's `removed_at`. */
  now: string;
  newId?: () => string;
  /** Handle `removed` before `added` (a bank may order a page either way; the result must be the same). */
  removedFirst?: boolean;
};

export type NewRow = {
  id: string; plaidTransactionId: string; plaidConnectionId: string; accountId: string; pending: boolean; amountCents: number; date: string; authorizedDate: string | null;
  budgetMonth: string; name: string; merchant: string | null; pfcPrimary: string | null; pfcDetailed: string | null;
  state: TransactionState; sortedBy: SortedBy | null; ruleId: string | null; hint: Hint | null; linkId: string | null; linkKind: LinkKind | null; parts: Part[];
  /** Matched with a stored row: undone if that row was changed by hand meanwhile. */
  partner: { id: string; linkId: string } | null;
};
export type RowUpdate = {
  id: string; version: number;
  /** Columns to change (snake_case). */
  set: Record<string, string | number | null>;
  /** Set when the words came from the bank again: the importer seals them. */
  words: { name: string; merchant: string | null } | null;
  splits: { follow: number } | { clear: boolean; add: Part[] } | null;
  partner: { id: string; linkId: string } | null;
};
export type Removal = { id: string; kind: 'delete' | 'tombstone'; linkId: string | null };
/** A stored row from an earlier page that a new row was matched with. */
export type ExternalLink = { id: string; version: number; linkId: string; kind: LinkKind };
export type PagePlan = { inserts: NewRow[]; updates: RowUpdate[]; removals: Removal[]; externalLinks: ExternalLink[]; ruleHits: { ruleId: string; count: number }[]; dropped: number };

type W = {
  id: string; isNew: boolean; base: CtxRow | null; touched: boolean; carried: boolean; gone: boolean; ruleHit: string | null; partner: { id: string; linkId: string } | null;
  plaidId: string; accountId: string; pending: boolean; removedAt: string | null; amount: number; date: string; authorizedDate: string | null; budgetMonth: string; monthMoved: boolean;
  pfcPrimary: string | null; pfcDetailed: string | null; state: TransactionState; sortedBy: SortedBy | null; ruleId: string | null; hint: Hint | null; needsReview: boolean;
  linkId: string | null; linkKind: string | null; parts: Part[]; words: { name: string; merchant: string | null } | null;
};

const sum = (parts: Part[]) => parts.reduce((n, p) => n + p.amountCents, 0);
const samePart = (a: Part[], b: Part[]) => a.length === b.length && a.every((p, i) => p.categoryId === b[i].categoryId && p.amountCents === b[i].amountCents);

/** The description kept for a bank row: its name, else its merchant. */
export const nameOf = (t: PlaidTransaction): string => (t.name?.trim() || t.merchant_name?.trim() || stored('bank', 'Bank transaction')).slice(0, 200);

/** Works out what one page changes. See the file header for the rules. */
export function applyPage(input: ApplyInput): PagePlan {
  const newId = input.newId ?? (() => crypto.randomUUID());
  const byAccount = new Map(input.accounts.map((a) => [a.plaidAccountId, a]));
  const accountById = new Map(input.accounts.map((a) => [a.id, a]));
  const byPlaid = new Map<string, W>();
  const list: W[] = [];
  const adoptable = [...(input.adoptable ?? [])];
  let dropped = 0;

  const fromCtx = (r: CtxRow): W => ({
    id: r.id, isNew: false, base: r, touched: false, carried: false, gone: false, ruleHit: null, partner: null,
    plaidId: r.plaidTransactionId ?? '', accountId: r.accountId ?? '', pending: r.pending, removedAt: r.removedAt, amount: r.amountCents, date: r.date, authorizedDate: r.authorizedDate,
    budgetMonth: r.budgetMonth, monthMoved: r.monthMoved, pfcPrimary: r.pfcPrimary, pfcDetailed: r.pfcDetailed, state: r.state, sortedBy: r.sortedBy, ruleId: r.ruleId,
    hint: r.hint, needsReview: r.needsReview, linkId: r.linkId, linkKind: r.linkKind, parts: r.parts.map((p) => ({ ...p })), words: null,
  });
  for (const r of input.rows) {
    if (!r.plaidTransactionId) continue;
    const w = fromCtx(r);
    byPlaid.set(r.plaidTransactionId, w);
    list.push(w);
  }

  /** The row's amount changed (D19): one part follows it; several keep their amounts and the difference is for review. */
  const reconcileAmount = (w: W, amount: number) => {
    if (amount === w.amount) return;
    w.amount = amount;
    if (w.state !== 'categorized' || !w.parts.length) return;
    if (w.parts.length === 1) {
      if (amount === 0) { w.parts = []; w.state = 'uncategorized'; w.sortedBy = null; w.ruleId = null; }
      else w.parts = [{ categoryId: w.parts[0].categoryId, amountCents: amount }];
      w.needsReview = false;
    } else w.needsReview = sum(w.parts) !== amount;
  };

  const sortByRules = (w: W) => {
    if (w.state !== 'uncategorized' || w.sortedBy !== null || w.linkId || !w.words || !input.rules.length) return;
    const win = classifyByRules(input.rules, { accountId: w.accountId, name: w.words.name, merchant: w.words.merchant, amountCents: w.amount, state: w.state, sortedBy: w.sortedBy },
      { onlyUncategorized: true, incomeCategoryIds: input.incomeCategoryIds });
    if (!win) return;
    w.state = win.state; w.sortedBy = 'rule'; w.ruleId = win.ruleId; w.ruleHit = win.ruleId; w.hint = null;
    w.parts = win.state === 'categorized' && win.categoryId && w.amount !== 0 ? [{ categoryId: win.categoryId, amountCents: w.amount }] : [];
  };

  /** Takes the bank's version of the row. Returns false when it belongs before the start month (the row is dropped). */
  const take = (w: W, t: PlaidTransaction, amount: number): boolean => {
    w.plaidId = t.transaction_id; w.pending = !!t.pending; w.removedAt = null; w.gone = false; w.touched = true;
    w.date = t.date; w.authorizedDate = t.authorized_date ?? null;
    if (!w.monthMoved) w.budgetMonth = budgetMonthOf(t.authorized_date, t.date);
    w.pfcPrimary = t.personal_finance_category?.primary ?? null; w.pfcDetailed = t.personal_finance_category?.detailed ?? null;
    reconcileAmount(w, amount);
    if (compareMonths(w.budgetMonth, input.startMonth) < 0) { w.gone = true; return false; }
    if (w.state === 'uncategorized' && !w.linkId) w.hint = hintFromCategory(t.personal_finance_category);
    return true;
  };
  const wordsOf = (t: PlaidTransaction) => ({ name: nameOf(t), merchant: t.merchant_name?.trim().slice(0, 200) || null });

  const create = (t: PlaidTransaction, amount: number, accountId: string): void => {
    const w: W = {
      id: newId(), isNew: true, base: null, touched: true, carried: false, gone: false, ruleHit: null, partner: null,
      plaidId: t.transaction_id, accountId, pending: !!t.pending, removedAt: null, amount, date: t.date, authorizedDate: t.authorized_date ?? null,
      budgetMonth: budgetMonthOf(t.authorized_date, t.date), monthMoved: false, pfcPrimary: t.personal_finance_category?.primary ?? null, pfcDetailed: t.personal_finance_category?.detailed ?? null,
      state: 'uncategorized', sortedBy: null, ruleId: null, hint: hintFromCategory(t.personal_finance_category), needsReview: false, linkId: null, linkKind: null, parts: [], words: wordsOf(t),
    };
    if (compareMonths(w.budgetMonth, input.startMonth) < 0) { dropped++; return; } // before anything is sealed or stored (D20)
    sortByRules(w);
    byPlaid.set(w.plaidId, w);
    list.push(w);
  };

  const upsert = (t: PlaidTransaction, modified: boolean): void => {
    const acct = byAccount.get(t.account_id);
    const amount = centsOf(t.amount);
    if (!acct || amount === null) { dropped++; return; } // an account that isn't kept (a loan, an investment), or a bad amount
    let w = byPlaid.get(t.transaction_id);
    let fresh = false; // first sight of this row on a different id: carried over or adopted
    const replay = !!w && !modified;
    if (!w && t.pending_transaction_id) {
      const pendingRow = byPlaid.get(t.pending_transaction_id);
      if (pendingRow) { byPlaid.delete(t.pending_transaction_id); byPlaid.set(t.transaction_id, pendingRow); pendingRow.carried = true; w = pendingRow; fresh = true; }
    }
    if (!w && adoptable.length && input.macOf) {
      const mac = input.macOf(wordsOf(t).name);
      const i = mac ? adoptable.findIndex((a) => a.accountId === acct.id && a.date === t.date && a.amountCents === amount && a.detailsMac === mac) : -1;
      if (i >= 0) { w = fromCtx(adoptable.splice(i, 1)[0]); w.carried = true; byPlaid.set(t.transaction_id, w); list.push(w); fresh = true; }
    }
    if (!w) {
      // Rows of an account that isn't in the budget are kept only to match transfers with: nothing else of theirs is stored.
      if (!acct.inBudget && !hintFromCategory(t.personal_finance_category)) { dropped++; return; }
      create(t, amount, acct.id);
      return;
    }
    const wasGone = w.gone;
    if (!take(w, t, amount)) { if (w.isNew) byPlaid.delete(t.transaction_id); dropped++; return; }
    if (!replay || wasGone) w.words = wordsOf(t); // a replay of `added` keeps what is stored
    if (fresh) sortByRules(w); // a pending row nobody sorted posts like a new row (6.9)
  };

  const remove = (id: string): void => {
    const w = byPlaid.get(id);
    if (!w || w.gone) return;
    if (w.pending) {
      if (w.isNew) { w.gone = true; byPlaid.delete(id); } else w.removedAt = w.removedAt ?? input.now; // a hidden tombstone (D10)
    } else {
      w.gone = true;
    }
  };

  const steps = {
    added: () => input.page.added.forEach((t) => upsert(t, false)),
    modified: () => input.page.modified.forEach((t) => upsert(t, true)),
    removed: () => input.page.removed.forEach((r) => remove(r.transaction_id)),
  };
  for (const step of input.removedFirst ? (['removed', 'added', 'modified'] as const) : (['added', 'modified', 'removed'] as const)) steps[step]();

  // --- Transfers and card payments (D11) -----------------------------------------------------------
  const asTransfer = (w: W): TransferRow => ({ id: w.id, accountId: w.accountId, isCredit: !!accountById.get(w.accountId)?.isCredit, amountCents: w.amount, date: w.date, hint: w.hint });
  const eligible = list.filter((w) => w.touched && !w.gone && !w.removedAt && !w.pending && w.state === 'uncategorized' && w.sortedBy === null && !w.linkId);
  const pageIds = new Set(list.map((w) => w.id));
  const external = new Map((input.pool ?? []).filter((p) => !pageIds.has(p.id)).map((p) => [p.id, p]));
  const candidates = eligible.filter((w) => looksLikeTransfer(asTransfer(w))).map(asTransfer);
  const pool = [...eligible.map(asTransfer), ...external.values()];
  const byId = new Map(list.map((w) => [w.id, w]));
  const externalLinks: ExternalLink[] = [];
  if (candidates.length && pool.length > 1) {
    for (const m of matchTransfers(candidates, pool)) {
      const linkId = newId();
      const ends = [m.a, m.b].map((id) => ({ id, w: byId.get(id) ?? null, ext: external.get(id) ?? null }));
      for (const [i, e] of ends.entries()) {
        const other = ends[1 - i];
        if (e.w) {
          Object.assign(e.w, { state: 'excluded', sortedBy: 'transfer', linkId, linkKind: m.kind, ruleId: null, parts: [], needsReview: false });
          e.w.hint = e.w.hint ?? m.kind;
          if (other.ext) e.w.partner = { id: other.id, linkId };
        } else if (e.ext) externalLinks.push({ id: e.id, version: e.ext.version, linkId, kind: m.kind });
      }
    }
  }

  // --- The plan ------------------------------------------------------------------------------------
  const plan: PagePlan = { inserts: [], updates: [], removals: [], externalLinks, ruleHits: [], dropped };
  const hits = new Map<string, number>();
  for (const w of list) {
    if (w.isNew) {
      if (w.gone) continue;
      if (w.ruleHit) hits.set(w.ruleHit, (hits.get(w.ruleHit) ?? 0) + 1);
      plan.inserts.push({
        id: w.id, plaidTransactionId: w.plaidId, plaidConnectionId: input.connectionId, accountId: w.accountId, pending: w.pending, amountCents: w.amount, date: w.date, authorizedDate: w.authorizedDate,
        budgetMonth: w.budgetMonth, name: w.words!.name, merchant: w.words!.merchant, pfcPrimary: w.pfcPrimary, pfcDetailed: w.pfcDetailed, state: w.state, sortedBy: w.sortedBy, ruleId: w.ruleId,
        hint: w.hint, linkId: w.linkId, linkKind: (w.linkKind as LinkKind | null), parts: w.parts, partner: w.partner,
      });
      continue;
    }
    const b = w.base!;
    if (w.gone) { plan.removals.push({ id: w.id, kind: 'delete', linkId: b.linkId }); continue; }
    if (w.removedAt && !b.removedAt) { plan.removals.push({ id: w.id, kind: 'tombstone', linkId: null }); continue; }
    if (w.ruleHit) hits.set(w.ruleHit, (hits.get(w.ruleHit) ?? 0) + 1);
    const set: RowUpdate['set'] = {};
    const diff = (col: string, was: string | number | boolean | null, now: string | number | boolean | null) => { if (was !== now) set[col] = typeof now === 'boolean' ? (now ? 1 : 0) : now; };
    diff('plaid_transaction_id', b.plaidTransactionId, w.plaidId);
    diff('plaid_connection_id', b.plaidConnectionId, b.plaidConnectionId ?? input.connectionId);
    if (b.accountId !== w.accountId && w.accountId) set.account_id = w.accountId;
    diff('pending', b.pending, w.pending); diff('removed_at', b.removedAt, w.removedAt); diff('amount_cents', b.amountCents, w.amount); diff('date', b.date, w.date);
    diff('authorized_date', b.authorizedDate, w.authorizedDate); diff('budget_month', b.budgetMonth, w.budgetMonth); diff('pfc_primary', b.pfcPrimary, w.pfcPrimary); diff('pfc_detailed', b.pfcDetailed, w.pfcDetailed);
    diff('state', b.state, w.state); diff('sorted_by', b.sortedBy, w.sortedBy); diff('rule_id', b.ruleId, w.ruleId); diff('hint', b.hint, w.hint); diff('needs_review', b.needsReview, w.needsReview);
    diff('link_id', b.linkId, w.linkId); diff('link_kind', b.linkKind, w.linkKind);
    let splits: RowUpdate['splits'] = null;
    if (!samePart(b.parts, w.parts)) {
      splits = b.parts.length === 1 && w.parts.length === 1 && b.parts[0].categoryId === w.parts[0].categoryId
        ? { follow: w.parts[0].amountCents }
        : { clear: b.parts.length > 0, add: w.parts };
    }
    if (!Object.keys(set).length && !splits && !w.words) continue;
    plan.updates.push({ id: w.id, version: b.version, set, words: w.words, splits, partner: w.partner });
  }
  plan.ruleHits = [...hits].map(([ruleId, count]) => ({ ruleId, count }));
  plan.dropped = dropped;
  return plan;
}
