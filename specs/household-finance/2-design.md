# Design Document: Household Finance ("Budget")

Status: **Approved v3** (2026-12-07)
Phase: 2 of 5. Built on [1-requirements.md](1-requirements.md) (approved v5).
References such as **R5.11** mean Requirement 5, criterion 11.

### Change log

- **v3 (2026-12-07):** Approved.
  - D12 is approved: the list of connected banks shows bank and account names, and the message
    about a removed duplicate says it still used a slot (R3.8).
  - D4 is approved, on one condition: the guard checks the device's owner **and** the sign-in's
    full access. The owner setting alone never grants access (R2.2).
  - The Budget routes are split into four files so that parallel work doesn't share a file
    (see "Server files").
- **v2 (2026-12-07):** Applied the design review.
  - Pending accounting is now one explicit rule set ("Month view accounting"). A split that posts
    with a different amount keeps its parts, and the difference counts as "Needs review" (D19).
  - D11 (transfer matching needs a hint) is approved, on one condition: a transaction is never
    left out of the budget just because it looks like a transfer (R12.8).
  - Starting fresh: there is no 24-month history. Plaid is asked only for recent days, and rows
    before the start month are dropped before they're stored (D20). The first import takes
    minutes, so the old D7 question is closed.
- **v1 (2026-12-07):** First draft.

## Overview

Budget is a self-contained module inside the existing Kinwall server and web app. It adds no new
service, framework or runtime dependency.

- **Server.** A `server/src/budget/` folder of plain TypeScript modules, plus two Hono routers
  registered in `app.ts`. Everything runs on Workers + D1 and on Node + `node:sqlite`.
- **Bank data.** Plaid's REST API, called with `fetch`. Banks are connected through **Hosted
  Link**, Plaid's hosted connection page, so the app's strict Content Security Policy stays
  unchanged (R18.7). Transactions are imported with `/transactions/sync`, one page per scheduled
  run on a dedicated cron.
- **Data.** New `budget_*` tables in a `9001_budget.sql` migration. Descriptive text and the Plaid
  access token are sealed with Kinwall's existing AES-256-GCM `seal()` format. Amounts, dates
  and category ids stay plain so totals are computed in SQL.
- **Access.** One guard on every `/api/budget/*` route applies an authorization matrix:
  - grown-ups' own devices open Budget directly;
  - shared devices need a short-lived, finance-only **Budget session**, opened with a grown-up's
    passkey or the Budget PIN;
  - everything else is refused.
- **Web.** A lazy-loaded `Budget` screen with three tabs (Plan, Transactions, Accounts), its own
  CSS file, its own API module and its own demo mock.

The work ships in three releases (requirements, "Release phases"). The design covers all three
so the schema is complete from the start; each component below is marked with its release.

### Naming

People see **Budget**, so code uses `budget` too: the route prefix `/api/budget`, the feature key
`features.budget`, the file names (`Budget.tsx`, `server/src/budget/`) and the table prefix
`budget_`. "Household Finance" remains only the spec's folder name. One word everywhere avoids
translation between UI, API and code (AGENTS.md: "One word for one thing").

## Research findings that shaped the design

