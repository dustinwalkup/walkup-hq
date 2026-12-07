# Implementation Tasks: Household Finance ("Budget")

Status: **Approved v1** (2026-12-07)
Phase: 3 of 5. Built on [1-requirements.md](1-requirements.md) (approved v5) and
[2-design.md](2-design.md) (approved v3).
References: **R5.11** = Requirement 5, criterion 11. **D19** = design decision 19.
Size: **S** about an hour or two, **M** half a day, **L** a full session.

## How to work these tasks

Every task follows the same loop. These rules come from AGENTS.md and the design, and apply to
every task below even where a task doesn't repeat them.

1. **Test first.** Write the failing test named in the task, then the code, then tidy up.
   - Server tests go in `server/test/budget-*.test.ts` (`node:test` against `app.request()`).
   - Web logic tests go in `web/test/budget*.test.ts`.
   - UI is checked by eye in the demo build (`VITE_MOCK=1 npm run dev`), at 390×844, 1024×768
     and 1366×1024, in light and dark, and in phone landscape.
2. **Docs in the same commit** when people will see the change. That means `docs/using/budget.md`,
   `docs/settings/`, `docs/self-hosting/configuration.md` or `docs/your-data/` (R21.4).
3. **Words through `t()`.** Every word people read goes through `t()`/`tn()`/`msg()` (R20.5).
   Use the plain words from R20.4: "bank connection", "Not in budget", "Left to budget". Never
   use "Item", "excluded" or "allocation" in the UI.
4. **No leaks.** Budget code never calls `bus.emit()`, never logs a request or response body,
   and never uses the web `get()` (it goes through the offline cache) (R17).
5. **Run `scripts/check.sh` and keep it green** before a task is done. One task (or sub-task)
   is one commit: `feat(budget): …`, `test(budget): …`, `fix(budget): …`.
6. **Stay in `budget*` files.** Edit a shared upstream file only where the task names it, and
   keep that edit to a few lines (R21.1).

### Before the first task (not code, so not in the list)

- Commit `specs/household-finance/` to `main`. Worktrees from `scripts/new-feature.sh` contain
  only committed files, so agents in other worktrees can't see the spec otherwise.
- `.ai/` is gitignored. Give every agent the absolute path
  `/Users/dustinwalkup/personal/walkup-hq/.ai/` together with the spec.
- Create a Plaid sandbox account and put its keys in `server/.dev.vars` (never committed) before
  Release 2.
- Plaid's Trial plan with a real Chase connection is checked by hand at the start of Release 2
  (design, Risks 2 and 3). That is a manual check, so it isn't a task here.

### Tooling (D18)

The project already has every tool the coding standards ask for: `oxlint` (lint), `tsc` strict
(types), `node:test` (tests), `scripts/check.sh` (the all-in-one check) and
`.github/check-commits.sh` (CI). Task 0.1 only confirms that baseline and records the fork's
commit scope. No formatter or pre-commit hook is added, because it would reformat upstream files.

## Parallel work: lanes for agents

Each lane is one agent in its own worktree (`scripts/new-feature.sh budget-<lane>`). Lanes
never share a file. A lane starts when the tasks it depends on are on `main`, and lands its work
on `main` (rebase, `scripts/check.sh`, push) before the next lane that depends on it.

| Lane | Tasks | Files it owns | Starts after |
|---|---|---|---|
| **A: foundation** | 0, 1 | Every shared upstream edit for Release 1 (`app.ts`, `auth.ts`, `worker-migrations.ts`, `settings.ts`, `schemas.ts`, `security-events.ts`), `9001_budget.sql`, `budget/types.ts`, `budget/seal.ts`, `budget/guard.ts`, `budget/db.ts`, `routes/budget.ts` | — |
| **B: sign-in** | 2 | `budget/pin.ts`, `budget/session.ts`, `routes/budget-session.ts`, the `verifyPin` export in `quiet-pin.ts` | 1 |
| **C: plan** | 3, 4 | `budget/math.ts`, `budget/classify.ts` (rules part), `budget/starter.ts`, `routes/budget-plan.ts`, `web/src/budget-math.ts` | 1.3 (pure tasks 3.x), 1 (task 4) |
| **D: transactions** | 5 | `routes/budget-transactions.ts` | 1 and 3.2–3.3 |
| **E: web** | 6 | Every `web/src/Budget*.tsx`, `budget*.ts`, `budget.css`, `mock-budget.ts`, and the web shared-file edits | 1.3 (works on the mock); 2, 4 and 5 before 6.9 |
| **F: bank connect** | 7, 8 | `budget/plaid.ts`, `budget/connect.ts`, `routes/budget-plaid.ts`, the Release 2 shared edits (`env.ts`, `entry.ts`, `worker.ts`, `node.ts`, `wrangler.toml`) | Release 1 |
| **G: import** | 9 | `budget/sync.ts`, `budget/apply.ts`, `budget/transfers.ts`, `budget/webhook-verify.ts` | 3 (pure tasks 9.1–9.2); 7 (task 9.3 onward) |
| **H: web accounts** | 10 | `web/src/BudgetAccounts.tsx` and the Release 2 parts of `mock-budget.ts` | 7.1 (mock first) |
| **I: backup** | 11 | `budget/export.ts`, the `data.ts` edit, delete-all | Release 2 |

