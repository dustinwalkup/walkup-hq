# Implementation Notes: Household Finance ("Budget")

Status: **Draft v1, awaiting approval** (2026-12-07)
Phase: 5 of 5. The last spec document before implementation. It is built on:
- [1-requirements.md](1-requirements.md) (approved v5);
- [2-design.md](2-design.md) (approved v3);
- [3-tasks.md](3-tasks.md) (approved v1);
- [4-test-plan.md](4-test-plan.md) (approved v1).

References: **R6.7** = Requirement 6, criterion 7. **D19** = design decision 19. **T5.2** = task
5.2. Test ids such as **AP-06** are in the test plan.

These notes are for whoever implements Budget: people, or agents working in their own worktrees.
Read them with the task you're working on. When a note and the design disagree, the design wins;
report the difference instead of guessing.

## 1. The specification in one page

**What it is.** Budget is a shared, zero-based monthly budget in the style of the classic
EveryDollar app, inside Walkup HQ (a Kinwall fork):
- the family plans income and spending until "Left to budget" is $0;
- transactions from checking and credit card accounts arrive from Plaid;
- grown-ups sort them into categories, or merchant rules sort them;
- each category shows how much is left.

It is deliberately small: no investments, net worth, forecasts, reports or AI.

**Who can open it.**
- Both grown-ups have equal, full access.
- A grown-up's own device opens Budget directly. A device counts as theirs only when it is set to
  them under "Whose device is this?" **and** its sign-in has full access.
- Shared screens (the wall, family computers) need a grown-up's passkey or the Budget PIN. That
  opens a separate, Budget-only session that lives in memory and ends after 5 minutes idle or
  30 minutes in total.
- Kids' devices, everyday-access devices, widgets, connected apps, MCP and automation keys never
  get in.
- The server enforces all of it in one guard.

**How the money counts.**
- Only posted transactions count, at their posted amount. Pending ones count zero everywhere,
  and are shown only as "$40.00 pending".
- Choices made while a transaction is pending stay with it when it posts, because the row is
  updated in place.
- A split purchase that posts with a different amount keeps its parts, and the difference shows
  as "Needs review".
- A credit card payment or transfer is left out of the budget only when both sides are matched
  and one side looks like a transfer. Otherwise it stays in "To sort" with a hint.
- Refunds reduce spending; deposits are sorted into income.

**How banks connect.**
- Plaid's hosted page (Hosted Link) opens in the system browser, and the server reads the
  result directly from Plaid.
- Kinwall asks only for recent transactions: from the budget's start month, with no old history.
- Imports run one page per scheduled run on their own 2-minute cron, so they fit Cloudflare
  Workers Free.
- Plaid's Trial plan allows 10 connections ever. Budget counts them and lists the connected
  banks before opening Plaid, to avoid wasting one.

**What protects it.**
- Bank tokens, descriptions, merchant names, notes and rule text are encrypted with the family
  key. Amounts and dates are not, so totals need no decryption.
- Nothing reaches webhooks, MCP, the snapshot, the Board, logs or the offline cache.
- It is in the family export without any bank credentials, and "Delete all budget data" removes
  it.

**How it ships.** Three releases, each landing on `main` and deploying only after its exit
criteria (test plan, section 10) pass:
1. Manual budget.
2. Bank import.
3. Backup and hardening.

## 2. Decisions made along the way

These change or narrow the original brief. Each is written into the requirements and the design,
so agents should treat them as settled.

| Decision | Where | Why it matters while coding |
|---|---|---|
| The feature is **Budget** everywhere: UI, routes, tables, files, the feature key | R1.6, D16 | Never write "finance" or "household finance" in code or UI |
| **Start fresh**: no history import; rows before the start month are dropped before sealing | R5.7–5.8, D20 | No "history" flag or search over old data. Drop early, in `apply.ts` |
| **Hosted Link** in the system browser, never embedded Link | D1 | No Plaid script, no CSP change, never a WebView |
| **Pending counts zero**; the posted amount counts once | R6.2, "Month view accounting" | All totals come from `monthView()`; never sum amounts anywhere else |
| **A split whose amount changes** keeps its parts; the difference goes to Needs review | R6.7, D19 | Parts may differ from the amount only while `needs_review = 1` |
| **Transfer matching needs a hint**, and a hint alone never leaves the budget | R12.3, R12.8, D11 | Only `transfers.ts` (matched pairs) and rules may set `excluded` during import |
| **Duplicate banks**: list the connected banks first; remove a duplicate at once and say the slot is gone | R3.8, D12 | The slot counter never goes down |
| **Own device** = full-access sign-in **and** a current grown-up owner | R2.2, D4 | Check both on every request; the owner never decides alone |
| **Separate Budget cron** (`*/2`) | D5 | Budget work never runs in Kinwall's `*/5` tick |
| **No formatter or pre-commit hook** | D18 | Follow `oxlint`, `tsc` and existing style by hand |
| **Routes in four files** | Design v3 | Lanes never edit the same route file |
| **Migrations `9xxx`** | D17 | Never renumber; never edit a landed migration, add `9002_…` |

