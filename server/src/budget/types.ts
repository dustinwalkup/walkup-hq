// Budget types and zod schemas (design, "Data models" and "API"). Row types match the columns in
// migrations/9001_budget.sql (snake_case, as read from the database). The zod schemas are the
// API's requests and responses (camelCase). Amounts are integer cents in Plaid's sign: positive =
// money out. The API never returns sealed text, access tokens, or the Plaid secret.
import { z } from '@hono/zod-openapi';

// --- Shared values -------------------------------------------------------------------------------

export const BUDGET_ACCESS = ['direct', 'session-required', 'denied'] as const;
export type BudgetAccess = (typeof BUDGET_ACCESS)[number];
export const BudgetAccessSchema = z.enum(BUDGET_ACCESS).openapi('BudgetAccess');

export const MAX_PLAN_CENTS = 1_000_000_000; // $10,000,000, the same bound as the CHECK in the migration

export const CentsSchema = z.number().int();
export const MonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).describe('YYYY-MM');
export const DaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD in the family timezone');
const Id = z.string().min(1);
const Name = z.string().trim().min(1).max(80);
const Version = z.number().int().min(1);

export const GROUP_KINDS = ['income', 'spending'] as const;
export const TRANSACTION_STATES = ['uncategorized', 'categorized', 'excluded'] as const;
export const SORTED_BY = ['person', 'rule', 'transfer', 'carried'] as const;
export const TRANSACTION_SOURCES = ['plaid', 'manual'] as const;
export const RULE_FIELDS = ['merchant', 'description'] as const;
export const RULE_MATCHES = ['is', 'contains'] as const;
export const RULE_OUTCOMES = ['category', 'excluded'] as const;
export const CONNECTION_ENVS = ['sandbox', 'production'] as const;
export const LINK_STATUSES = ['waiting', 'finished', 'exited', 'needs_match'] as const;
export const SESSION_METHODS = ['passkey', 'pin'] as const;

export type GroupKind = (typeof GROUP_KINDS)[number];
export type TransactionState = (typeof TRANSACTION_STATES)[number];
export type SortedBy = (typeof SORTED_BY)[number];
export type RuleField = (typeof RULE_FIELDS)[number];
export type RuleMatch = (typeof RULE_MATCHES)[number];
export type RuleOutcome = (typeof RULE_OUTCOMES)[number];

// --- Database rows (columns of 9001_budget.sql) --------------------------------------------------

type Audit = { created_at: string; updated_at: string; updated_by: string | null };
export type GroupRow = { id: string; name: string; kind: GroupKind; sort: number; archived: 0 | 1; version: number } & Audit;
export type CategoryRow = { id: string; group_id: string; name: string; emoji: string | null; sort: number; archived: 0 | 1; version: number } & Audit;
export type MonthRow = { month: string; started: 'copied' | 'zero'; created_at: string };
export type PlanRow = { month: string; category_id: string; planned_cents: number; version: number; updated_at: string; updated_by: string | null };
export type ConnectionRow = {
  id: string; env: (typeof CONNECTION_ENVS)[number]; plaid_item_id: string; institution_id: string | null; institution_name: string;
  /** Sealed; NULL once disconnected. Never sent to a client. */
  access_token: string | null;
  cursor: string | null; update_start_cursor: string | null; status: string; status_code: string | null; expires_soon: 0 | 1; failures: number;
  next_sync_at: string | null; claimed_until: string | null; last_synced_at: string | null; last_refresh_at: string | null; first_import_done: 0 | 1;
  created_by: string | null; created_at: string; updated_at: string;
};
export type AccountRow = {
  id: string; connection_id: string | null; plaid_account_id: string | null; institution_name: string | null; name: string; mask: string | null;
  type: string | null; subtype: string | null; in_budget: 0 | 1; balance_cents: number | null; available_cents: number | null; balance_at: string | null;
  sort: number; version: number;
} & Audit;
export type TransactionRow = {
  id: string; account_id: string | null; source: (typeof TRANSACTION_SOURCES)[number]; plaid_transaction_id: string | null; plaid_connection_id: string | null;
  pending: 0 | 1; removed_at: string | null; amount_cents: number; date: string; authorized_date: string | null; budget_month: string; month_moved: 0 | 1;
  /** Sealed JSON `{ name, merchant }`. */
  details: string | null;
  details_mac: string | null;
  /** Sealed. */
  note: string | null;
  pfc_primary: string | null; pfc_detailed: string | null; state: TransactionState; sorted_by: SortedBy | null; rule_id: string | null;
  link_id: string | null; link_kind: string | null; hint: string | null; needs_review: 0 | 1; version: number; created_by: string | null;
} & Audit;
export type SplitRow = { id: string; transaction_id: string; category_id: string; amount_cents: number };
export type RuleRow = {
  id: string; field: RuleField; match: RuleMatch;
  /** Sealed. */
  pattern: string;
  outcome: RuleOutcome; category_id: string | null; account_id: string | null; sort: number; enabled: 0 | 1; hits: number; last_hit_at: string | null;
  version: number; created_by: string | null;
} & Audit;
export type LinkSessionRow = {
  id: string; key_id: string | null; member_id: string | null; purpose: 'new' | 'update'; connection_id: string | null;
  /** Sealed. */
  link_token: string | null;
  status: (typeof LINK_STATUSES)[number];
  /** Sealed JSON of the proposed account matches. */
  result: string | null;
  expires_at: string; created_at: string;
};
export type SessionRow = { id: string; token_hash: string; key_id: string; member_id: string | null; method: (typeof SESSION_METHODS)[number]; created_at: string; last_used_at: string; ended_at: string | null };
export type PlaidKeyRow = { kid: string; jwk: string; expires_at: string | null; fetched_at: string };