| Topic | Finding | Effect on design |
|---|---|---|
| Workers Free CPU | 10 ms CPU per invocation; time spent waiting on `fetch` or D1 doesn't count ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/)) | No decryption on the budget view; one sealed blob per transaction; cache the imported AES key; small import pages (D5, D7) |
| Workers Free subrequests | 50 external subrequests and 1,000 to Cloudflare services per invocation ([Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [changelog](https://developers.cloudflare.com/changelog/post/2026-02-11-subrequests-limit/)) | At most a few Plaid calls per run |
| D1 per invocation | 50 queries per invocation on Free, and **a `batch()` counts as one query** ([D1 limits](https://developers.cloudflare.com/d1/platform/limits/)) | Each import page is written in one atomic batch: rows, splits and cursor together (R5.11) |
| D1 daily quota | Free: 5M rows read and 100k rows written a day, enforced since 2026-09-01 ([D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), [enforcement](https://developers.cloudflare.com/changelog/post/2026-09-01-d1-free-tier-limit-enforcement/)) | A first import (a few hundred transactions) writes a few thousand rows: fine, but the totals queries must use indexes (R19.2) |
| Plaid Trial | 10 production Items; removing one doesn't free a slot; immediate access to almost all OAuth banks, including Chase and Wells Fargo ([Trial plan](https://support.plaid.com/hc/en-us/articles/39994173227159-What-is-the-Plaid-Trial-plan)) | Slot counter and warnings (R3.9–3.11); counter survives "Delete all" (D8) |
| Hosted Link | Add `hosted_link: {}` to `/link/token/create` to get a `hosted_link_url`. The `completion_redirect_uri` fires on success *and* exit, so read the result with `/link/token/get` → `link_sessions[].results.item_add_results[].public_token`. Results stay readable for 6 hours. Supports update mode ([Hosted Link](https://plaid.com/docs/link/hosted-link/), [Link API](https://plaid.com/docs/api/link/)) | No Plaid script in our pages; the server polls the result; works without webhooks on Docker (R3.1, R19.3) |
| OAuth banks | Web OAuth works without a `redirect_uri`, but one is required inside a WebView ([OAuth guide](https://plaid.com/docs/link/oauth/)) | Always open Hosted Link in the system browser, never inside the app's WebView (Risk 2) |
| History | `transactions.days_requested` defaults to 90, maximum 730, and can't be changed after linking ([Link API](https://plaid.com/docs/api/link/)) | Request only what the start month needs: the days since the first of the start month or of last month, whichever is later, and never fewer than 30 (D20, R5.7) |
| `/transactions/sync` | `count` defaults to 100 (max 500). Returns `added`/`modified`/`removed`/`next_cursor`/`has_more`. **On `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION`, restart from the cursor of the first page of that update** ([Transactions API](https://plaid.com/docs/api/products/transactions/), [errors](https://plaid.com/docs/errors/transactions/)) | Two cursors per connection; every page can be applied twice safely (D9) |
| Pending → posted | The pending id arrives in `removed`; the posted one arrives in `added` with `pending_transaction_id`, possibly on a different page of the same update. Name and amount can change ([Transactions data](https://plaid.com/docs/transactions/transactions-data/)) | Carry-over rewrites the pending row in place; a pending removal becomes a short-lived tombstone (D10) |
| Amount sign | Positive = money out; refunds, deposits and card payments are negative. Prefer `authorized_date` for posted transactions | Plaid's sign convention is stored as-is; budget month comes from `authorized_date ?? date` (R9.7) |
| Categories | `LOAN_PAYMENTS_CREDIT_CARD_PAYMENT`; `TRANSFER_IN_*` and `TRANSFER_OUT_*` (including `…_ACCOUNT_TRANSFER` and `…_SAVINGS`). Same in v1 and v2. No refund category ([PFC taxonomy](https://plaid.com/documents/pfc-taxonomy-all.csv)) | Transfer hints are based on these prefixes (R12.4) |
| Item errors | User must act: `ITEM_LOGIN_REQUIRED`, `INVALID_CREDENTIALS`, `INSUFFICIENT_CREDENTIALS`, `ACCESS_NOT_GRANTED`, `NO_ACCOUNTS`. Gone: `ITEM_NOT_FOUND`. Retry later: `PRODUCT_NOT_READY`. Webhooks: `PENDING_DISCONNECT` (US, 7 days ahead), `USER_PERMISSION_REVOKED`, `LOGIN_REPAIRED`, `SYNC_UPDATES_AVAILABLE` ([Item errors](https://plaid.com/docs/errors/item/), [Items API](https://plaid.com/docs/api/items/)) | Connection status machine (R4.1) |
| Webhook verification | JWT in `Plaid-Verification`: `alg` must be ES256; fetch the JWK by `kid` from `/webhook_verification_key/get`; check the signature, `iat` within 5 minutes, and the SHA-256 of the raw body ([verification](https://plaid.com/docs/api/webhooks/webhook-verification/)) | Web Crypto ECDSA P-256 (the JWT signature is already in the raw `r‖s` form Web Crypto expects); no JWT library (R18.5) |
| Hosts | `https://sandbox.plaid.com`, `https://production.plaid.com`; Items can't move between environments ([API overview](https://plaid.com/docs/api/)) | A host allow-list chosen by `PLAID_ENV`; each connection records its environment (R18.8–9) |

Existing Kinwall facts used (from discovery):
- One database is one household. `db.batch()` is the only atomic unit.
- Migrations are tracked by name. `seal`/`unseal` use the `enc:v1:` format with AAD.
- `requireAuth` denies display keys by default (`DISPLAY_ALLOWED`).
- `bus.emit()` sends outgoing webhooks, including to catch-all webhooks.
- `CACHEABLE` controls the web offline cache.
- `finishPasskeyLogin` always creates a 30-day full-access session, so Budget needs its own
  passkey challenge.
- `hashPin` (PBKDF2) exists in `quiet-pin.ts`.
- The screen saver fires `SAVER_START_EVENT`.

## Architecture

```mermaid
flowchart LR
  subgraph Web["web/ (React, lazy Budget screen)"]
    B[Budget.tsx tabs] --> BA[budget-api.ts]
    BA -->|"Bearer key + X-Budget-Session (shared devices)"| API
    B --> BS[budget-session.ts<br/>in-memory token, idle timer]
  end
  subgraph Server["server/ (Hono, Workers or Node)"]
    API["/api/budget/* routers"] --> G[guard.ts<br/>authorization matrix]
    G --> R[routes: plan, categories,<br/>transactions, rules, accounts, session]
    R --> M[math.ts / classify.ts<br/>pure]
    R --> SL[seal.ts<br/>cached key, enc:v1]
    R --> D[(D1 / SQLite<br/>budget_* tables)]
    C["cron */2 (Workers)<br/>setInterval (Node)"] --> SY[sync.ts<br/>one page per run]
    SY --> P[plaid.ts<br/>fetch client]
    SY --> M
    SY --> D
    WH["POST /api/budget/plaid/webhook<br/>(public)"] --> V[webhook-verify.ts] --> D
  end
  P <-->|HTTPS| PL[(Plaid API)]
  B -.->|opens in system browser| HL[Plaid Hosted Link]
  HL --> PL
```

### Key design decisions

| # | Decision | Why | Requirements |
|---|---|---|---|
| D1 | Use **Hosted Link**, not embedded Link | No third-party script or frame in our origin, which holds the API key in `localStorage`. CSP unchanged. Works on Docker without webhooks: the server polls `/link/token/get` | R3.1, R18.7, R19.3 |
| D2 | Add **one guard middleware** on the Budget routers, plus display-key entries in `DISPLAY_ALLOWED` | Display keys must *reach* the routes so a wall screen with a Budget session works. The guard then decides everything in one place, and a route can't forget to check | R2, R2A |
| D3 | **Budget session** = a random token stored hashed (`budget_sessions`), bound to the device's key id, and held only in the browser's memory | Finance-only by construction: it is not an `api_keys` row, so it grants nothing outside `/api/budget`. Reload clears it | R2A.6–8 |
| D4 | A "grown-up's own device" is a full-access sign-in **whose owner is a grown-up** (Kinwall's existing `ownDevice()`). Sign-ins with no owner set count as shared and need a Budget session. **Approved**, on the condition that the guard checks both: the key's scope is full access (`admin`, not a connected app, not a media token) **and** its owner is a current grown-up. The owner alone never grants anything: a display key set to a grown-up is still decided by its device kind | Uses the existing "Whose device is this?" setting; no new identity model. Budget shows a hint to set the owner | R2.2–2.4 |
| D5 | A **separate cron** (`*/2 * * * *`) for Budget imports on Workers; `setInterval` on Node | Each cron run is its own invocation with its own 10 ms CPU and 50-query allowance, so Budget never competes with calendar sync or notifications. Free accounts allow 5 cron triggers; Kinwall uses 1 | R5.1, R19.1 |
| D6 | **Seal descriptive text as one blob per transaction** (`details`: name and merchant), with the note sealed separately | One decrypt per row; notes are edited on their own. Totals never decrypt | R18.2, R19.5 |
| D7 | **Import page size 50 on Workers** (setting `BUDGET_SYNC_PAGE_SIZE`; Node default 250) | Keeps parse + classify + seal + batch well under 10 ms CPU (measured in a benchmark task). A first import covers only the start month (D20), typically a few hundred rows: a handful of runs, about 10–20 minutes, shown as "Importing…" | R5.10, R19.1 |
| D8 | The **connection-slot counter** is kept in `settings` and survives "Delete all budget data" | Plaid's Trial still counts removed Items; resetting the counter would mislead | R3.9, R16 |
| D9 | **Two cursors** per connection (`cursor`, `update_start_cursor`) and idempotent page application | Plaid requires restarting the whole update after a mutation error; upserts keyed by `plaid_transaction_id` make replays harmless | R5.4, R5.11 |
| D10 | **Pending → posted rewrites the pending row in place**. A pending id in `removed` becomes a hidden tombstone for up to 7 days, purged when the update completes | Keeps the row's id, splits, note and choices with no copying (R6.5). Handles `removed` arriving before `added` | R6 |
| D11 | **Transfer auto-matching requires a hint on at least one side.** A hint is a Plaid transfer or card-payment category, or the money arriving on a credit card account. **Approved**, on the condition that a hint alone never leaves anything out of the budget: only a matched pair is set to `excluded`. An unmatched hinted row stays `uncategorized`, counts in "To sort", and shows the hint with one tap for "Not in budget" | Without it, any two equal amounts 5 days apart (a $50 Venmo out, a $50 deposit in) would be hidden by mistake. "Undo match" still exists | R12.2–12.5, R12.8 |
| D12 | **Duplicate-bank warning before starting.** The bank is picked inside Plaid's page, so the app can't know it in advance. It lists the banks already connected, each with its accounts' names and last 4 digits ("To fix one, use Reconnect"). If a duplicate is detected after linking (same institution, same account types and last 4 digits), the new connection is removed right away and the grown-up is told that it **still used a slot**. **Approved** | The closest honest version of R3.8 with Hosted Link | R3.8 |
| D13 | **Optimistic concurrency** with a `version` column on every editable row; writes say which version they edited; a mismatch returns 409 with the current row and who changed it | Exactly R2.9, using a single `UPDATE … WHERE version = ?` | R2.9 |
| D14 | **Live refresh** comes from a `budgetRev` settings counter, bumped in the same batch as every Budget write and polled by the open Budget screen every 20 s. `bus.emit()` is never called | Meets "within 60 s" (R2.8) without telling webhooks that anything changed (R17.1) | R2.8, R17.1 |
| D15 | **Budget math is pure and shared**: `server/src/budget/math.ts`, copied to `web/src/budget-math.ts` with an equality test, as `upkeep-rules.ts` does | The plan screen updates "Left to budget" instantly; no Dockerfile change is needed | R8.3, R9.8 |
| D16 | Code, routes, tables and the feature key use **`budget`** | One word for one thing | R1.6 |
| D17 | **Migrations are numbered `9001_…`** | Upstream is at `0156`; names are tracked, so `9xxx` can never collide and always runs last on a new database | R21.2 |
| D18 | **No formatter or pre-commit hook is added**, although the steering file's coding standards suggest them | Upstream uses `oxlint` + `tsc` + `node:test` + `scripts/check.sh` + a CI commit check, without Prettier. Adding a formatter would reformat upstream files and make every merge conflict. Matching the project wins, as the standards themselves allow | R21.1, R21.3 |
| D19 | **A split row whose amount changes keeps its parts; the difference counts as "Needs review".** The parts must add up to the amount, except while `needs_review = 1` after the bank changed the amount. Totals then count each part in its category and `amount − parts` as Needs review, so every posted cent is counted once | Scaling the parts automatically would guess, and holding the whole row out would hide real spending. This keeps every choice and makes the change visible | R6.7, R10.6, R9.6 |
| D20 | **Start fresh: Plaid is asked for recent days only, and rows before the start month are dropped** before they're sealed or stored. `transactions.days_requested` = the days since the first of the later of the start month and last month, at least 30 | No history to import, search or protect. First imports are small and fast. A dropped row costs almost no CPU | R5.7, R5.8, R7.7 |

## Components and interfaces

### Server files (all new unless marked "edit")

| File | Release | Responsibility |
|---|---|---|
| `server/migrations/9001_budget.sql` | 1 | All tables and indexes (Data Models) |
| `server/src/budget/types.ts` | 1 | Row and API types, zod schemas (`BudgetMonthSchema`, `BudgetTransactionSchema`, …) |
| `server/src/budget/math.ts` | 1 | Pure: `monthView()`, `leftToBudget()`, `categoryState()`, `budgetMonthOf()`, cents helpers |
| `server/src/budget/classify.ts` | 1 (rules), 2 (transfers) | Pure: `matchRule()`, `applyRules()`, `matchTransfers()`, `transferHint()` |
| `server/src/budget/seal.ts` | 1 | `sealText`/`openText` in Kinwall's `enc:v1:` format, using an imported `CryptoKey` cached per isolate; `textMac()` (HMAC of normalized name and merchant, for de-duplication) |
| `server/src/budget/guard.ts` | 1 | `budgetAccess(c)`, the router middleware, Budget session lookup |
| `server/src/budget/pin.ts` | 1 | PIN hash and verify. It reuses `hashPin` from `quiet-pin.ts` and adds a matching `verifyPin` export there (one small edit) |
| `server/src/budget/starter.ts` | 1 | Starter groups and categories as `msg()` constants (R7.1) |
| `server/src/routes/budget.ts` | 1 | The Budget router: guard, `/access`, `/settings`, `/rev`, delete-all, and mounting the three routers below |
| `server/src/routes/budget-session.ts` | 1 | `/session/*` and `/pin` |
| `server/src/routes/budget-plan.ts` | 1 | `/setup`, groups, categories, months and plans |
| `server/src/routes/budget-transactions.ts` | 1 | Transactions and rules |
| `server/src/budget/plaid.ts` | 2 | Plaid client: `createLinkToken`, `getLinkToken`, `exchangePublicToken`, `syncTransactions`, `getAccounts`, `removeItem`, `getWebhookKey`. Fixed hosts; 15 s timeout; throws `PlaidError { code, type, status }` with no body text |
| `server/src/budget/sync.ts` | 2 | `runBudgetSync(env, now)`: picks one due connection, applies one page in one batch |
| `server/src/budget/connect.ts` | 2 | Link-session lifecycle, token exchange, account matching (R3.8a) |
| `server/src/budget/webhook-verify.ts` | 2 | ES256 JWT and body-hash verification, with the key cached in `budget_plaid_keys` |
| `server/src/routes/budget-plaid.ts` | 2 | `/api/budget/connect*`, `/connections*`, `/plaid/webhook` |
| `server/src/budget/export.ts` | 3 | `exportBudget(env)` / `importBudget(env, data)` for `data.ts` |
| `app.ts` (edit) | 1, 2 | Register two routers |
| `worker-migrations.ts` (edit) | 1 | Import `9001` |
| `auth.ts` (edit) | 1, 2 | `DISPLAY_ALLOWED`: 5 rules for `^/api/budget/` (GET/POST/PUT/PATCH/DELETE); `PUBLIC_PATH`: `/api/budget/plaid/webhook` |
| `settings.ts` / `schemas.ts` (edit) | 1 | `features.budget` (default `false`) |
| `security-events.ts` (edit) | 1 | Kinds `budget.opened`, `budget.pin_failed`, `budget.pin_set`, `budget.pin_removed` |
| `entry.ts`, `worker.ts`, `node.ts`, `env.ts`, `wrangler.toml` (edit) | 2 | `budgetTick()`; dispatch on `event.cron`; Node interval; `PLAID_*` env; second cron |
| `data.ts` (edit) | 3 | Two calls into `budget/export.ts` plus the section names |

### Authorization matrix (the guard, R2 / R2A)

`budgetAccess(c)` returns `direct`, `session-required`, or `denied`. This table is the whole rule
set:

| Caller (from `requestKey`, `isConnectedApp`, `ownDevice`) | Result |
|---|---|
| Feature off (`features.budget = false`) | 404 for everything, except `DELETE /api/budget` and the PIN/session routes' "off" answers (R1.3, R16.4) |
| Connected app (MCP in-process call, or an OAuth key that isn't Kinwall's own app) | **denied** (R2.5) |
| `ADMIN_API_KEY` (setup key) | **direct** (R2.7) |
| Full-access key (scope `admin`) whose owner is a current grown-up (`ownDevice()` returns a grown-up) | **direct** (R2.2). Both conditions are checked on every request; the owner alone never grants access |
| Full-access interactive sign-in with no owner or a shared owner (passkey or recovery session, the app's own sign-in) | **session-required** (R2.3) |
| Full-access automation key (`kind = 'api'`) with no grown-up owner (e.g. Home Assistant) | **denied**; it can never open a session (R2.5) |
| Display key with `device_kind = 'wall'`, or shared/legacy owner | **session-required** (R2.3) |
| Display key that is a kid's (`kid`), a grown-up's everyday device (`grownup`) or a widget/Watch key (`widgets`) | **denied**; it can never open a session (R2.4) |
| Media token or photo-export ticket | **denied** |

For `session-required`, the guard looks up the hash of the `X-Budget-Session` header in
`budget_sessions`. The request passes when:
- the session's `key_id` equals the requesting key's id (bound to the device, R2A.6);
- `ended_at` is null;
- `last_used_at` is within 5 minutes and `created_at` within 30 minutes (R2A.7).

On success it refreshes `last_used_at`, at most once every 30 seconds. Otherwise it answers
**401** with `{ error, locked: true }`, which tells the screen to clear itself and show the sign-in
(R2A.8). `GET /api/budget/access` always answers, so the app knows which of the three applies.

### Budget session (R2A)

```mermaid
sequenceDiagram
  participant W as Wall screen (display key)
  participant S as Server
  W->>S: GET /api/budget/access
  S-->>W: { access: "session-required", pinSet: true, passkeys: true }
  alt Budget PIN
    W->>S: POST /api/budget/session/pin { pin }
    S->>S: checkRate(device 5/15min, family 20/15min) → PBKDF2 verify
  else Passkey
    W->>S: POST /api/budget/session/passkey/options
    S-->>W: WebAuthn options (grown-ups' passkeys only)
    W->>S: POST /api/budget/session/passkey/verify { response }
    S->>S: verifyAuthenticationResponse, then update the passkey counter
  end
  S->>S: INSERT budget_sessions (hash, key_id, member_id, method)<br/>+ security event "budget.opened"
  S-->>W: { token, idleSeconds: 300, maxSeconds: 1800 }
  Note over W: token in a module variable only<br/>(never localStorage or sessionStorage)
  W->>S: /api/budget/... with X-Budget-Session
  W->>S: DELETE /api/budget/session (leave screen, idle, Lock now, SAVER_START_EVENT)
```

Rules:
- Passkey challenges use `webauthn_challenges` with `kind = 'budget_challenge'`.
- Only passkeys whose owner is a grown-up, or that have no owner, are offered and accepted.
- Wrong PINs are recorded as one `budget.pin_failed` event per run of tries, not one per try
  (R2A.9).

### Web components

| File | Release | Responsibility |
|---|---|---|
| `web/src/Budget.tsx` | 1 | Lazy screen: access check → `BudgetLock` or tabs (`Segmented`: Plan / Transactions / Accounts) |
| `web/src/BudgetPlan.tsx` | 1 | Month switcher, Left to budget banner, groups with planned / spent / remaining, progress bar, "$40.00 pending", the "To sort: n" button, the copy-last-month offer |
| `web/src/BudgetTransactions.tsx` | 1 | List, filters, server search, newest first, Pending and "Needs review" chips |
| `web/src/BudgetSortSheet.tsx` | 1 | A `Sheet`: 5 recent categories as one-tap chips (R20.3), `PickField` for all categories, splits editor with a live difference, Not in budget, note, move month, "Always put X in Y". For a row in review it opens on the parts with "Posted at $52.30, not $48.00. $4.30 isn't in a category yet." and one chip per part, "Add $4.30 to Groceries" (R6.7). For a hinted row it shows "Looks like a transfer or card payment" with "Not in budget" first (R12.4) |
| `web/src/BudgetRules.tsx` | 1 | Rules list and editor sheet; "apply to n transactions" confirmation |
| `web/src/BudgetCategories.tsx` | 1 | Groups and categories editor: reorder, archive, emoji, starter setup |
| `web/src/BudgetLock.tsx` | 1 | PIN pad and passkey button; wait message after too many tries; "Lock now" |
| `web/src/BudgetAccounts.tsx` | 2 | Connections with status chips, Connect / Reconnect / Disconnect, slot counter, account-matching sheet, "Waiting for your bank…" |
| `web/src/BudgetSettingsSection.tsx` | 1 | Imported into `Settings.tsx` the way `CommunityCalendars` is: start month, Budget PIN, Delete all (danger zone) |
| `web/src/budget-api.ts` | 1 | All Budget calls through `req` (never `get`, so never the offline cache, R17.4); adds `X-Budget-Session`; maps 409 and 401-locked |
| `web/src/budget-session.ts` | 1 | In-memory token, 5-minute idle timer on pointer and key events, 30-minute cap, clears on `SAVER_START_EVENT`, `visibilitychange` (hidden for 5 min) and unmount |
| `web/src/budget.ts` | 1 | Pure helpers: month labels, money-in/out labels, status words, recent categories |
| `web/src/budget-math.ts` | 1 | Copy of the server's `math.ts` (D15) |
| `web/src/budget.css` | 1 | `.budget-*` styles, reusing `.board-card`, `.chip-static`, `.btn`, `.field` and the tokens |
| `web/src/mock-budget.ts` | 1, 2 | Demo data for the demo family (Alex, Sam, Maya, Leo) and the path-prefix mock |
| Edits | 1 | `App.tsx` (nav item, lazy loader, route, `featureRedirect`); `api.ts` (export `req` as `request`, one mock-dispatch line); `types.ts` (`Features.budget`); `featureConfig.ts`; `icons.tsx` (a wallet icon and a lock icon if missing); `screen-loading.test.ts` list |

On a shared device whose session is not open, the nav entry shows a lock and the word "Locked"
(R2A.1). A kid's or everyday-access device gets no nav entry. The web app works this out from
`/api/me` and the members list (`budgetAccessHint()` in `budget.ts`), and the server remains the
authority.

### API (all under `/api/budget`, tag `Budget`, zod-openapi schemas)

Guard notes: **G** = guard (`direct` or a valid Budget session); **Pub** = public; **Own** =
`direct` only (a grown-up's own device or the setup key).

| Method and path | Guard | Purpose | Req. | Rel. |
|---|---|---|---|---|
| `GET /access` | any signed-in key | `{ access, pinSet, passkeys, enabled }` | 2, 2A | 1 |
| `POST /session/pin` · `POST /session/passkey/options` · `POST /session/passkey/verify` · `DELETE /session` | session-eligible keys | Open or close a Budget session | 2A | 1 |
| `PUT /pin` · `DELETE /pin` | Own | Set or remove the Budget PIN | 2A.3 | 1 |
| `GET /settings` · `PATCH /settings` | G | Start month; `connectionsUsed` / `connectionLimit`; Plaid configured? | 7.7, 3.9, 3.12 | 1 |
| `POST /setup` `{ starter: true \| false }` | G | First run: starter list or empty | 7.1 | 1 |
| `GET /groups` · `POST /groups` · `PATCH /groups/{id}` · `DELETE /groups/{id}` | G | Groups (delete becomes archive when used) | 7 | 1 |
| `POST /categories` · `PATCH /categories/{id}` · `DELETE /categories/{id}` | G | Categories (same) | 7 | 1 |
| `GET /months/{YYYY-MM}` | G | Month view: groups, categories, planned/spent/remaining/pending, income planned/received, Left to budget, `toSort`, `needsReview`, `hasPlan` | 8, 9, 6.3 | 1 |
| `POST /months/{m}/start` `{ copyFrom?: "YYYY-MM" }` | G | Copy last month or start from zero | 8.5 | 1 |
| `PUT /months/{m}/plans/{categoryId}` `{ plannedCents, version }` | G | Set a plan (409 on conflict) | 8.2, 2.9 | 1 |
| `GET /transactions?month=&filter=&accountId=&categoryId=&q=&cursor=` | G | List and search (server-side decrypt, page of 50) | 10.1, 5.8 | 1 |
| `POST /transactions` | G | Manual transaction | 14 | 1 |
| `PATCH /transactions/{id}` `{ version, splits?, state?, note?, budgetMonth?, makeRule? }` | G | Sort, split, exclude, note, move month | 10, 13, 6.4 | 1 |
| `DELETE /transactions/{id}` | G | Manual entries only (403 for imported) | 14.3 | 1 |
| `POST /transactions/{id}/unlink` | G | Undo a transfer or card-payment match | 12.5 | 2 |
| `GET /rules` · `POST /rules` · `PATCH /rules/{id}` · `DELETE /rules/{id}` · `PUT /rules/order` | G | Rules | 11 | 1 |
| `GET /rules/{id}/preview` · `POST /rules/{id}/apply` | G | "Will change n transactions" / apply | 11.4 | 1 |
| `GET /rev` | G | `{ rev }` for live refresh | 2.8 | 1 |
| `GET /connections` | G | Connections, accounts, statuses, slot counter | 3, 4 | 2 |
| `POST /connect` `{ connectionId? }` | G | New link (or update mode) → `{ linkId, url }` | 3.1, 4.3 | 2 |
| `POST /connect/{linkId}/check` | G (same key or same member as the starter) | Poll the result; finish the exchange; may return `needsMatch` | 3.3–3.5 | 2 |
| `POST /connect/{linkId}/match` `{ pairs }` | G | Confirm uncertain account matches | 3.8a | 2 |
| `PATCH /accounts/{id}` `{ inBudget, name, version }` | G | Budget account on or off, rename | 3.7 | 2 |
| `POST /connections/{id}/refresh` | G | Check now (once per 15 min per connection) | 5.3 | 2 |
| `DELETE /connections/{id}?deleteTransactions=` | G | Disconnect (`/item/remove`, token wiped) | 4.5–4.7 | 2 |
| `POST /plaid/webhook` | Pub | Verified hint: mark due or update status | 5.2, 18.5 | 2 |
| `DELETE /api/budget` | Own or G, works while off | Delete all budget data | 16 | 3 |

Every write runs in one `db.batch()` together with the `budgetRev` bump. Errors use Kinwall's
`{ error }` format with `stored()` English text, translated by the existing middleware.

### Import (sync) lifecycle

```mermaid
sequenceDiagram
  participant Cron as Budget cron (every 2 min)
  participant Sync as sync.ts
  participant DB as D1
  participant Plaid
  Cron->>Sync: runBudgetSync(env, now)
  Sync->>DB: one due connection (status ok or importing,<br/>next_sync_at ≤ now, feature on), ordered by next_sync_at
  Sync->>Plaid: /transactions/sync { access_token, cursor, count: 50 }
  alt success
    Sync->>DB: read context: existing rows for these ids, pending ids,<br/>transfer candidates ±5 days, rules (one batch)
    Sync->>Sync: classify (pure): upserts, carry-overs, tombstones,<br/>rules, transfer matches, needs review
    Sync->>DB: ONE batch: rows + splits + account balances + cursor<br/>(+ update_start_cursor when has_more = false) + budgetRev
    Note over Sync,DB: has_more → next_sync_at = now<br/>else now + 6 h, purge tombstones
  else TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION
    Sync->>DB: cursor = update_start_cursor, next_sync_at = now
  else user must act / gone / temporary
    Sync->>DB: status per the state machine, failures + 1, backoff
  end
```

- **Webhooks:** `SYNC_UPDATES_AVAILABLE` sets `next_sync_at = now`, so the next run (at most 2
  minutes later) picks the connection up (R5.2). Item webhooks update the status.
- **"Refresh":** sets `next_sync_at = now` and runs one page right away within the request (R5.3).
- **Node:** the same function on a 60-second interval, with page size 250.

**Applying one page** (pure core in `classify.ts`, tested heavily):

1. **`added`, posted, with `pending_transaction_id = P`, where a row with id P exists** (live or
   tombstone): rewrite that row in place. Set the new Plaid id, `pending = 0`, the new amount
   and dates, and clear the tombstone. Splits:
   - one split: update its amount to the new amount (R6.6);
   - several splits: keep them and set `needs_review = 1`; the difference counts as Needs review
     (D19, R6.7).
   - Every other choice is already on this row: category, note, Not in budget, a moved month.
2. **`added`, otherwise:** insert (or upsert by `plaid_transaction_id`, for replays). If a
   reconnected or imported account has an adoptable row with the same date, amount and
   `details_mac`, adopt that row instead (R15.6, R3.8a). Then apply rules: first match in order
   (R11.2) → `state = categorized` (or `excluded`), `sorted_by = 'rule'`.
3. **`modified`:** update the fields. If the amount changed: one split → update it; several →
   `needs_review` with the difference (D19, R5.5, R10.6). Choices are kept.
4. **`removed`:**
   - a pending row → tombstone (`removed_at = now`, hidden everywhere);
   - a posted row → delete (cascades to splits) (R5.6, R6.8).
5. **Transfers** (D11). Candidates are rows from this page that are posted, `uncategorized`, not
   sorted by hand, and hinted. For each, find the counterpart:
   - opposite amount, a different connected account, within ±5 days, also unsorted;
   - nearest date wins, then the lowest id.

   Pair them with `state = excluded`, `link_kind = card_payment | transfer` and a shared
   `link_id`. This is the **only** place the importer sets `excluded` without a rule (R12.8).
   Unmatched hinted rows stay `uncategorized` with `hint = 'transfer'` (R12.4): they count in
   "To sort", appear in Uncategorized, and are retried on later pages within 5 days.
6. **Before the start month.** A row whose budget month is before the start month is dropped
   before it is sealed or stored (D20, R5.8). An update that moves a stored row before the start
   month deletes it.
7. **Hand-made choices win.** Every update of an existing row is guarded with
   `AND version = ?`, so a grown-up's edit between the read and the batch wins, and the importer
   treats a skipped row as "chosen by hand" (R11.3).

### Connection status machine (R4)

```mermaid
stateDiagram-v2
  [*] --> importing: token exchanged
  importing --> ok: has_more false and HISTORICAL_UPDATE_COMPLETE
  ok --> importing: has_more true
  ok --> trouble: 3 temporary failures in a row
  trouble --> ok: next success
  ok --> needs_signin: ITEM_LOGIN_REQUIRED, INVALID_CREDENTIALS,<br/>INSUFFICIENT_CREDENTIALS, ACCESS_NOT_GRANTED
  needs_signin --> ok: update-mode link finished, or LOGIN_REPAIRED
  ok --> revoked: USER_PERMISSION_REVOKED, ITEM_NOT_FOUND
  revoked --> [*]: Disconnect (history kept)
  ok --> disconnected: Disconnect (item/remove, token wiped)
  needs_signin --> disconnected
  trouble --> disconnected
```

`PENDING_DISCONNECT` sets `expires_soon = 1` (shown with "Reconnect", R4.2) without changing the
status. Each status has a fixed, translatable label (R4.1).

## Data models (`server/migrations/9001_budget.sql`)

Conventions:
- Ids are `TEXT` UUIDs; times are ISO strings.
- Months are `YYYY-MM`; days are `YYYY-MM-DD` in the family's timezone.
- **Amounts are integer cents in Plaid's sign: positive = money out.**
- Every editable row has `version INTEGER NOT NULL DEFAULT 1` (D13) and `updated_by` (a member
  id or null).
- **Sealed** columns hold `enc:v1:` text with AAD `budget:<table>:<id>:<column>`.

```mermaid
erDiagram
  budget_groups ||--o{ budget_categories : holds
  budget_categories ||--o{ budget_plans : "planned in"
  budget_categories ||--o{ budget_splits : "counted in"
  budget_connections ||--o{ budget_accounts : has
  budget_accounts ||--o{ budget_transactions : has
  budget_transactions ||--o{ budget_splits : "divided into"
  budget_rules }o--|| budget_categories : "sorts into"
  budget_link_sessions }o--o| budget_connections : "creates or repairs"
```

| Table | Columns (main) | Notes |
|---|---|---|
| `budget_groups` | `id, name, kind ('income'\|'spending'), sort, archived, version, created_at, updated_at, updated_by` | At least one income group is enforced in code (R7.3) |
| `budget_categories` | `id, group_id → groups, name, emoji, sort, archived, version, …` | Unique `(group_id, lower(name)) WHERE archived = 0` (R7.6) |
| `budget_months` | `month PK, started ('copied'\|'zero'), created_at` | Separates "no plan yet" from "all zero" (R8.5) |
| `budget_plans` | `month, category_id → categories, planned_cents CHECK 0..1e9, version, updated_at, updated_by`; PK `(month, category_id)` | R8.2 |
| `budget_connections` | `id, env ('sandbox'\|'production'), plaid_item_id UNIQUE, institution_id, institution_name, access_token (sealed, NULL once disconnected), cursor, update_start_cursor, status, status_code, expires_soon, failures, next_sync_at, claimed_until, last_synced_at, last_refresh_at, first_import_done, created_by, created_at, updated_at` | Never returned with the token (R18.1). The environment is checked on every Plaid call (R18.9) |
| `budget_accounts` | `id, connection_id → connections ON DELETE SET NULL, plaid_account_id UNIQUE NULL, institution_name, name, mask, type, subtype, in_budget, balance_cents, available_cents, balance_at, sort, version, …` | `connection_id NULL` = disconnected or restored (R4.6, R15.5) |
| `budget_transactions` | `id, account_id → accounts (NULL = by hand), source ('plaid'\|'manual'), plaid_transaction_id UNIQUE NULL, plaid_connection_id, pending, removed_at, amount_cents, date, authorized_date, budget_month, month_moved, details (sealed JSON {name, merchant}), details_mac, note (sealed), pfc_primary, pfc_detailed, state ('uncategorized'\|'categorized'\|'excluded'), sorted_by ('person'\|'rule'\|'transfer'\|'carried'), rule_id → rules SET NULL, link_id, link_kind, hint, needs_review, version, created_by, created_at, updated_at, updated_by` | Indexes: `(budget_month, pending, state)`, `(account_id, date)`, `(link_id)`, `(removed_at)`, plus the unique Plaid id |
| `budget_splits` | `id, transaction_id → transactions ON DELETE CASCADE, category_id → categories, amount_cents CHECK != 0` | Indexes `(transaction_id)`, `(category_id)`. Same sign as the transaction; a split to an income category must be money in (R13.5). The parts add up to the transaction amount, except while the row is in review (D19) |
| `budget_rules` | `id, field ('merchant'\|'description'), match ('is'\|'contains'), pattern (sealed), outcome ('category'\|'excluded'), category_id → categories SET NULL, account_id → accounts SET NULL, sort, enabled, hits, last_hit_at, version, created_by, …` | Disabled when its category is archived (R11.6) |
| `budget_link_sessions` | `id, key_id, member_id, purpose ('new'\|'update'), connection_id, link_token (sealed), status ('waiting'\|'finished'\|'exited'\|'needs_match'), result (sealed JSON of the proposed matches), expires_at, created_at` | Ties a result to whoever started it (R3.5) |
| `budget_sessions` | `id, token_hash UNIQUE, key_id, member_id, method ('passkey'\|'pin'), created_at, last_used_at, ended_at` | Purged after 1 day (R2A) |
| `budget_plaid_keys` | `kid PK, jwk, expires_at, fetched_at` | Webhook verification cache |
| `settings` keys | `budgetStartMonth`, `budgetPinHash`, `budgetRev`, `budgetConnectionsCreated`, `budgetPlaidUserId` (random) | Never in `readSettings` output or the export |

### Month view accounting (R6, R9, R13)

These rules live in one pure function, `monthView()` in `math.ts`, and the Appendix A scenarios
test it directly:

1. **Only posted rows count.** Spent, remaining, group totals, income received, the
   Uncategorized amount, the Needs review amount and the month totals are computed from rows
   with `pending = 0`, `removed_at IS NULL` and `state != 'excluded'`.
2. **Pending rows count zero everywhere**, whatever they are sorted into. They feed only the
   information line "$40.00 pending", per category and per month (R6.3). They are not in
   `toSort` (R6.4).
3. **A posted row counts its posted amount, once:**
   - a sorted row: each part in its category;
   - a row in review (D19): each part in its category, and `amount − parts` as Needs review;
   - an uncategorized row: its whole amount as Uncategorized.
4. **Carry-over needs no copying.** Choices made while pending are on the same row (D10), so the
   moment it posts, rule 3 applies to the posted amount.
5. **A pending row that disappears** becomes a hidden tombstone and then is deleted (D10). It
   never counted, so no total changes.

### Queries that must stay cheap (R19.2, R19.5)

The month view takes **4 indexed reads in one batch** and no decryption:
1. groups and categories;
2. plans for the month;
3. parts per category, split by pending:
   `SELECT s.category_id, t.pending, SUM(s.amount_cents) FROM budget_splits s JOIN budget_transactions t ON t.id = s.transaction_id WHERE t.budget_month = ? AND t.removed_at IS NULL AND t.state = 'categorized' GROUP BY 1, 2`.
   `monthView()` uses `pending = 0` sums for spent and income, and `pending = 1` sums only for
   the pending line;
4. what is left to sort, split by pending:
   `SELECT t.pending, t.state, t.needs_review, COUNT(*), SUM(t.amount_cents), SUM(t.amount_cents - (SELECT COALESCE(SUM(amount_cents), 0) FROM budget_splits WHERE transaction_id = t.id)) FROM budget_transactions t WHERE t.budget_month = ? AND t.removed_at IS NULL AND t.state != 'excluded' GROUP BY 1, 2, 3`.
   This gives `toSort` and its amount, `needsReview` and the differences, and the pending total.

All of them use the `(budget_month, pending, state)` and `budget_splits(transaction_id)`
indexes, and are added to Kinwall's query-plan tests.

### Environment (R18.4, R19)

| Variable | Kind | Default | Use |
|---|---|---|---|
| `PLAID_CLIENT_ID` | secret | none | No credentials → bank connections show as unavailable (R3.12) |
| `PLAID_SECRET` | secret | none | `wrangler secret put PLAID_SECRET` |
| `PLAID_ENV` | var | `sandbox` | `sandbox` or `production` (host allow-list) |
| `BUDGET_CONNECTION_LIMIT` | var | `10` | Plaid Trial cap (R3.9) |
| `BUDGET_SYNC_PAGE_SIZE` | var | 50 on Workers, 250 on Node | D7 |
| `BUDGET_WEBHOOKS` | var | on when `PUBLIC_URL` is `https://` and not localhost | Sends Plaid a webhook URL |

## Security design (R17, R18)

| Threat | Control |
|---|---|
| A kid's tablet or the wall's own sign-in reads the budget | Deny-by-default guard (matrix above); a Budget session is bound to the key id and lives only in memory. Route-table test: every `/api/budget` route × every caller kind |
| An MCP client or AI connector reads it | `isConnectedApp` → denied; no MCP tools; covered by a test using `X-Kinwall-Source: mcp` |
| A webhook leaks it | No `emit()` in Budget code; a test asserts no webhook delivery after every kind of Budget write |
| The offline cache keeps it | `budget-api.ts` uses `req` only; a test asserts the `CACHEABLE` regex doesn't match `api/budget` |
| Logs keep it | No logging of bodies; `PlaidError` carries only codes; `onError` sees only redacted errors from Budget code; a sentinel test (as `medications.test.ts:604`) |
| A stolen database or backup | Access token, descriptions, merchant names, notes and rule patterns are sealed (AES-256-GCM, AAD bound to table, row and column); writes refuse without `ENCRYPTION_KEY` (R18.3) |
| PIN guessing | PBKDF2 (100k iterations), `checkRate` per device and per family, wait message, security events |
| Forged Plaid webhook | ES256 + body hash + `iat`; even when valid it only marks a connection due; `checkRate` on the route |
| A forged Hosted Link result | The link token comes from our own session row; the result is read server-to-server from Plaid; it is bound to the key or member that started it |
| Plaid secret exposure | Env-only; never in the database, API, export or logs; the client never sees the `link_token` either (only `hosted_link_url`) |
| SSRF | Plaid hosts are fixed constants (no user-supplied URLs) |
| CSP weakening | Hosted Link opens in a new tab or the system browser; the CSP is unchanged (R18.7) |

## Error handling

| Situation | What people see | Behavior |
|---|---|---|
| No `ENCRYPTION_KEY` | Kinwall's existing setup guidance | 500; nothing stored (R18.3) |
| Plaid not configured | "Bank connections aren't set up on this server. You can still add transactions by hand." | Connect hidden (R3.12) |
| Bank sign-in exited | "Your bank wasn't connected." | Link session `exited`; nothing saved (R3.4) |
| Needs sign-in again | "Needs you to sign in again" + **Reconnect** | Update-mode Hosted Link (R4.2–4.3) |
| 3 temporary failures | "Having trouble: [bank] isn't responding. We'll keep trying." | Backoff 10 min → 1 h → 6 h (R4.4) |
| Data changed while importing | Nothing visible | Restart from `update_start_cursor` (D9) |
| Plaid unreachable | Last data, "Last updated [time]" | Rest of Kinwall unaffected (R19.6) |
| Save conflict (409) | "[name] changed this since you opened it." with the current version | The sheet reloads; the grown-up's input is kept to re-apply (R2.9) |
| Budget session expired (401 locked) | The lock screen | The screen clears at once (R2A.8) |
| Too many PIN tries (429) | "Too many tries. Try again in [n] minutes." | R2A.5 |
| Splits don't add up | "The parts add up to $X; the purchase is $Y ($Z left)." | 400 (R10.3) |
| Money out into an income category | "Income categories only take money coming in." | 400 (R13.5) |
| Disconnect at Plaid failed | "Disconnected here. [bank] may still list Kinwall as connected." | Token wiped anyway (R4.7) |
| Unexpected error | Kinwall's generic message + ref | Logged without bodies (R17.5–6) |

## Testing strategy

Detailed cases come in the test plan (phase 4). The approach:

- **TDD for the pure core:** `math.ts`, `classify.ts` (rules, carry-over, tombstones, transfers,
  needs review), `seal.ts`, the guard's decision table, PIN rate rules and `budget.ts` labels.
  Appendix A scenarios become `node:test` cases. Accounting cases that must be covered:
  - a pending row sorted into one category, into parts, and into Not in budget: each adds zero
    to every total, and appears only in the pending line;
  - each of those posting with the same amount and with a different amount, with `removed` and
    `added` on the same page and on different pages (in both orders);
  - a split pending row posting with a different amount: parts counted, the difference in Needs
    review, the review text, then the one-tap fix clearing it;
  - a pending row that disappears: no total changes;
  - rows before the start month are never stored.
- **Transfer cases:** a hinted pair is matched; equal and opposite amounts with no hint are
  not; an unmatched hinted row stays Uncategorized and counts in "To sort"; undo returns both
  sides; the importer sets `excluded` only for a matched pair or a rule.
- **Server integration:** `node:test` against `app.request()` with the SQLite adapter, as every
  Kinwall route test does. Plaid is faked by stubbing `fetch`, using recorded-shape JSON fixtures
  for:
  - link-token-get (success, exit, in progress);
  - sync pages (initial, has_more, pending → posted across pages, mutation error, modified,
    removed);
  - item errors;
  - webhook JWTs signed with a test P-256 key.
- **Security tests:**
  - the authorization matrix over every Budget route, from the OpenAPI registry;
  - no-webhook, no-log sentinel, no-MCP and not-cacheable tests;
  - export contains no tokens or Plaid ids (Release 3);
  - session expiry: idle, cap, unbind.
- **Cost and limit tests:**
  - the number of statements and batches per sync page, so a page stays one batch;
  - query-plan tests for the month view and transaction list;
  - a CPU benchmark for one page of 50 (parse, classify, seal) under Node, with a budget
    assertion. This is a proxy for Workers' 10 ms limit.
- **Optional sandbox contract test:** gated by `PLAID_SANDBOX_TESTS=1`, not in CI. Runs Hosted
  Link → `user_good` → sync against Plaid's sandbox.
- **Web:** `web/test/budget*.test.ts` for the pure helpers and the `budget-math.ts` copy. UI is
  checked by eye in the demo build at phone, tablet and wall sizes, light and dark (AGENTS.md).
- **Tooling** (D18): the existing `scripts/check.sh` (`tsc`, `oxlint`, `node:test`, i18n check,
  builds) and the CI commit check. No new tools.

## Risks and how the design addresses them

| # | Risk | Mitigation |
|---|---|---|
| 1 | Page processing exceeds 10 ms of CPU on Workers Free | One decrypt or seal per row, a cached `CryptoKey`, page size 50 (configurable), and a benchmark test. Fallback: page size 25 |
| 2 | Hosted Link inside the Kinwall app's WebView breaks OAuth banks | Always open it in the system browser (`window.open` / native external link). A Release 2 spike verifies Chase on phone, tablet and desktop |
| 3 | Plaid Trial OAuth access differs from the docs | A sandbox → one real connection spike at the start of Release 2 |
| 4 | Two importers run at once (cron + "Refresh") | Claim the connection with `UPDATE … SET claimed_until = now + 60s WHERE claimed_until < now`; a page that is applied twice is harmless (D9) |
| 5 | Encryption limits search | Search is month-scoped with server pages of 50 and a continuation cursor; with no imported history (D20) the amount of text to decrypt stays small (R10.1) |
| 6 | Upstream changes to the touched files | About 12 one-to-five-line edits, all listed above; everything else is in `budget*` files |
| 7 | Grown-ups' sign-ins without an owner are treated as shared (D4) | Budget shows "Set whose device this is to open Budget directly" with a link to that setting |

## Requirement coverage

| Requirement | Covered by |
|---|---|
| 1 Feature switch | `features.budget`, guard 404, `featureRedirect`, labels (D16) |
| 2, 2A Access | Guard matrix, Budget session, PIN, passkey challenge, D3, D4, D13, D14 |
| 3, 4 Connections | Hosted Link (D1), `connect.ts`, status machine, slot counter (D8), D12 |
| 5, 6 Import, pending | `sync.ts`, D5, D7, D9, D10, D19, D20, page algorithm, month view accounting |
| 7, 8, 9 Categories, plan, view | Tables, `math.ts`, month view query, starter list |
| 10, 11, 13, 14 Sorting, rules, refunds and income, manual entries | Transaction routes, sort sheet, `classify.ts`, split validation |
| 12 Transfers | Page algorithm step 5, D11 (with the R12.8 condition), unlink route, sort sheet hint |
| 15, 16 Export, delete | `budget/export.ts`, `DELETE /api/budget`, D8 |
| 17, 18 Privacy, security | Security design table, D1, D6, D14 |
| 19 Free plans, Node | D5, D7, cost tests, Node interval |
| 20 Interface | Web components, recent-category chips, translations, `budget.css` |
| 21 Upstream | `budget*` files, `9001` migration, listed edits, docs |

## Decisions that change the requirements

Settled in this review, and written into requirements v4:
- **D11, transfer matching:** approved with the condition in R12.8.
- **D19, a split that posts with a different amount:** R6.7.
- **D20, start fresh:** R5.7, R5.8 and R7.7. This also closes the old first-import question (D7).

Approved with the design (requirements v5):
- **D12, duplicate bank:** R3.8, with account names in the list and the lost slot stated.
- **D4, own device:** R2.2, with the server checking the owner and the sign-in's full access.