## 3. Before anyone starts

Done once, by the person running the project. These aren't tasks.

1. **Commit the spec.** `specs/household-finance/` is untracked, and worktrees only get
   committed files. Commit it with `docs(budget): add the budget spec`.
   - `wrangler.toml` (your D1 `database_id`) and `.gitignore` (the `.ai` line) also have
     uncommitted changes. Commit them on their own, or keep them out of every Budget commit.
     Lane F also edits `wrangler.toml` (the second cron).
2. **Give agents the steering files.** `.ai/` is gitignored. Every agent brief includes
   `/Users/dustinwalkup/personal/walkup-hq/.ai/` and the spec path (section 11).
3. **Plaid sandbox keys** in `server/.dev.vars` (gitignored) before Release 2. Production keys
   only after the real Chase check (test plan MN-21).
4. **Cloudflare cron triggers.** Free accounts allow 5 cron triggers per **account**, not per
   Worker. Check that the account has a free one before Release 2 (Kinwall's Worker already uses
   one).

## 4. Coding standards for this feature

The steering file `.ai/AI-coding-standards.md` applies, adapted to this repository. Where the
two disagree, the project's way wins, as the standards themselves allow ("consistency within the
project is more important than external standards").

| Standard | How it applies here |
|---|---|
| Linter | `oxlint` (`cd web && npm run lint`) |
| Formatter | None added (D18). Match the surrounding code: 2-space indents, single quotes, no semicolons in `web/`, semicolons in `server/` |
| Types | `tsc` strict: `cd server && npm run typecheck`; `cd web && npx tsc --noEmit -p tsconfig.app.json` (`tsc -p .` in `web/` checks nothing) |
| Tests | `node:test` only; no Jest or Vitest |
| Pre-commit | None. `scripts/check.sh` before every push; CI checks commit messages |
| DRY | One `monthView()`, one write helper (`budgetBatch`), one guard, one `seal.ts`. The web copy of `math.ts` is the one allowed duplicate, and a test keeps it identical (D15) |
| Comments | Say why: business rules, Plaid quirks, Workers limits. Each file starts with a short comment saying what it does and the rules it keeps, as Kinwall files do |
| Public functions | A JSDoc line on exported functions in `server/src/budget/` and `web/src/budget*.ts`: what it returns, and what it throws |
| Inputs | Every route validates with zod-openapi schemas from `budget/types.ts`. Never trust ids, amounts or months from the client |
| Least privilege | The guard runs before every handler. Handlers never re-check access in their own way |
| Secrets | Env only. Fakes in tests look fake (`access-sandbox-fake-0001`) |

Kinwall's own rules (AGENTS.md) still apply in full: plain words, `t()`, touch-first, 44px
targets, light and dark, no color-only signals, the demo family only, docs in the same commit,
Conventional Commits.

## 5. Test-driven development

Follow `.ai/AI-tdd-methodology.md` and test plan section 1.

| Test-driven (Red, Green, Refactor) | Checked by eye |
|---|---|
| `math.ts`, `classify.ts`, `apply.ts`, `transfers.ts`, the access decision, `seal.ts`, PIN and session rules, every route's answers and errors, `sync.ts`, `webhook-verify.ts`, `export.ts`, web `budget.ts`, `budget-session.ts`, `budget-api.ts` | Layout and styling of the `Budget*.tsx` screens and `budget.css` |

For each sub-task:
1. List its cases from the test plan.
2. Write one failing test and see it fail for the right reason.
3. Write the least code that passes.
4. Refactor with everything green.
5. Repeat.
6. Run `scripts/check.sh` and `scripts/budget-coverage.sh`, then commit.