// --- Shared error shapes -------------------------------------------------------------------------

/** 401 `locked`: the Budget session is missing or expired; the screen clears itself (R2A.8). */
export const BudgetLockedSchema = z.object({ error: z.string(), locked: z.literal(true) }).openapi('BudgetLocked');
/** 409: someone saved first. Carries the row as it is now and who changed it (R2.9). */
export const BudgetConflictSchema = z.object({ error: z.string(), current: z.record(z.string(), z.unknown()).nullable(), changedBy: z.string().nullable() }).openapi('BudgetConflict');
export type BudgetLocked = z.infer<typeof BudgetLockedSchema>;
export type BudgetConflict = z.infer<typeof BudgetConflictSchema>;

// --- Access, session and settings ----------------------------------------------------------------

export const BudgetAccessResponseSchema = z.object({ access: BudgetAccessSchema, pinSet: z.boolean(), passkeys: z.boolean(), enabled: z.boolean() }).openapi('BudgetAccessResponse');
export const SessionPinInputSchema = z.object({ pin: z.string().min(4).max(12) }).openapi('BudgetSessionPinInput');
export const SessionResponseSchema = z.object({ token: z.string(), idleSeconds: z.number().int(), maxSeconds: z.number().int() }).openapi('BudgetSessionResponse');
export const PinInputSchema = z.object({ pin: z.string().min(4).max(12) }).openapi('BudgetPinInput');
export const BudgetSettingsSchema = z.object({
  startMonth: MonthSchema.nullable(), connectionsUsed: z.number().int(), connectionLimit: z.number().int(), plaidConfigured: z.boolean(),
}).openapi('BudgetSettings');
export const BudgetSettingsPatchSchema = z.object({ startMonth: MonthSchema }).openapi('BudgetSettingsPatch');
export const RevSchema = z.object({ rev: z.number().int() }).openapi('BudgetRev');

// --- Groups and categories -----------------------------------------------------------------------