Lanes B, C, D and E can run at the same time once lane A has landed. So can F, G and H in
Release 2.

---

## Release 1: Manual budget

- [ ] 0. Baseline and setup _(lane A, S)_
  - [ ] 0.1 Confirm the baseline and record the commit scope
    - Run `scripts/check.sh` on a fresh worktree and fix nothing upstream. If it fails, stop and
      report it.
    - Add a "Fork-only" note to `FORK.md`: the commit scope `budget`, migrations `9xxx`, and the
      list of shared files Budget touches (filled in as tasks land).
    - Check that `echo "feat(budget): x" | .github/check-commits.sh` passes.
    - Add the fork-only `scripts/budget-coverage.sh`. It runs the Budget server and web tests with
      Node's built-in coverage (`--experimental-test-coverage`, limited to Budget files) and
      fails below the goals in the test plan, section 2.
    - Add `server/test/budget-helpers.ts` with `setupBudget()`, `callers()` and `plaidFake()`
      (test plan, section 4). Later tasks extend it.
    - _Requirements: 21.1, 21.3_

- [ ] 1. Foundation: switch, schema, encryption and the guard _(lane A)_
  - [ ] 1.1 Add the `features.budget` switch, off by default _(S)_
    - Tests first: the default is `false` for new and existing families; the setting round-trips
      through the settings API.
    - Edit `settings.ts`/`schemas.ts` (server) and `types.ts`/`featureConfig.ts` (web). The label
      is "Budget".
    - Docs: `docs/settings/` feature list.
    - _Requirements: 1.1, 1.2, 1.6_
  - [ ] 1.2 Write migration `9001_budget.sql` with every table and index in the design _(M)_
    - Tests first: the migration applies to a new database and to a copy of the current schema;
      every index in "Data models" exists; `migrate.test.ts` still passes once it is registered
      in `worker-migrations.ts`.
    - Include the CHECK constraints (plan range, part not zero) and the partial unique index on
      active category names.
    - _Requirements: 21.2, 7.6, 8.2; design D13, D17, Data models_
  - [ ] 1.3 Define Budget types and zod schemas in `budget/types.ts` _(S)_
    - Row types, API request and response schemas, the `access` values
      (`direct | session-required | denied`), and the shared error shapes (409 conflict,
      401 `locked`).
    - Web lanes build their mock against these, so land this early.
    - _Requirements: 2.9, 2A.8; design API_
  - [ ] 1.4 Add `budget/seal.ts`: encrypt text with a cached key _(M)_
    - Tests first:
      - round trip;
      - the output is the `enc:v1:` format that `crypto.ts` can open;
      - opening with the wrong AAD (another row or column) fails;
      - refuses to seal without `ENCRYPTION_KEY`, and stores nothing in that case;
      - `textMac()` is stable for case and spacing differences.
    - Import the AES key once per isolate.
    - _Requirements: 18.2, 18.3; design D6_
  - [ ] 1.5 Write the access decision as a pure function, with the full matrix _(M)_
    - Tests first: one case per row of the design's authorization matrix, plus the D4 conditions:
      - full-access key + grown-up owner → `direct`;
      - full-access key with no owner, or a shared owner → `session-required`;
      - a display key whose owner is a grown-up → decided by its kind (`grownup`, `kid` and
        `widgets` → `denied`; `wall` → `session-required`);
      - the owner is a kid, or an archived member → not `direct`;
      - a connected app, a media token, or an automation key with no grown-up owner → `denied`;
      - `ADMIN_API_KEY` → `direct`.
    - _Requirements: 2.1–2.5, 2.7; design D4_
  - [ ] 1.6 Add the Budget router, the guard middleware and `GET /access` _(M)_
    - Tests first:
      - every route answers 404 while the switch is off;
      - `/access` answers for every signed-in key;
      - a `denied` caller gets 403 and never reaches a handler;
      - `session-required` without a session gets 401 `locked`.
    - Edit `auth.ts`: `DISPLAY_ALLOWED` rules for `^/api/budget/`, so display keys reach the
      guard. Edit `app.ts`: register `routes/budget.ts`, which mounts the three empty child
      routers (`budget-session.ts`, `budget-plan.ts`, `budget-transactions.ts`) so lanes B–D
      only add to their own file.
    - _Requirements: 1.3, 2.4–2.6, 2A.8; design D2_
  - [ ] 1.7 Add a route × caller test that covers every Budget route automatically _(M)_
    - Read every `/api/budget` route from the OpenAPI registry and call it as each caller kind.
      Assert the result matches the matrix. A route added later is covered with no test change,
      and a route missing from the registry fails the test.
    - _Requirements: 2.6, 2.4, 2.5_
  - [ ] 1.8 Add `budget/db.ts`: one write helper with the change counter and version checks _(M)_
    - `budgetBatch()` adds the `budgetRev` bump to every write batch. `updateVersioned()` runs
      `UPDATE … WHERE version = ?` and returns 409 with the current row and "[name] changed this
      since you opened it".
    - `GET /rev`. `/settings` (start month, `connectionsUsed`/`connectionLimit`, whether Plaid is
      configured).
    - Tests first: a write bumps the counter once; a stale version gets 409 naming who changed
      it; no outgoing webhook is queued after a write.
    - _Requirements: 2.8, 2.9, 7.7, 17.1; design D13, D14_