The test ids for each task are in test plan section 3. Write the Appendix A scenario tests
(`budget-scenarios.test.ts`) as soon as their release's pieces exist. They're the acceptance
tests, and a failing one blocks the release.

## 6. File structure

```text
server/
  migrations/9001_budget.sql            all Budget tables and indexes (T1.2)
  src/budget/
    types.ts         zod schemas and row types; the API contract (T1.3)
    seal.ts          sealText / openText / textMac, cached key (T1.4)
    guard.ts         decideAccess() (pure) + middleware + session check (T1.5, T1.6, T2.2)
    db.ts            budgetBatch(), updateVersioned(), rev bump (T1.8)
    pin.ts           Budget PIN (T2.1)
    session.ts       Budget sessions (T2.2)
    math.ts          monthView() and money helpers, pure (T3.1)
    classify.ts      merchant rules and split checks, pure (T3.2, T3.3)
    starter.ts       starter groups and categories (T4.1)
    plaid.ts         the Plaid client (T7.1)
    connect.ts       Hosted Link sessions, exchange, duplicates, matching (T8.x)
    apply.ts         applying one sync page, pure (T9.1)
    transfers.ts     transfer and card-payment matching, pure (T9.2)
    sync.ts          runBudgetSync(): one page per run (T9.3)
    webhook-verify.ts  Plaid webhook JWT checks (T9.6)
    export.ts        export and import (T11.1)
  src/routes/
    budget.ts               router, guard, /access, /settings, /rev, delete-all (T1.6)
    budget-session.ts       /session/*, /pin (T2.x)
    budget-plan.ts          /setup, groups, categories, months, plans (T4.x)
    budget-transactions.ts  transactions and rules (T5.x)
    budget-plaid.ts         connect, connections, webhook (T8.x, T9.x)
  test/
    budget-helpers.ts       setupBudget, callers, plaidFake, … (T0.1)
    budget-*.test.ts        see test plan section 3
    fixtures/budget/*.json  hand-written Plaid replies
web/
  src/
    Budget.tsx  BudgetPlan.tsx  BudgetTransactions.tsx  BudgetSortSheet.tsx
    BudgetRules.tsx  BudgetCategories.tsx  BudgetLock.tsx  BudgetAccounts.tsx
    BudgetSettingsSection.tsx
    budget-api.ts  budget-session.ts  budget.ts  budget-math.ts  mock-budget.ts  budget.css
  test/budget*.test.ts
docs/
  using/budget.md
  settings/ (feature switch, start month, Budget PIN)
  self-hosting/configuration.md, cloudflare.md (Plaid keys, the second cron)
  your-data/privacy.md, export-import.md, deleting-everything.md
scripts/budget-coverage.sh   fork-only (T0.1)
```

**Shared upstream files Budget edits.** Keep each edit to a few lines, and list it in `FORK.md`:
- server: `app.ts`, `auth.ts`, `worker-migrations.ts`, `routes/settings.ts`, `schemas.ts`,
  `routes/security-events.ts`, `routes/quiet-pin.ts` (one export), `env.ts`, `entry.ts`,
  `worker.ts`, `node.ts`, `routes/data.ts`;
- `wrangler.toml`;
- web: `App.tsx`, `api.ts`, `types.ts`, `featureConfig.ts`, `icons.tsx`, `Settings.tsx`
  (one import);
- `web/test/screen-loading.test.ts` (one line);
- the English translation catalogs the i18n check reads.

## 7. Naming conventions

| Thing | Convention | Example |
|---|---|---|
| Tables | `budget_` + plural snake case | `budget_transactions` |
| Columns | snake case; money as `*_cents` integers; times `*_at` (ISO); days `date` (`YYYY-MM-DD`); months `*_month` (`YYYY-MM`) | `amount_cents`, `budget_month` |
| Settings keys | `budget` + camel case | `budgetStartMonth` |
| Routes | `/api/budget/…`, plural nouns, kebab case | `/api/budget/transactions/{id}/unlink` |
| JSON fields | camel case; money as `…Cents` integers, never floats or strings | `plannedCents`, `needsReview` |
| Server modules | `server/src/budget/<noun>.ts` | `transfers.ts` |
| Web files | Screens `Budget<Thing>.tsx`; logic `budget-<thing>.ts`; CSS classes `.budget-…` | `BudgetSortSheet.tsx`, `.budget-bar` |
| Tests | `budget-<area>.test.ts`; test names say the behavior in plain words | `'a pending charge counts zero until it posts'` |
| Security events | `budget.<what>` | `budget.pin_failed` |
| Commits | `type(budget): summary` | `feat(budget): match card payments` |
| Words people see | Plain family words | "bank connection", "Not in budget", "To sort", "Needs review", "Left to budget" |
| Words people never see | Plaid's and the code's words | "Item", "excluded", "state", "allocation", "cursor" |