export const GroupSchema = z.object({ id: Id, name: z.string(), kind: z.enum(GROUP_KINDS), sort: z.number().int(), archived: z.boolean(), version: Version }).openapi('BudgetGroup');
export const GroupInputSchema = z.object({ name: Name, kind: z.enum(GROUP_KINDS) }).openapi('BudgetGroupInput');
export const GroupPatchSchema = z.object({ name: Name.optional(), sort: z.number().int().optional(), archived: z.boolean().optional(), version: Version }).openapi('BudgetGroupPatch');
export const CategorySchema = z.object({ id: Id, groupId: Id, name: z.string(), emoji: z.string().nullable(), sort: z.number().int(), archived: z.boolean(), version: Version }).openapi('BudgetCategory');
export const CategoryInputSchema = z.object({ groupId: Id, name: Name, emoji: z.string().max(16).nullable().optional() }).openapi('BudgetCategoryInput');
export const CategoryPatchSchema = z.object({
  name: Name.optional(), emoji: z.string().max(16).nullable().optional(), groupId: Id.optional(), sort: z.number().int().optional(), archived: z.boolean().optional(), version: Version,
}).openapi('BudgetCategoryPatch');
export const GroupsResponseSchema = z.object({ groups: z.array(GroupSchema), categories: z.array(CategorySchema) }).openapi('BudgetGroupsResponse');
export const SetupInputSchema = z.object({ starter: z.boolean() }).openapi('BudgetSetupInput');
/** A removed group or category is deleted, or archived instead when it has history (R7.4, R7.5). */
export const DeleteResultSchema = z.object({ result: z.enum(['deleted', 'archived']) }).openapi('BudgetDeleteResult');

// --- Months and plans ----------------------------------------------------------------------------

/** `version` is the plan's version from the month view (`planVersion`); leave it out when the category has no plan row yet. */
export const PlanInputSchema = z.object({ plannedCents: CentsSchema.min(0).max(MAX_PLAN_CENTS), version: Version.optional() }).openapi('BudgetPlanInput');
export const MonthStartInputSchema = z.object({ copyFrom: MonthSchema.optional() }).openapi('BudgetMonthStartInput');
const CountAmount = z.object({ count: z.number().int(), cents: CentsSchema });
export const MonthCategorySchema = z.object({
  id: Id, plannedCents: CentsSchema, spentCents: CentsSchema, remainingCents: CentsSchema, pendingCents: CentsSchema, planVersion: Version.nullable(),
});
export const MonthGroupSchema = z.object({
  id: Id, plannedCents: CentsSchema, spentCents: CentsSchema, remainingCents: CentsSchema, pendingCents: CentsSchema, categories: z.array(MonthCategorySchema),
});
export const MonthViewSchema = z.object({
  month: MonthSchema, hasPlan: z.boolean(), groups: z.array(MonthGroupSchema),
  incomePlannedCents: CentsSchema, incomeReceivedCents: CentsSchema, leftToBudgetCents: CentsSchema, pendingCents: CentsSchema,
  toSort: CountAmount, needsReview: CountAmount,
}).openapi('BudgetMonthView');

// --- Transactions --------------------------------------------------------------------------------

export const SplitInputSchema = z.object({ categoryId: Id, amountCents: CentsSchema.refine((n) => n !== 0, 'A part cannot be 0') }).openapi('BudgetSplitInput');
export const SplitSchema = z.object({ id: Id, categoryId: Id, amountCents: CentsSchema }).openapi('BudgetSplit');
/** A transaction as the API returns it: the text is already opened; nothing sealed is exposed. */
export const TransactionRowSchema = z.object({
  id: Id, accountId: z.string().nullable(), source: z.enum(TRANSACTION_SOURCES), pending: z.boolean(), amountCents: CentsSchema, date: DaySchema, budgetMonth: MonthSchema,
  name: z.string(), merchant: z.string().nullable(), note: z.string().nullable(), state: z.enum(TRANSACTION_STATES), sortedBy: z.enum(SORTED_BY).nullable(),
  splits: z.array(SplitSchema), needsReview: z.boolean(), hint: z.string().nullable(), version: Version,
  /** Set while the row is matched with its other side as a "Transfer" or a "Card payment" (Not in budget); `POST /transactions/{id}/unlink` undoes it. */
  linkKind: z.enum(['transfer', 'card_payment']).nullable().optional(),
  /** Member id of who added it by hand ("Added by"); null for bank rows and for a device with no grown-up behind it. */
  createdBy: z.string().nullable(),
}).openapi('BudgetTransaction');
export const TransactionListSchema = z.object({ transactions: z.array(TransactionRowSchema), cursor: z.string().nullable() }).openapi('BudgetTransactionList');
export const TransactionListQuerySchema = z.object({
  month: MonthSchema.optional(), filter: z.enum(['all', 'to-sort', 'needs-review', 'pending', 'not-in-budget']).optional(),
  accountId: z.string().optional(), categoryId: z.string().optional(), q: z.string().max(100).optional(), cursor: z.string().optional(),
});
export const TransactionInputSchema = z.object({
  accountId: z.string().nullable().optional(), date: DaySchema, amountCents: CentsSchema, name: z.string().trim().min(1).max(120), merchant: z.string().max(120).nullable().optional(),
  note: z.string().max(500).nullable().optional(), splits: z.array(SplitInputSchema).max(20).optional(),
}).openapi('BudgetTransactionInput');
export const TransactionPatchSchema = z.object({
  version: Version, splits: z.array(SplitInputSchema).max(20).optional(), state: z.enum(TRANSACTION_STATES).optional(), note: z.string().max(500).nullable().optional(),
  budgetMonth: MonthSchema.optional(), makeRule: z.boolean().optional(),
  // Only for a row added by hand (a bank row answers 403): its date, amount and words.
  date: DaySchema.optional(), amountCents: CentsSchema.optional(), name: z.string().trim().min(1).max(120).optional(), merchant: z.string().max(120).nullable().optional(),
}).openapi('BudgetTransactionPatch');

