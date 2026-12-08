-- Household Finance, "Budget" (fork-only; specs/household-finance/2-design.md, "Data models").
-- Numbered 9xxx so it never collides with upstream's migrations and always runs last (D17).
-- Never edit this file once landed: add 9002_... instead.
-- Ids are TEXT UUIDs, times are ISO strings, months are YYYY-MM, days are YYYY-MM-DD in the
-- family's timezone. Amounts are integer cents in Plaid's sign: positive = money out.
-- Every editable row has a version for optimistic concurrency (D13) and updated_by (a member id).
-- Sealed columns hold 'enc:v1:' text with AAD budget:<table>:<id>:<column>.

CREATE TABLE IF NOT EXISTS budget_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('income', 'spending')),
  sort INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS budget_categories (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES budget_groups(id),
  name TEXT NOT NULL,
  emoji TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
-- No two active categories in a group share a name, ignoring case (R7.6).
CREATE UNIQUE INDEX IF NOT EXISTS idx_budget_categories_active_name ON budget_categories(group_id, lower(name)) WHERE archived = 0;

-- A row means the month has a plan; it tells "no plan yet" from "all zero" (R8.5).
CREATE TABLE IF NOT EXISTS budget_months (
  month TEXT PRIMARY KEY,
  started TEXT NOT NULL CHECK (started IN ('copied', 'zero')),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budget_plans (
  month TEXT NOT NULL,
  category_id TEXT NOT NULL REFERENCES budget_categories(id),
  planned_cents INTEGER NOT NULL DEFAULT 0 CHECK (planned_cents >= 0 AND planned_cents <= 1000000000),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (month, category_id)
);
CREATE INDEX IF NOT EXISTS idx_budget_plans_category ON budget_plans(category_id);

-- access_token is sealed and NULL once disconnected. Never returned by the API (R18.1).
CREATE TABLE IF NOT EXISTS budget_connections (
  id TEXT PRIMARY KEY,
  env TEXT NOT NULL CHECK (env IN ('sandbox', 'production')),
  plaid_item_id TEXT NOT NULL UNIQUE,
  institution_id TEXT,
  institution_name TEXT NOT NULL,
  access_token TEXT,
  cursor TEXT,
  update_start_cursor TEXT,
  status TEXT NOT NULL DEFAULT 'importing',
  status_code TEXT,
  expires_soon INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  next_sync_at TEXT,
  claimed_until TEXT,
  last_synced_at TEXT,
  last_refresh_at TEXT,
  first_import_done INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_budget_connections_next_sync ON budget_connections(next_sync_at);

-- connection_id NULL means disconnected or restored from a backup (R4.6, R15.5).
CREATE TABLE IF NOT EXISTS budget_accounts (
  id TEXT PRIMARY KEY,
  connection_id TEXT REFERENCES budget_connections(id) ON DELETE SET NULL,
  plaid_account_id TEXT UNIQUE,
  institution_name TEXT,
  name TEXT NOT NULL,
  mask TEXT,
  type TEXT,
  subtype TEXT,
  in_budget INTEGER NOT NULL DEFAULT 1,
  balance_cents INTEGER,
  available_cents INTEGER,
  balance_at TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_budget_accounts_connection ON budget_accounts(connection_id);

-- pattern is sealed. A rule is disabled when its category is archived (R11.6).
CREATE TABLE IF NOT EXISTS budget_rules (
  id TEXT PRIMARY KEY,
  field TEXT NOT NULL CHECK (field IN ('merchant', 'description')),
  match TEXT NOT NULL CHECK (match IN ('is', 'contains')),
  pattern TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('category', 'excluded')),
  category_id TEXT REFERENCES budget_categories(id) ON DELETE SET NULL,
  account_id TEXT REFERENCES budget_accounts(id) ON DELETE SET NULL,
  sort INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);

-- account_id NULL means entered by hand. details (sealed JSON {name, merchant}) and note (sealed)
-- are the only descriptive text; details_mac is an HMAC for de-duplication. Pending rows count
-- zero in every total (design, "Month view accounting").
CREATE TABLE IF NOT EXISTS budget_transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT REFERENCES budget_accounts(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('plaid', 'manual')),
  plaid_transaction_id TEXT UNIQUE,
  plaid_connection_id TEXT,
  pending INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  amount_cents INTEGER NOT NULL,
  date TEXT NOT NULL,
  authorized_date TEXT,
  budget_month TEXT NOT NULL,
  month_moved INTEGER NOT NULL DEFAULT 0,
  details TEXT,
  details_mac TEXT,
  note TEXT,
  pfc_primary TEXT,
  pfc_detailed TEXT,
  state TEXT NOT NULL DEFAULT 'uncategorized' CHECK (state IN ('uncategorized', 'categorized', 'excluded')),
  sorted_by TEXT CHECK (sorted_by IN ('person', 'rule', 'transfer', 'carried')),
  rule_id TEXT REFERENCES budget_rules(id) ON DELETE SET NULL,
  link_id TEXT,
  link_kind TEXT,
  hint TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_budget_transactions_month ON budget_transactions(budget_month, pending, state);
CREATE INDEX IF NOT EXISTS idx_budget_transactions_account_date ON budget_transactions(account_id, date);
CREATE INDEX IF NOT EXISTS idx_budget_transactions_link ON budget_transactions(link_id);
CREATE INDEX IF NOT EXISTS idx_budget_transactions_removed ON budget_transactions(removed_at);

-- Same sign as the transaction. The parts add up to the amount, except while the row is in review (D19).
CREATE TABLE IF NOT EXISTS budget_splits (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES budget_transactions(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES budget_categories(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents != 0)
);
CREATE INDEX IF NOT EXISTS idx_budget_splits_transaction ON budget_splits(transaction_id);
CREATE INDEX IF NOT EXISTS idx_budget_splits_category ON budget_splits(category_id);

-- link_token and result are sealed. Ties a bank-connection result to whoever started it (R3.5).
CREATE TABLE IF NOT EXISTS budget_link_sessions (
  id TEXT PRIMARY KEY,
  key_id TEXT,
  member_id TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('new', 'update')),
  connection_id TEXT REFERENCES budget_connections(id) ON DELETE SET NULL,
  link_token TEXT,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'finished', 'exited', 'needs_match')),
  result TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- A Budget session (R2A): only the hash of the token is stored. Purged after 1 day.
CREATE TABLE IF NOT EXISTS budget_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  key_id TEXT NOT NULL,
  member_id TEXT,
  method TEXT NOT NULL CHECK (method IN ('passkey', 'pin')),
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  ended_at TEXT
);

-- Cache of Plaid's webhook verification keys.
CREATE TABLE IF NOT EXISTS budget_plaid_keys (
  kid TEXT PRIMARY KEY,
  jwk TEXT NOT NULL,
  expires_at TEXT,
  fetched_at TEXT NOT NULL
);