**One meaning per word.** The same words are used everywhere, in code, API and UI:
- "pending" and "posted" for the transaction's status;
- "sorted" for categorized or Not in budget;
- "parts" in the UI and `splits` in code;
- "rule" for a merchant rule;
- "connection" for a Plaid Item.

## 8. Error handling

- **One answer shape.** `{ error }` with English text from `stored('error', …)`, which Kinwall's
  middleware translates. Add new strings to the server catalog the i18n check reads.
- **Status codes:**
  - 400: invalid input, with the plain reason (the parts don't add up, or an income category
    was given money out);
  - 401 `{ error, locked: true }`: a Budget session is needed or has ended;
  - 403: refused by the guard, or deleting an imported row;
  - 404: the feature is off, or the row doesn't exist;
  - 409 `{ error, current, changedBy }`: a version conflict;
  - 429: rate limited, with the wait;
  - 500: an unexpected error, with Kinwall's generic message and a reference.
- **Plaid failures.** `plaid.ts` throws `PlaidError { code, type, status }` only.
  - `sync.ts` maps the code to the connection status machine (design, R4).
  - Routes map it to the plain messages in the design's "Error handling" table.
  - A Plaid code is never shown to people.
- **Fail closed.** No `ENCRYPTION_KEY`, an unknown caller kind, an unexpected Plaid answer or a
  failed signature check → refuse or skip, and store nothing.
- **Partial work is impossible by construction.** Every change is one `db.batch()`. Anything
  that can't fit in one batch (the import) records where to resume in the same batch.
- **Best effort only where the requirements say so:** removing a connection at Plaid on
  disconnect and on delete-all (R4.7, R16.3). Even then the local token is wiped.

## 9. Logging and monitoring

- **Never log** request or response bodies, amounts, merchant names, descriptions, notes, PINs,
  session tokens, Plaid tokens or Plaid error bodies (R17.5). The log sentinel test (PR-02)
  enforces this, so keep it passing.
- **May log**, through the existing logger at its existing levels:
  - a connection's internal id and Plaid error **code** when an import fails;
  - counts (rows applied, pages left);
  - timings;
  - "webhook rejected: bad signature" (no body).
- **Security activity** uses Kinwall's existing family security log (`security-events.ts`):
  - `budget.opened`: device, and the grown-up when a passkey was used;
  - `budget.pin_failed`: once per run of wrong tries;
  - `budget.pin_set` and `budget.pin_removed`.
- **Health is visible in the app, not in a dashboard.** Each connection shows its status, its
  last check time and "Having trouble" after 3 failures (R4). There are no push notifications or
  webhooks (R17).
- **Operational checks** for the person running the server:
  - `wrangler tail` shows the counts and codes above;
  - the Cloudflare dashboard shows cron runs, CPU per invocation and D1 rows read and written;
  - before each release, compare them with test plan section 6.

## 10. Gotchas and known challenges

These came up during discovery and design. Each one is easy to get wrong.

**Database and Workers**
1. **`db.batch()` is the only atomic unit.** There are no interactive transactions on D1, so
   "read, decide, write" is not atomic. That's why there are version checks
   (`UPDATE … WHERE version = ?`) and the `claimed_until` claim. Never assume a row is unchanged
   between a read and a batch.
2. **A batch counts as one D1 query** toward the 50-per-invocation limit. Gather writes into one
   batch. A loop of single `run()` calls passes on Node and fails on Workers.
3. **10 ms CPU on Workers Free.** Waiting on Plaid or D1 is free; computing isn't.
   - Import the AES key once per isolate (`seal.ts`).
   - Never decrypt in the month view.
   - Seal once per row (one `details` blob).
   - Drop out-of-range rows before sealing.
   - Avoid large `JSON.stringify`/`parse` round trips.