// --- Rules ---------------------------------------------------------------------------------------

export const RuleSchema = z.object({
  id: Id, field: z.enum(RULE_FIELDS), match: z.enum(RULE_MATCHES), pattern: z.string(), outcome: z.enum(RULE_OUTCOMES), categoryId: z.string().nullable(), accountId: z.string().nullable(),
  sort: z.number().int(), enabled: z.boolean(), hits: z.number().int(), lastHitAt: z.string().nullable(), version: Version,
  /** Turned off because its category was removed: the screen asks for a new one (R11.6). */
  needsCategory: z.boolean(), createdBy: z.string().nullable(),
}).openapi('BudgetRule');
export const RuleInputSchema = z.object({
  field: z.enum(RULE_FIELDS), match: z.enum(RULE_MATCHES), pattern: z.string().trim().min(1).max(120), outcome: z.enum(RULE_OUTCOMES),
  categoryId: z.string().nullable().optional(), accountId: z.string().nullable().optional(),
}).openapi('BudgetRuleInput');
export const RulePatchSchema = RuleInputSchema.partial().extend({ enabled: z.boolean().optional(), version: Version }).openapi('BudgetRulePatch');
export const RuleOrderInputSchema = z.object({ ids: z.array(Id) }).openapi('BudgetRuleOrder');
export const RulePreviewSchema = z.object({ count: z.number().int() }).openapi('BudgetRulePreview');
export const RulesResponseSchema = z.object({ rules: z.array(RuleSchema) }).openapi('BudgetRulesResponse');
export const RuleApplyResultSchema = z.object({ count: z.number().int() }).openapi('BudgetRuleApplyResult');

// --- Bank connections (Release 2) ----------------------------------------------------------------