- [ ] 2. Grown-up sign-in on shared devices _(lane B)_
  - [ ] 2.1 Add the Budget PIN: set, change and remove _(M)_
    - Tests first:
      - `PUT /pin` and `DELETE /pin` work only from a `direct` caller, never inside a Budget
        session;
      - at least 6 digits;
      - stored as a salted PBKDF2 hash, never returned, never exported;
      - writes a `budget.pin_set` or `budget.pin_removed` security event.
    - Add a `verifyPin` export beside `hashPin` in `quiet-pin.ts`, with no other change.
      Register the security event kinds in `security-events.ts`.
    - _Requirements: 2A.3, 2A.4, 2A.9_
  - [ ] 2.2 Add Budget sessions: create, check, refresh and end _(M)_
    - Tests first:
      - a session is refused on any other key (bound to the device);
      - it ends after 5 minutes idle, after 30 minutes in total, and after `DELETE /session`;
      - `last_used_at` is refreshed at most every 30 s;
      - only the hash is stored;
      - a reload (no token) is locked.
    - The guard accepts `X-Budget-Session` for `session-required` callers. Purge rows older
      than a day.
    - _Requirements: 2A.6, 2A.7, 2A.8; design D3_
  - [ ] 2.3 Unlock with the PIN, with rate limits _(M)_
    - Tests first:
      - the 6th wrong try on one device within 15 minutes gets 429 with the wait time;
      - 21 wrong tries across devices are refused family-wide;
      - one `budget.pin_failed` event per run of tries, without the PIN;
      - a `budget.opened` event on success;
      - a `denied` caller (a kid's tablet) is refused even with the right PIN.
    - _Requirements: 2A.2, 2A.5, 2A.9, 2.4_
  - [ ] 2.4 Unlock with a passkey _(L)_
    - Tests first:
      - the options offer only grown-ups' passkeys (and passkeys with no owner);
      - a kid's passkey is refused;
      - the passkey counter is updated;
      - no `api_keys` row or 30-day sign-in is created;
      - `budget.opened` records which grown-up.
    - Use `webauthn_challenges` with `kind = 'budget_challenge'`. Reuse the verification code in
      `passkeys.ts` without changing it.
    - _Requirements: 2A.2, 2A.6, 2A.9_
  - [ ] 2.5 Prove a Budget session opens nothing else _(S)_
    - Tests for the Appendix A sign-in scenarios:
      - a wall screen with an open Budget session is still refused a parent-only setting;
      - the wall screen's own sign-in can't reach budget data;
      - Leo's tablet is refused whatever happens elsewhere.
    - _Requirements: 2.4, 2A.6; Appendix A_

- [ ] 3. Budget math and rules, pure and shared _(lane C; can start once 1.3 has landed)_
  - [ ] 3.1 Implement `math.ts`: month view accounting _(L)_
    - Tests first, one per rule in "Month view accounting", plus the Appendix A "Counting money"
      scenarios:
      - pending counts zero in every total and feeds only the pending line, whether it is
        sorted into one category, into parts, or into Not in budget;
      - posted counts its posted amount once;
      - a row in review counts its parts plus `amount − parts` as Needs review;
      - refunds make spent go down and show "[amount] back" below zero;
      - income received;
      - Left to budget and its three states;
      - "[amount] over";
      - group totals;
      - `budgetMonthOf()` uses the authorized date, then the date;
      - whole cents only.
    - _Requirements: 6.2, 6.3, 6.6, 6.7, 8.3, 8.4, 8.6, 9.1–9.4, 9.7, 9.8, 13.2–13.4; design D19_
  - [ ] 3.2 Implement merchant rules in `classify.ts` _(M)_
    - Tests first:
      - "is" and "contains", ignoring case, on merchant or description;
      - an optional account;
      - the first match in order wins;
      - a rule never touches a row sorted by a person;
      - a refund from a merchant lands where its purchases do;
      - a disabled rule (archived category) never matches.
    - _Requirements: 11.1, 11.2, 11.3, 11.6, 11.7_
  - [ ] 3.3 Implement split checks _(S)_
    - Tests first:
      - parts must add up exactly, and the error gives the difference;
      - money out into an income category is refused;
      - a split may combine both;
      - parts may differ from the amount only on a row in review.
    - _Requirements: 10.3, 13.5; design D19_
  - [ ] 3.4 Copy `math.ts` to `web/src/budget-math.ts` _(S)_
    - Add a test that fails when the two files differ, the same way `upkeep-rules.ts` is
      checked.
    - _Requirements: 8.3; design D15_

- [ ] 4. Categories, plans and the month view API _(lane C; after 1 has landed)_
  - [ ] 4.1 Add the starter list and `POST /setup` _(S)_
    - Tests first:
      - the starter list matches R7.1 exactly, with the names as `msg()` constants;
      - "start empty" creates only one income group;
      - running setup twice does nothing the second time.
    - _Requirements: 7.1, 7.3_
  - [ ] 4.2 Add groups and categories: create, rename, reorder, move, emoji, archive, delete _(M)_
    - Tests first:
      - deleting a category with no transactions or plans deletes it;
      - a used one is archived instead, and stays visible in past months;
      - an active duplicate name in a group is refused;
      - the last income group can't be removed;
      - archiving turns its rules off;
      - stale versions get 409.
    - _Requirements: 7.2–7.6, 11.6, 2.9_
  - [ ] 4.3 Add the start month setting _(S)_
    - Tests first: it defaults to the month Budget was turned on; it can be at most one month
      earlier; months before it aren't offered.
    - Docs: `docs/settings/` (start month).
    - _Requirements: 7.7, 8.1_
  - [ ] 4.4 Add the month view, start-a-month and plans _(L)_
    - Tests first:
      - `GET /months/{m}` returns the 4 reads from one batch, with no decryption;
      - "Copy last month's plan" and "Start from zero";
      - `PUT` a plan with a version, 409 on a stale one;
      - past months can be edited;
      - a query-plan test shows every read uses its index;
      - a month with 1,000 transactions answers within the time limit.
    - _Requirements: 8.1–8.7, 9.1–9.6, 19.2, 19.5_

- [ ] 5. Transactions and rules API _(lane D)_
  - [ ] 5.1 Add manual transactions _(M)_
    - Tests first:
      - create, edit and delete a manual one, labeled "Added by hand", with "Added by" saved;
      - the description and note are sealed in the database (read the raw row);
      - an imported transaction can't be deleted (403);
      - the money in/out sign is stored the way Plaid stores it.
    - _Requirements: 14.1–14.3, 2.10, 18.2_
  - [ ] 5.2 Add sorting: category, parts, Not in budget, note, month, back to Uncategorized _(L)_
    - Tests first:
      - one category counts the whole amount;
      - parts must add up (3.3);
      - Not in budget leaves every total;
      - a note over 500 characters is refused;
      - moving the month works only one month either way;
      - back to Uncategorized works;
      - fixing the parts of a row in review clears it, and the one-tap "add the difference to a
        part" request works;
      - sorting a pending row ahead of time works and it still counts zero;
      - a stale version gets 409;
      - the row is recorded as sorted by a person.
    - _Requirements: 10.2–10.6, 10.8, 6.4, 6.7, 9.7, 2.9_
  - [ ] 5.3 Add the transaction list and search _(M)_
    - Tests first:
      - newest first, in pages of 50;
      - filters for Uncategorized, Needs review, Pending, account and category;
      - search finds description, merchant and note text, and is case-insensitive;
      - no unencrypted copy is written anywhere (check the raw tables after a search);
      - a `denied` caller can't search.
    - _Requirements: 10.1, 18.2_
  - [ ] 5.4 Add merchant rules and "Always put X in Y" _(M)_
    - Tests first:
      - create, edit, reorder and delete, with the pattern sealed;
      - the preview count matches what apply changes: rows still Uncategorized, plus rows this
        rule sorted before;
      - apply never touches rows sorted by a person;
      - hit counts and the last-hit time;
      - `makeRule` on a sort creates the rule.
    - _Requirements: 11.1–11.5, 10.7, 2.10_
  - [ ] 5.5 Add the privacy tests for Release 1 _(M)_
    - Tests:
      - no outgoing webhook after each kind of Budget write;
      - a log sentinel: a merchant name, amount and note never reach any log (the pattern in
        `medications.test.ts`);
      - MCP calls (`X-Kinwall-Source: mcp`) are refused;
      - snapshot, Board, Newscast, Insights, profiles and notifications contain nothing from
        Budget;
      - error answers carry no internals.
    - _Requirements: 17.1–17.3, 17.5, 17.6_

- [ ] 6. The Budget screen _(lane E; built on the mock first)_
  - [ ] 6.1 Add the API module and the demo mock _(M)_
    - `budget-api.ts` calls through `req` (exported from `api.ts` as `request`), adds
      `X-Budget-Session`, and turns 409 and 401 `locked` into typed errors.
    - `mock-budget.ts` holds demo data for "Our Family" (Alex, Sam, Maya, Leo), covering
      pending, split, review, transfer hint and over-budget cases. Add one dispatch line to the
      `api.ts` mock.
    - Tests first: the `CACHEABLE` pattern doesn't match `api/budget`; the error mapping.
    - _Requirements: 17.4, 21.3, 2.9, 2A.8_
  - [ ] 6.2 Add navigation, the lazy screen and the access hint _(M)_
    - `App.tsx`: nav item, lazy loader, route, `featureRedirect`. `icons.tsx`: a wallet icon and
      a lock icon if missing. Add Budget to `screen-loading.test.ts`.
    - `budgetAccessHint()` in `budget.ts`, tests first:
      - a grown-up's own device → open;
      - a shared device → lock icon and "Locked";
      - a kid's or everyday-access device → no entry;
      - a full-access sign-in with no owner → the hint "Set whose device this is to open Budget
        directly", with a link to that setting.
    - _Requirements: 1.2, 1.3, 1.5, 2A.1, 2.2, 20.7; design D4_
  - [ ] 6.3 Add the lock screen and the in-memory session _(M)_
    - `budget-session.ts`: the token lives in a module variable only; a 5-minute idle timer on
      taps and keys; a 30-minute cap; ends on `SAVER_START_EVENT`, the Night screen, leaving
      the screen or the page being hidden for 5 minutes. Tests for the timers with a fake clock.
    - `BudgetLock.tsx`: PIN pad (44px keys), a passkey button, the wait message, "Lock now". A
      401 `locked` clears every amount from the screen at once.
    - _Requirements: 2A.2, 2A.5, 2A.7, 2A.8, 20.2_
  - [ ] 6.4 Add the Plan tab _(L)_
    - `BudgetPlan.tsx`: month switcher; "Left to budget" banner with its three states in words;
      groups with planned, spent and remaining and a progress bar; "[amount] over" and
      "[amount] back"; the "$40.00 pending" line; income planned vs received; the "To sort: n"
      and "Needs review: n" button; the copy-last-month offer.
    - "Left to budget" updates as a plan changes, using `budget-math.ts`.
    - Check by eye at every size, in light and dark.
    - _Requirements: 8.1–8.6, 9.1–9.6, 6.3, 13.3, 20.1, 20.6_
  - [ ] 6.5 Add the Transactions tab, the sort sheet and adding by hand _(L)_
    - `BudgetTransactions.tsx`: list, filters, search, "Pending", "Needs review", "Added by
      hand" and "Added by [name]" labels in words.
    - `BudgetSortSheet.tsx`:
      - 5 recent categories as one-tap chips, so sorting takes 2 taps;
      - `PickField` for every category;
      - a parts editor with a live difference;
      - Not in budget, note, and move month;
      - "Always put [merchant] in [category]";
      - for a row in review, "Posted at $52.30, not $48.00. $4.30 isn't in a category yet."
        with one chip per part ("Add $4.30 to Groceries");
      - for a hinted row, "Looks like a transfer or card payment" with "Not in budget" first;
      - a 409 reloads the sheet and keeps what was typed.
    - An "Add by hand" sheet. Delete is in the sheet's danger zone and asks
      `Delete “[description]”?`.
    - Tests for `budget.ts` helpers: recent categories, labels.
    - _Requirements: 10.1–10.8, 6.1, 6.4, 6.7, 12.4, 14.1–14.2, 2.9, 2.10, 20.3_
  - [ ] 6.6 Add the category and rule editors _(M)_
    - `BudgetCategories.tsx`: starter setup choice, groups, reorder, move, emoji, archive and
      delete (dialog `Delete “[name]”?`).
    - `BudgetRules.tsx`: list with hit counts, an editor sheet, reorder, "Will change n
      transactions" before applying, and rules that need a new category.
    - _Requirements: 7.1–7.6, 11.1, 11.4–11.6_
  - [ ] 6.7 Add the Budget section in Settings _(S)_
    - `BudgetSettingsSection.tsx`, imported into `Settings.tsx` with one line, the way
      `CommunityCalendars` is: the start month, and the Budget PIN (shown only on a grown-up's
      own device).
    - Docs: `docs/settings/`.
    - _Requirements: 7.7, 2A.3_
  - [ ] 6.8 Refresh live from the other grown-up's changes _(S)_
    - Poll `/rev` every 20 s while the screen is open and reload the open tab when it changes.
      Stop when the screen is closed or locked. Test the polling logic with a fake clock.
    - _Requirements: 2.8; design D14_
  - [ ] 6.9 Connect the screen to the real server and finish Release 1 _(M)_
    - Run the non-mock build against a local server with each lane's routes. Fix the
      differences between the mock and the server.
    - Docs: `docs/using/budget.md` (planning, sorting, rules, the kitchen-screen sign-in);
      `docs/your-data/privacy.md` (what's encrypted, and what never leaves Budget). Update the
      `FORK.md` list.
    - _Requirements: 21.3, 21.4, 20.4, 20.5_

## Release 2: Bank import

- [ ] 7. Plaid client and scheduling _(lane F)_
  - [ ] 7.1 Add `budget/plaid.ts`, the Plaid client _(M)_
    - Tests first, with `fetch` stubbed by recorded-shape fixtures:
      - only the host for `PLAID_ENV` is ever called;
      - a 15 s timeout;
      - `PlaidError` holds the code, type and status, and never body text;
      - no secret or token appears in an error or a log;
      - a connection made in sandbox is refused in production.
    - _Requirements: 18.4, 18.8, 18.9, 17.5_
  - [ ] 7.2 Add the env settings and the Budget schedule _(M)_
    - `env.ts`: `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV`, `BUDGET_CONNECTION_LIMIT`,
      `BUDGET_SYNC_PAGE_SIZE`, `BUDGET_WEBHOOKS`.
    - `wrangler.toml`: a second cron `*/2 * * * *`. `worker.ts`: dispatch on `event.cron`.
      `node.ts`: a 60 s interval. `entry.ts`: `budgetTick()`, which does nothing while the switch
      is off.
    - Tests first: the dispatch calls the right tick for each cron; nothing runs while Budget is
      off.
    - Docs: `docs/self-hosting/configuration.md` and `cloudflare.md` (secrets, the second cron).
    - _Requirements: 5.1, 1.4, 19.1, 19.3; design D5_
  - [ ] 7.3 Add an optional Plaid sandbox contract test _(S)_
    - Runs only with `PLAID_SANDBOX_TESTS=1`, never in CI: create a link token, finish with
      `user_good`, then sync one page.
    - _Requirements: 3.1, 5.4_

- [ ] 8. Connecting banks _(lane F)_
  - [ ] 8.1 Start a connection with Hosted Link _(M)_
    - Tests first:
      - `POST /connect` asks only for transactions (read-only), with `days_requested` per D20
        (at least 30) and `hosted_link: {}`;
      - it sends a webhook URL only when `BUDGET_WEBHOOKS` is on;
      - the answer holds the Hosted Link URL and never the link token;
      - refused when all slots are used;
      - shows the remaining count at 2 or fewer;
      - rate-limited;
      - refused without `ENCRYPTION_KEY`.
    - _Requirements: 3.1, 3.2, 3.9–3.11, 18.3, 18.6, 18.7; design D1, D20_
  - [ ] 8.2 List the banks already connected before Plaid opens _(S)_
    - Tests first: `GET /connections` returns each bank's name and its accounts' names and last
      4 digits, with status and "Added by". No token, no Plaid id.
    - _Requirements: 3.8, 2.10, 18.1; design D12_
  - [ ] 8.3 Finish a connection _(L)_
    - Tests first for `POST /connect/{linkId}/check`:
      - still waiting;
      - exited → nothing saved, "Your bank wasn't connected.";
      - success → the token is exchanged and sealed, the connection and its accounts are saved,
        and the slot counter goes up;
      - only checking, savings and credit accounts are kept; checking and credit are budget
        accounts by default, savings isn't;
      - a different grown-up's or device's result is refused.
    - `PATCH /accounts/{id}`: the budget-account switch and renaming.
    - _Requirements: 3.3–3.7, 18.1; design D1_
  - [ ] 8.4 Remove a duplicate bank at once _(M)_
    - Tests first:
      - a new connection with the same institution and the same account types and last 4
        digits as an existing one is removed at Plaid, and its token is wiped;
      - the existing connection is untouched;
      - the answer says it was a duplicate and that the slot isn't given back;
      - the slot counter stays up.
    - _Requirements: 3.8, 3.9; design D12_
  - [ ] 8.5 Match new accounts to disconnected ones _(M)_
    - Tests first:
      - exactly one disconnected account with the same bank, type and last 4 digits → attached,
        and the answer says so;
      - none or several → `needs_match`, and nothing is imported until `POST /match`;
      - "A new account" creates one.
    - _Requirements: 3.8a, 15.6_
  - [ ] 8.6 Reconnect a bank that needs sign-in again _(M)_
    - Tests first: update mode reuses the connection; no slot is used; importing resumes from
      the saved cursor; changed accounts are matched as in 8.5.
    - _Requirements: 4.2, 4.3_
  - [ ] 8.7 Handle a server with no Plaid keys _(S)_
    - Tests first: `/settings` says bank connections are unavailable; `/connect` is refused
      with the plain message; manual transactions still work.
    - _Requirements: 3.12_

- [ ] 9. Importing transactions _(lane G)_
  - [ ] 9.1 Apply one page of changes, as pure code (`budget/apply.ts`) _(L)_
    - Tests first, from the design's "Applying one page" steps 1–7 and the accounting cases:
      - a pending row sorted into one category, into parts and into Not in budget, each posting
        with the same and a different amount, with `removed` and `added` on the same page and
        on different pages, in both orders;
      - a single part follows the new amount; several parts keep their amounts, the row goes to
        review, and the difference counts as Needs review;
      - a removed pending row becomes a tombstone that is never counted;
      - a removed posted row is deleted;
      - a modified amount behaves the same as above;
      - replaying the same page gives the same result;
      - rows before the start month are never stored, and an update that moves one there
        deletes it;
      - rules apply to new, unsorted rows only;
      - every update carries the version check, so a person's edit wins.
    - _Requirements: 5.4–5.6, 5.8, 5.9, 6.5–6.9, 10.6, 11.2, 11.3; design D9, D10, D19, D20_
  - [ ] 9.2 Match transfers and card payments, as pure code (`budget/transfers.ts`) _(M)_
    - Tests first:
      - a hinted pair within 5 days is matched as "Card payment" or "Transfer";
      - money arriving on a credit card counts as a hint;
      - equal opposite amounts with no hint are not matched (the Appendix A Venmo scenario);
      - an unmatched hinted row stays Uncategorized with the hint and counts in "To sort";
      - the nearest date wins, then the lowest id;
      - `excluded` is set only for a matched pair;
      - no category total changes because of a match.
    - _Requirements: 12.1–12.4, 12.7, 12.8; design D11_
  - [ ] 9.3 Run one import page per scheduled run (`budget/sync.ts`) _(L)_
    - Tests first, with fixtures:
      - claim one due connection (a second claim at the same time gets nothing);
      - read the context in one batch;
      - write rows, parts, balances, cursor and `budgetRev` in **one** batch (count the
        batches);
      - `has_more` → due again now; done → due in 6 hours, and the tombstones are purged;
      - a mutation error restarts from `update_start_cursor`;
      - a stop in the middle loses nothing.
    - A CPU benchmark test for one page of 50 under Node, with a limit that stands in for
      Workers' 10 ms.
    - _Requirements: 5.1, 5.4, 5.10, 5.11, 19.1, 19.2; design D7, D9, Risk 1, Risk 4_
  - [ ] 9.4 Track connection health _(M)_
    - Tests first, for each arrow in the status diagram:
      - errors that need the grown-up → "Needs you to sign in again";
      - gone → "Bank access removed";
      - 3 temporary failures → "Having trouble", with a backoff of 10 min, then 1 h, then 6 h;
      - the next success → back to up to date;
      - `PENDING_DISCONNECT` shows Reconnect.
    - _Requirements: 4.1, 4.2, 4.4, 19.6_
  - [ ] 9.5 Add "Refresh" _(S)_
    - Tests first: runs one page now; once per connection every 15 minutes; says when it last
      checked; rate-limited.
    - _Requirements: 5.3, 18.6_
  - [ ] 9.6 Receive Plaid webhooks safely _(M)_
    - Tests first, with JWTs signed by a test P-256 key:
      - a valid one only marks the connection due or updates its status;
      - a bad signature, a wrong body hash, an `iat` older than 5 minutes or an `alg` other
        than ES256 is ignored;
      - the key is cached by `kid`;
      - transaction data in the body is never used;
      - rate-limited.
    - `auth.ts`: add the webhook path to `PUBLIC_PATH`.
    - _Requirements: 5.2, 18.5, 18.6_
  - [ ] 9.7 Undo a match, and count savings transfers when chosen _(S)_
    - Tests first: `POST /transactions/{id}/unlink` returns both sides to Uncategorized; a
      transfer into savings can be put in a spending category and then counts.
    - _Requirements: 12.5, 12.6_
  - [ ] 9.8 Disconnect a bank _(M)_
    - Tests first:
      - the token is wiped and importing stops;
      - transactions stay as "disconnected" unless deleting them was chosen;
      - if Plaid's removal fails, the token is still wiped and the answer says the bank may
        still list Kinwall as connected;
      - the slot counter isn't lowered.
    - _Requirements: 4.5, 4.6, 4.7, 3.9_

- [ ] 10. Bank connections on screen _(lane H)_
  - [ ] 10.1 Add the Accounts tab _(L)_
    - `BudgetAccounts.tsx`:
      - each connection with a status chip in words, accounts with last 4 digits, the
        budget-account switch, "Added by", and "Last updated";
      - "[n] of 10 bank connections used";
      - Connect:
        - first the connected banks, with their account names;
        - then the remaining count when 2 or fewer are left;
        - then Hosted Link, opened in the system browser, never in the app's WebView;
        - then "Waiting for your bank…" while polling;
      - the duplicate-removed message, saying the slot isn't given back;
      - the account-matching sheet;
      - Reconnect, Refresh, and Disconnect (dialog `Disconnect “[bank name]”?`, with the
        delete-transactions choice in its body).
    - Add the Release 2 mock flows to `mock-budget.ts`.
    - Check by eye at every size, in light and dark.
    - _Requirements: 3.1, 3.3–3.12, 4.1–4.7, 5.3, 19.6, 20.1, 20.6_
  - [ ] 10.2 Show imported rows correctly on the Plan and Transactions tabs _(M)_
    - "Importing…" on a connection; the "Pending" label; "Transfer" and "Card payment" labels
      on matched pairs, with "Undo match"; the transfer hint; "Reconnect" on the Budget screen
      when a bank needs it.
    - _Requirements: 6.1, 5.10, 4.2, 12.5, 12.8_
  - [ ] 10.3 Write the bank docs _(S)_
    - `docs/using/budget.md`: connecting Chase and Wells Fargo, the 10-connection limit and what
      uses a slot, pending charges, transfers. `docs/self-hosting/`: Plaid keys, sandbox vs
      production, webhooks. Update the `FORK.md` list.
    - _Requirements: 21.4_

## Release 3: Backup and hardening

- [ ] 11. Export, delete all and final checks _(lane I)_
  - [ ] 11.1 Add Budget to the family export and import _(L)_
    - `budget/export.ts`, with two calls and the section names added to `data.ts`.
    - Tests first:
      - the export holds the groups, categories, plans, rules, accounts, transactions with
        parts and notes, and the start month;
      - it holds no token, Plaid id, Plaid setting or PIN hash;
      - a connected app's export and import leave Budget out;
      - imported accounts are "Disconnected: reconnect to resume importing";
      - export → import → export gives the same Budget data apart from status.
    - The export screen warns that the file holds bank transactions.
    - Docs: `docs/your-data/export-import.md`.
    - _Requirements: 15.1–15.5, 15.7, 15.8_
  - [ ] 11.2 Reconnect after a restore without duplicates _(M)_
    - Tests first: a reconnected bank's transactions adopt the restored rows with the same
      date, amount and `details_mac`, keeping their parts and notes; nothing is doubled.
    - _Requirements: 15.6, 3.8a_
  - [ ] 11.3 Add "Delete all budget data" _(M)_
    - Tests first:
      - `DELETE /api/budget` removes every connection at Plaid (best effort), wipes every token,
        and deletes all Budget rows and settings except the slot counter;
      - it works while Budget is off;
      - the answer names any bank that couldn't be removed.
    - UI: in the Budget settings danger zone, with the dialog `Delete all budget data?`.
    - Docs: `docs/your-data/deleting-everything.md`.
    - _Requirements: 16.1–16.4; design D8_
  - [ ] 11.4 Harden and finish _(M)_
    - Extend the privacy tests (5.5) to imported data, share links and weekly planning.
    - Purge expired link sessions, Budget sessions and old tombstones on the Budget schedule.
    - A daily-quota test: a typical month of 4 connections and 300 transactions stays far
      below D1's free limits.
    - A final `FORK.md` list of every shared file Budget touches.
    - _Requirements: 17.1–17.6, 18.1, 19.2, 21.1, 21.4_

---

## Requirement coverage

| Requirement | Tasks |
|---|---|
| 1 Feature switch | 1.1, 1.6, 6.2, 7.2 |
| 2 Access | 1.5–1.8, 2.5, 5.1, 5.4, 6.2, 6.5, 6.8, 8.2 |
| 2A Shared-device sign-in | 2.1–2.5, 6.2, 6.3, 6.7 |
| 3 Connect | 8.1–8.7, 10.1 |
| 4 Connection health | 8.6, 9.4, 9.8, 10.1, 10.2 |
| 5 Import | 7.2, 8.1, 9.1, 9.3, 9.5, 9.6, 10.2 |
| 6 Pending | 3.1, 5.2, 6.4, 6.5, 9.1, 10.2 |
| 7 Categories | 4.1–4.3, 6.6, 6.7 |
| 8 Plan | 3.1, 4.4, 6.4 |
| 9 Category view | 3.1, 4.4, 5.2, 6.4 |
| 10 Sorting | 3.3, 5.2, 5.3, 6.5, 9.1 |
| 11 Rules | 3.2, 4.2, 5.4, 6.6, 9.1 |
| 12 Transfers | 9.2, 9.7, 6.5, 10.2 |
| 13 Refunds and income | 3.1, 3.3, 6.4 |
| 14 Manual transactions | 5.1, 6.5 |
| 15 Export and import | 8.5, 11.1, 11.2 |
| 16 Delete all | 11.3 |
| 17 Privacy | 1.8, 5.5, 6.1, 7.1, 11.4 |
| 18 Security | 1.4, 2.1, 5.1, 5.3, 7.1, 8.1–8.3, 9.5, 9.6, 11.4 |
| 19 Free plans and Node | 4.4, 7.2, 9.3, 9.4, 11.4 |
| 20 Interface | 6.2–6.5, 10.1 |
| 21 Upstream | 0.1, 1.2, 6.9, 10.3, 11.4 |