4. **Migrations are applied by name, in name order.** On an existing database, upstream's future
   `0157_…` runs after `9001_…`. So:
   - Budget tables must not depend on upstream tables changing. Store member and key ids as
     plain `TEXT` with no foreign key to upstream tables.
   - Never edit a landed migration; add `9002_…`.
   - Register each one in `worker-migrations.ts`, which `migrate.test.ts` enforces.

**Access**
5. **Display keys are denied by default** (`DISPLAY_ALLOWED` in `auth.ts`). Without the
   `^/api/budget/` entries, a wall never reaches the guard. With them, everything depends on the
   guard. Mount it with `use('*')` on the Budget router **before** mounting the child routers,
   and rely on GU-01 to prove no route skips it.
6. **`finishPasskeyLogin` always creates a 30-day full-access sign-in.** Never call it for a
   Budget unlock. Reuse only the WebAuthn verification step, with its own challenge kind
   (`budget_challenge`) (SE-15).
7. **`ownDevice()` / `deviceOwner()`** return an owner id, not a decision. The guard must also
   check the key's scope and kind (D4). A `grownup` display key owned by Alex is **denied**
   (AC-10).
8. **The Plaid webhook is the only public Budget route.** Add exactly that path to
   `PUBLIC_PATH`. Read the raw body with `c.req.text()` **before** parsing, because the body
   hash is over the raw bytes.

**Privacy**
9. **`bus.emit()` sends to catch-all webhooks.** Budget code never calls it, nor any shared
   helper that calls it. Writing `budget*` settings keys through the shared settings route could
   emit a settings change, so write them with direct SQL in `budget/db.ts`.
   - `readSettings()` reads every key: check that its returned object never includes
     `budget*` keys (PR-04).
   - Check that the generic settings `PATCH` can't write them.
10. **The web offline cache.** `get()` caches paths that match `CACHEABLE` in `web/src/api.ts`.
    Budget isn't in it today. Never add it, and always use `req` (exported as `request`) in
    `budget-api.ts` (WA-01, WA-02).
11. **Plaid's `client_user_id`** is the random `budgetPlaidUserId` setting, never a member id,
    name or email.

**Plaid**
12. **Amounts are dollars as floating-point numbers.** Convert once:
    `Math.round(Number(amount) * 100)`. Keep Plaid's sign (positive = money out). Never do
    money math in floats anywhere else.
13. **The budget month** comes from `authorized_date ?? date`, as strings. Never convert
    through `Date`, which shifts days across timezones.
14. **Pending → posted can arrive in either order, on different pages** (AP-10, AP-11). The
    tombstone is what makes the order irrelevant. Don't "simplify" it away.
15. **`TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION`** means restart from the cursor saved at the
    start of that update (`update_start_cursor`), not the last page's cursor.
16. **`days_requested` is set when the link is created** and can't be changed later. Compute it
    per D20 in `connect.ts`.
17. **Hosted Link must open in the system browser.** In the web app that's a new tab
    (`target="_blank" rel="noopener"`, as `Settings.tsx` does for external links). Inside
    Kinwall's native app shells, check how they open `_blank` links before T10.1. If they open
    inside the WebView, OAuth banks (Chase, Wells Fargo) can break (Risk 2). MN-21 verifies it.
18. **Sandbox and production Items are separate.** Store `env` on each connection and refuse a
    mismatch before any call (PC-02).

**Product**
19. **Starter names** are `msg()` constants, saved in the family's language at setup
    (`tm(lang, name)`). After that they're the family's own names, and translation no longer
    applies to them.
20. **Currency.** The requirements assume one currency (USD). If Plaid reports an account in
    another currency, don't guess. Raise it before Release 2 ships (open item 2 below).
21. **The slot counter only goes up.** Duplicates, disconnects and delete-all never lower it
    (D8, CN-10, HE-09).

**This machine**
22. **Node 24, not the default 26.** Prefix commands with
    `PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH"` for CI parity.
23. **`grep` is ugrep in the interactive shell.** Complex patterns fail with false "no matches".
    Use `/usr/bin/grep -E` for searches that matter, such as leak checks.

## 11. Agent briefing

Use this as the prompt for each lane's agent (lanes are in [3-tasks.md](3-tasks.md)). Fill in
the lane and its tasks.