export const CONNECTION_STATUSES = ['importing', 'ok', 'needs_login', 'revoked', 'trouble', 'disconnected'] as const;
export const AccountSchema = z.object({
  id: Id, connectionId: z.string().nullable(), institutionName: z.string().nullable(), name: z.string(), mask: z.string().nullable(), type: z.string().nullable(), subtype: z.string().nullable(),
  inBudget: z.boolean(), balanceCents: CentsSchema.nullable(), availableCents: CentsSchema.nullable(), balanceAt: z.string().nullable(), version: Version,
}).openapi('BudgetAccount');
export const AccountPatchSchema = z.object({ inBudget: z.boolean().optional(), name: Name.optional(), version: Version }).openapi('BudgetAccountPatch');
/** A connection as the API returns it. The access token is never part of it (R18.1). */
export const ConnectionSchema = z.object({
  id: Id, institutionName: z.string(), status: z.enum(CONNECTION_STATUSES), expiresSoon: z.boolean(), lastSyncedAt: z.string().nullable(), accounts: z.array(AccountSchema),
  /** Member id of the grown-up who connected it ("Added by"); null when that device has no grown-up behind it. */
  createdBy: z.string().nullable(),
  /** When "Refresh" works again for this bank (once per 15 minutes); null when it works now. */
  refreshAvailableAt: z.string().nullable(),
  /** Set while new accounts wait for "Same account as … or a new account" (`POST /connect/{linkId}/match`); nothing is imported until then. */
  matchLinkId: z.string().nullable(),
  /** True for the placeholder a restored backup creates: its accounts are there but no bank is connected yet. The screen says "Disconnected: reconnect to resume importing" (R15.5). */
  restored: z.boolean(),
}).openapi('BudgetConnection');
export const ConnectionsResponseSchema = z.object({ connections: z.array(ConnectionSchema), connectionsUsed: z.number().int(), connectionLimit: z.number().int() }).openapi('BudgetConnectionsResponse');
export const ConnectInputSchema = z.object({ connectionId: z.string().optional() }).openapi('BudgetConnectInput');
export const ConnectResponseSchema = z.object({
  linkId: Id, url: z.string().describe("Plaid's Hosted Link page: open it in the system browser, never in the app's WebView"),
  /** How many bank connections are left, only when 2 or fewer are (R3.11); null otherwise. */
  slotsLeft: z.number().int().nullable(),
}).openapi('BudgetConnectResponse');
export const MatchInputSchema = z.object({ pairs: z.array(z.object({ plaidAccountId: Id, accountId: z.string().nullable() })) }).openapi('BudgetMatchInput');
export const MatchCandidateSchema = z.object({ accountId: Id, name: z.string(), mask: z.string().nullable() }).openapi('BudgetMatchCandidate');
export const MatchAskSchema = z.object({
  plaidAccountId: Id, name: z.string(), mask: z.string().nullable(), type: z.string().nullable(),
  /** "Same account as [name] ••1234": the disconnected accounts it may be; `accountId: null` in a match means "A new account". */
  candidates: z.array(MatchCandidateSchema),
}).openapi('BudgetMatchAsk');
export const CONNECT_OUTCOMES = ['waiting', 'exited', 'finished', 'needs_match', 'duplicate'] as const;
export const CheckResponseSchema = z.object({
  status: z.enum(CONNECT_OUTCOMES),
  /** Plain English for the outcome ("Your bank wasn't connected."); the screen shows its own translation of it. */
  message: z.string().nullable(),
  connectionId: z.string().nullable(),
  /** New accounts that were attached to disconnected ones with the same bank, type and last 4 digits. */
  attached: z.array(MatchCandidateSchema),
  /** The accounts that need a choice, while `status` is `needs_match`. */
  asks: z.array(MatchAskSchema),
}).openapi('BudgetCheckResponse');

export const RefreshResponseSchema = z.object({
  status: z.enum(CONNECTION_STATUSES), lastSyncedAt: z.string().nullable(), lastRefreshAt: z.string(),
  /** The page went through. False when the bank couldn't be reached just now, or another check was already running. */
  checked: z.boolean(),
  /** More is still to come ("Importing…"): the next scheduled run takes it. */
  importing: z.boolean(),
}).openapi('BudgetRefreshResponse');
export const RefreshTooSoonSchema = z.object({ error: z.string(), lastSyncedAt: z.string().nullable(), availableAt: z.string() }).openapi('BudgetRefreshTooSoon');
export const DisconnectQuerySchema = z.object({ deleteTransactions: z.enum(['true', 'false']).optional() });
export const DisconnectResponseSchema = z.object({
  /** Plaid's removal failed: the bank may still list Kinwall as connected (the token is wiped here anyway). */
  removedAtPlaid: z.boolean(), bankMayStillList: z.boolean(), transactionsDeleted: z.boolean(),
  /** Plain English for the screen, e.g. "Disconnected here. [bank] may still list Kinwall as connected."; null when there is nothing to add. */
  message: z.string().nullable(),
}).openapi('BudgetDisconnectResponse');
export const UnlinkResponseSchema = z.object({ transactions: z.array(TransactionRowSchema) }).openapi('BudgetUnlinkResponse');
export const WebhookAckSchema = z.object({ received: z.literal(true) }).openapi('BudgetWebhookAck');

export type MonthView = z.infer<typeof MonthViewSchema>;
export type TransactionDto = z.infer<typeof TransactionRowSchema>;
export type TransactionPatch = z.infer<typeof TransactionPatchSchema>;
export type TransactionInput = z.infer<typeof TransactionInputSchema>;
export type RuleInput = z.infer<typeof RuleInputSchema>;
export type PlanInput = z.infer<typeof PlanInputSchema>;