> You are implementing lane **[X]** of the Budget feature in Walkup HQ, a Kinwall fork, in the
> worktree `../kinwall-budget-[x]` (made with `scripts/new-feature.sh budget-[x]`).
>
> Read first:
> - `AGENTS.md`, `FORK.md` and `docs/contributing/development.md`;
> - the spec in `specs/household-finance/` (requirements, design, tasks, test plan,
>   implementation notes);
> - the steering files in `/Users/dustinwalkup/personal/walkup-hq/.ai/` (gitignored, so not in
>   your worktree): `AI-coding-standards.md` and `AI-tdd-methodology.md`.
>
> Do tasks **[list]**, in order, test-first, using the test ids the test plan gives for each
> task. Only create or edit the files your lane owns (tasks, "Parallel work"). If you need a
> change outside them, stop and report it instead of making it.
>
> Each sub-task is one commit, `type(budget): summary` with docs in the same commit, after
> `scripts/check.sh` and `scripts/budget-coverage.sh` pass. Use Node 24.
>
> **Do not push and do not merge to `main`.** Finish by reporting: the commits, the tests added
> (by test id), anything you couldn't do, and any place where the spec was unclear or wrong.

The lead reviews each lane's full diff against the spec, then rebases it onto `main`, runs the
checks, and lands it (AGENTS.md "How to work here"). The lead only pushes to the remote or
deploys with the owner's approval.

## 12. Implementation checklist

### Every sub-task (definition of done)

- [ ] Failing tests written first (test plan ids), now passing
- [ ] Only the lane's files changed, plus named shared edits of a few lines each
- [ ] Words through `t()`/`stored()`/`msg()`; plain family words; no hard-coded copy
- [ ] No `emit()`, no body logging, no `get()` for Budget, no unsealed text at rest
- [ ] Docs updated in the same commit where people will notice the change
- [ ] UI: checked at phone, phone landscape, tablet and wall, light and dark; 44px targets;
      never color only
- [ ] `scripts/check.sh` and `scripts/budget-coverage.sh` pass on Node 24
- [ ] One Conventional Commit, `type(budget): …`

### Release 1: Manual budget (tasks 0–6)

- [ ] Spec committed; agents briefed with the `.ai/` path
- [ ] Lane A landed: switch, migration, types, encryption, guard, route × caller test, write helper
- [ ] Lanes B, C, D and E landed
- [ ] Release 1 Appendix A scenarios and journeys JO-01 and JO-02 pass
- [ ] Manual checks MN-01 to MN-11 at every size and theme
- [ ] `docs/using/budget.md`, `docs/settings/`, `docs/your-data/privacy.md` and `FORK.md` updated
- [ ] Owner approves the push and deploy

### Release 2: Bank import (tasks 7–10)

- [ ] Plaid sandbox keys in `.dev.vars`; a free cron trigger confirmed on the account
- [ ] Lanes F, G and H landed
- [ ] Sandbox contract test SB-01 and benchmark BE-01 pass
- [ ] Release 2 scenarios and journeys JO-03 and JO-04 pass
- [ ] Real Chase check (MN-21) on phone, tablet and laptop; then Wells Fargo (MN-22)
- [ ] Manual checks MN-12, MN-20, MN-23 to MN-25
- [ ] Production Plaid keys set with `wrangler secret put` only after MN-21 passes
- [ ] Owner approves the push and deploy

### Release 3: Backup and hardening (task 11)

- [ ] Lane I landed
- [ ] Journey JO-05 passes; export contains no credentials (EX-02)
- [ ] Final privacy, cost and quota tests (PR, CO) pass
- [ ] `FORK.md` lists every shared file Budget touches
- [ ] Owner approves the push and deploy

## 13. Open items to watch

These aren't blockers for starting Release 1.

1. **Plaid Trial and OAuth banks.** Plaid's current page says Trial includes Chase and Wells
   Fargo; one older page disagrees. MN-21 settles it before any production keys.
2. **Accounts in another currency.** Out of scope (R: non-goals). Decide before Release 2
   whether such an account is refused at connect time or left out of the budget.
3. **The native app shells and `_blank` links** (gotcha 17). Check before task 10.1.
4. **Upstream churn.** Kinwall moves fast (about 1,155 commits in 3 months), and the files
   Budget touches are among the busiest. Keep each edit small. After each upstream merge, run
   `scripts/check.sh` and GU-01, which catches a route that lost its guard.
