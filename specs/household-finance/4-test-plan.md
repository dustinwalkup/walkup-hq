# Test Plan: Household Finance ("Budget")

Status: **Approved v1** (2026-12-07)
Phase: 4 of 5. Built on [1-requirements.md](1-requirements.md) (approved v5),
[2-design.md](2-design.md) (approved v3) and [3-tasks.md](3-tasks.md) (approved v1).
References: **R6.7** = Requirement 6, criterion 7. **T5.2** = task 5.2. **D19** = design
decision 19. Test ids such as **AP-04** are defined below.

## 1. Approach

Most of Budget's risk sits in a few rules: what counts in a total, who may open it, and what an
import does to rows a grown-up already sorted. So most of the testing goes there, and runs
without a browser or a network.

| Layer | What it covers | Tool | Runs |
|---|---|---|---|
| **Unit (TDD)** | Pure modules: `math.ts`, `classify.ts`, `apply.ts`, `transfers.ts`, the access decision, `seal.ts`, PIN rules, web helpers and timers | `node:test` | Every commit (`scripts/check.sh`) |
| **Integration** | Each route through `app.request()` against an in-memory SQLite database built from the real migrations; Plaid faked at `fetch` | `node:test`, `node:sqlite` | Every commit |
| **End-to-end (API)** | Whole journeys through the API: set up, plan, connect, import, sort, post, export | `node:test` | Every commit |
| **Contract** | One real round trip against Plaid's sandbox | `node:test`, gated by `PLAID_SANDBOX_TESTS=1` | By hand, before each Release 2 merge |
| **Benchmark** | CPU time of one import page | `node:test`, gated by `BUDGET_BENCH=1` | By hand, before each release |
| **Manual** | Screens at every size and theme, the real bank sign-in, screen readers | Demo build, a real phone and tablet | Each UI task, and before each release |

There is no browser-automation tool in the repo. Adding Playwright or Cypress would add an
upstream-wide dev dependency (D18), so screen behavior is covered this way:

- logic is kept in plain modules (`budget.ts`, `budget-session.ts`, `budget-math.ts`) that
  `node:test` can load;
- the screens are checked by hand against the checklist in section 9.

BDD scenarios (requirements Appendix A) become `node:test` cases whose names are the scenario
titles, written Given/When/Then inside the test (section 7). No Cucumber layer is added, for
the same reason.

### TDD: Red, Green, Refactor

TDD is used wherever the code has rules, following `.ai/AI-tdd-methodology.md`:

- all of the unit layer above;
- every route's guard and error answers;
- the import page application.

For each task in [3-tasks.md](3-tasks.md):

1. **List** the task's cases from the tables below.
2. **Red:** write one test and run it to see it fail for the right reason (not a missing import).
3. **Green:** write the least code that passes.
4. **Refactor** with all tests green.
5. Repeat until the task's list is done, then run `scripts/check.sh`.

Screens themselves (layout and styling) are not test-driven. Their logic is, in `budget.ts` and
`budget-session.ts`.

Each test follows Arrange-Act-Assert, names the behavior in plain words, and makes its own
database. No test depends on another's state or order.

## 2. Environment and commands

- **Node 24** from nvm (`~/.nvm/versions/node/v24.*/bin`), the version the repo pins. The
  default `node` on this machine is 26.
- **Server:** `cd server && npm test` runs `node --test --import ./test/offline.ts`.
  `offline.ts` already blocks real network calls to Open Library. Budget tests block Plaid the
  same way through their fake (section 4).
- **Web:** `cd web && npm test` runs `node --test test/*.test.ts`.
- **Everything:** `scripts/check.sh`. A run with no `ℹ fail 0` summary counts as a failure.
- **One file:** `node --test --import ./test/offline.ts test/budget-apply.test.ts`.
- **Gated runs:**
  - `PLAID_SANDBOX_TESTS=1` needs `PLAID_CLIENT_ID` and `PLAID_SECRET` for the sandbox in the
    environment. They are never committed.
  - `BUDGET_BENCH=1` needs nothing extra.

### Coverage goals

Coverage is a guide, not the goal. The goal is that every rule in the requirements has a test
that fails when the rule breaks (the traceability table in section 10). The numbers:

| Code | Lines | Branches |
|---|---|---|
| Pure modules: `math.ts`, `classify.ts`, `apply.ts`, `transfers.ts`, the access decision in `guard.ts` | ≥ 95% | ≥ 90%, and **100% of the authorization matrix rows** |
| The rest of `server/src/budget/` and `server/src/routes/budget*.ts` | ≥ 85% | ≥ 75% |
| Web logic: `budget.ts`, `budget-session.ts`, `budget-api.ts`, `budget-math.ts` | ≥ 85% | ≥ 75% |
| Overall Budget code | ≥ 80% | — |

Measure with Node's built-in coverage, with no new dependency:

```bash
cd server && node --test --import ./test/offline.ts --experimental-test-coverage \
  --test-coverage-include='src/budget/**' --test-coverage-include='src/routes/budget*.ts' \
  --test-coverage-lines=85 test/budget-*.test.ts
```

Task 0.1 adds this as a fork-only `scripts/budget-coverage.sh` (server and web). It is run
before landing each lane. It isn't added to `scripts/check.sh`, which is an upstream file.

## 3. Test files

New files only, so nothing collides with upstream tests (R21.1). The Budget test helpers live in
`server/test/budget-helpers.ts`. It isn't named `*.test.ts`, so the runner doesn't run it as a
test.

| File | Ids | Tasks |
|---|---|---|
| `server/test/budget-switch.test.ts` | SW | 1.1, 1.6, 7.2 |
| `server/test/budget-migration.test.ts` | MG | 1.2 |
| `server/test/budget-seal.test.ts` | EN | 1.4 |
| `server/test/budget-access.test.ts` (pure decision) | AC | 1.5 |
| `server/test/budget-guard.test.ts` (every route × every caller) | GU | 1.6, 1.7 |
| `server/test/budget-concurrency.test.ts` | CC | 1.8 |
| `server/test/budget-session.test.ts` | SE | 2.1–2.5 |
| `server/test/budget-math.test.ts` | MA | 3.1 |
| `server/test/budget-rules.test.ts` | RU | 3.2, 3.3, 5.4 |
| `server/test/budget-plan.test.ts` | PL | 4.1–4.4 |
| `server/test/budget-transactions.test.ts` | TX | 5.1–5.3 |
| `server/test/budget-privacy.test.ts` | PR | 5.5, 11.4 |
| `server/test/budget-costs.test.ts` (query plans, rows, batches) | CO | 4.4, 9.3, 11.4 |
| `server/test/budget-plaid-client.test.ts` | PC | 7.1 |
| `server/test/budget-schedule.test.ts` | SC | 7.2 |
| `server/test/budget-connect.test.ts` | CN | 8.1–8.7 |
| `server/test/budget-apply.test.ts` (pure page application) | AP | 9.1 |
| `server/test/budget-transfers.test.ts` | TR | 9.2, 9.7 |
| `server/test/budget-sync.test.ts` | SY | 9.3, 9.5 |
| `server/test/budget-health.test.ts` | HE | 9.4, 9.8 |
| `server/test/budget-webhook.test.ts` | WH | 9.6 |
| `server/test/budget-export.test.ts` | EX | 11.1, 11.2 |
| `server/test/budget-delete.test.ts` | DE | 11.3 |
| `server/test/budget-scenarios.test.ts` (Appendix A, end to end) | SN | across releases |
| `server/test/budget-journeys.test.ts` (whole flows) | JO | 6.9, 10.2, 11.4 |
| `server/test/budget-sandbox.test.ts` (gated) | SB | 7.3 |
| `server/test/budget-bench.test.ts` (gated) | BE | 9.3 |
| `web/test/budget.test.ts` (labels, access hint, recent categories) | WB | 6.2, 6.5 |
| `web/test/budget-session.test.ts` (timers) | WS | 6.3 |
| `web/test/budget-api.test.ts` (errors, not cacheable) | WA | 6.1 |
| `web/test/budget-live.test.ts` (polling) | WL | 6.8 |
| `web/test/budget-math-copy.test.ts` | WM | 3.4 |
| `web/test/screen-loading.test.ts` (one line added) | — | 6.2 |

## 4. Test data, fakes and helpers

### Test data

- **The demo family only** (AGENTS.md): "Our Family" with Alex and Sam (grown-ups) and Maya and
  Leo (kids). Banks, merchants and amounts are made up: "Chase checking ••1111", "Chase Visa
  ••2222", "Wells Fargo checking ••3333", "Luigi's", "Costco", "Target", "AMEX EPAYMENT".
- **No real Plaid data** is ever committed. The fixtures are hand-written in the shapes from
  Plaid's API reference, and only include the fields Budget reads (R5.9).
- **Keys:** `ENCRYPTION_KEY` is the all-`A` test key that `upkeep.test.ts` uses. Plaid ids look
  like `item-sandbox-1`, `acc-chk-1`, `txn-0001`. Tokens look like
  `access-sandbox-fake-0001`, so a leak is easy to grep for.
- **Dates** are fixed (the budget starts `2026-12`). Every function that reads the time takes
  `now`, or the test enables `mock.timers` for `Date`.

### `budget-helpers.ts`

| Helper | What it does |
|---|---|
| `setupBudget(opts)` | An in-memory database with every migration, the timezone setting, `features.budget` on (unless `off: true`), the members Alex, Sam, Maya and Leo, and the env (`ADMIN_API_KEY`, `ENCRYPTION_KEY`, optional `PLAID_*`). Returns `req()`, `raw()`, `db`, `env` and `flush()`, in the same shape `upkeep.test.ts` uses |
| `callers(s)` | Creates one sign-in for every row of the authorization matrix and returns their keys by name. **Full-access:** `admin`, `alexOwn`, `samOwn`, `noOwner`, `sharedOwner`, `automation`, `automationAlex`. **Display:** `wall`, `wallAlexOwned`, `kidLeo`, `everydayAlex`, `widgets`. **Other:** `connectedApp`, `mcp`, `media` |
| `openSession(s, key, method)` | Opens a Budget session for a session-eligible key, by PIN or by passkey, and returns the token |
| `plaidFake(s)` | Replaces `fetch` for the two Plaid hosts. Each Plaid path gets a queue of scripted replies (JSON body or Plaid error). Records every call with its path and body, and throws on any unscripted call so a test can't pass by accident. Any other host goes to the previous `fetch` |
| `webhookSink(s)` | Registers an outgoing Kinwall webhook to `https://hooks.example.com` with no event filter (catch-all), and returns what was sent (the `upkeep.test.ts` pattern) |
| `captureLogs(fn)` | Replaces `console.log/info/warn/error/debug` while `fn` runs and returns every line (the `error-messages.test.ts` pattern) |
| `countingDb(db)` | Wraps `env.DB`. Counts `prepare().run/all/first` calls and `batch()` calls, and records the SQL of each |
| `rawRows(s, table)` | `SELECT *` straight from a table, to check what is stored at rest |
| `txn(overrides)` | Builds a Plaid transaction fixture with sensible defaults (posted, money out, `authorized_date` set) |
| `seedMonth(s, n)` | Inserts `n` sorted, unsorted, pending and split rows for a month, for cost and size tests |

### Fakes and stubs

- **Plaid** is faked only at `fetch`, never by replacing Budget's own modules. This keeps
  `plaid.ts` request building and error mapping under test. The fixtures live in
  `server/test/fixtures/budget/`:
  - `link-token-create.json`;
  - `link-token-get-waiting.json`, `-success.json`, `-exit.json`;
  - `item-public-token-exchange.json`;
  - `accounts-get.json` (checking, savings, credit, loan, investment);
  - `sync-*.json`: initial, has_more, pending, posted-with-pending-id, modified, removed,
    mutation-error;
  - `item-errors/*.json`;
  - `webhook-*.json`;
  - `item-remove.json`.
- **Webhook signatures:** the test generates a P-256 key pair with Web Crypto. The fake answers
  `/webhook_verification_key/get` with its public JWK, and the test signs JWTs with the private
  key. This needs no stored key or JWT library.
- **Passkeys:** reuse the test authenticator helpers in `passkeys.test.ts` if they're
  exported. Otherwise build assertions with `@simplewebauthn/server` test patterns already in
  the repo. No real authenticator is needed.
- **Clock:** server code takes `now` where the design gives it one (`runBudgetSync(env, now)`).
  Session expiry uses `mock.timers.enable({ apis: ['Date'] })`. Web timers use `mock.timers`
  for `setTimeout`/`setInterval`.
- **Workers:** tests run on Node. Code that only runs on Workers (cron dispatch on
  `event.cron`) is reached by calling the exported `scheduled()` handler with a fake event.

## 5. Test cases by area

Each table lists the key cases: the happy path, edge cases and errors. A test may cover several
rows.

### 5.1 Switch and schema (Release 1)

| Id | Case | Expect | Req. |
|---|---|---|---|
| SW-01 | A new family, and an existing family after migrating | `features.budget` is `false` | 1.1 |
| SW-02 | Switch off: every `/api/budget` route, as `admin` | 404, except `DELETE /api/budget` | 1.3, 16.4 |
| SW-03 | Switch on, then off | Data is kept; the scheduled tick doesn't import | 1.4 |
| SW-04 | The switch's label and the settings text | "Budget" | 1.6 |
| MG-01 | `9001_budget.sql` on a new database, and on a database at upstream's newest migration | Applies; `migrate.test.ts` passes | 21.2 |
| MG-02 | The schema | Every table, column, index, CHECK and the partial unique index in "Data models" exist | Design |
| MG-03 | Bad values: a plan below 0 or above $10,000,000, a part of 0 | Refused by the database | 8.2 |
| EN-01 | `sealText` then `openText` | The same text back | 18.2 |
| EN-02 | The sealed value | Starts `enc:v1:` and opens with `crypto.ts` `unseal()` given the same AAD | 18.2 |
| EN-03 | Open a value with another row's or column's AAD | Fails | 18.2 |
| EN-04 | No `ENCRYPTION_KEY` | Sealing throws; the caller stores nothing | 18.3 |
| EN-05 | `textMac()` of "LUIGI'S  Trattoria" and "luigi's trattoria" | Equal; different text → different value | 15.6 |

### 5.2 Access (Release 1)

**AC: the decision table** (pure, `budget-access.test.ts`). One test per row, all in a single
table-driven test so a new caller kind can't be skipped.

| Id | Caller | Expect | Req. |
|---|---|---|---|
| AC-01 | `ADMIN_API_KEY` | direct | 2.7 |
| AC-02 | Full-access key, owner Alex (a grown-up) | direct | 2.2 |
| AC-03 | Full-access key, no owner | session-required, with the "set whose device" hint | 2.3, D4 |
| AC-04 | Full-access key, shared owner | session-required | 2.3 |
| AC-05 | Full-access key, owner Leo (a kid) | session-required (never direct) | 2.2, D4 |
| AC-06 | Full-access key whose grown-up owner was removed | session-required | 2.2 |
| AC-07 | Automation key (`kind = 'api'`), no owner | denied | 2.5 |
| AC-08 | Automation key owned by Alex | direct (Alex's own key) | 2.2 |
| AC-09 | Display key `wall` (owner shared, none, or Alex) | session-required | 2.3, D4 |
| AC-10 | Display key `grownup` owned by Alex | denied (**a device set to a grown-up doesn't grant access**) | 2.2, 2.4, D4 |
| AC-11 | Display key `kid`, `widgets` | denied | 2.4 |
| AC-12 | Connected app (OAuth), an MCP in-process call | denied | 2.5 |
| AC-13 | Media token, photo-export ticket | denied | 2.4 |

**GU: the guard on real routes** (`budget-guard.test.ts`).

| Id | Case | Expect | Req. |
|---|---|---|---|
| GU-01 | Every `/api/budget` route in the OpenAPI registry × every key from `callers()`, with and without a valid Budget session | direct → handler runs; denied → 403 and the handler never runs; session-required without a session → 401 `{ locked: true }` | 2.4–2.6 |
| GU-02 | A route registered without OpenAPI | The test fails | 2.6 |
| GU-03 | A denied caller sends a valid session token taken from the wall | 403 | 2.4, 2A.6 |
| GU-04 | `GET /access` for every caller | Answers with the right `access`, `pinSet`, `passkeys` | 2, 2A |
| GU-05 | Display keys reach the Budget routes | The guard decides, not the deny-by-default list | D2 |

**CC: changes by two grown-ups** (`budget-concurrency.test.ts`).

| Id | Case | Expect | Req. |
|---|---|---|---|
| CC-01 | Alex and Sam both read a transaction at version 1; Sam saves; Alex saves | Alex gets 409, "Sam changed this since you opened it", and the current row. Applying again on version 2 works | 2.9 |
| CC-02 | The same for a plan, a category, a group and a rule | 409 each time | 2.9 |
| CC-03 | Any Budget write | `budgetRev` goes up exactly once, in the same batch as the write | 2.8, D14 |
| CC-04 | A manual transaction, a rule, a connection | "Added by" is the grown-up who made it; a Budget session records its grown-up | 2.10 |

### 5.3 Grown-up sign-in on shared devices (Release 1)

| Id | Case | Expect | Req. |
|---|---|---|---|
| SE-01 | Set a PIN from `alexOwn` | 204; the stored value is a PBKDF2 hash, not the PIN; `budget.pin_set` event | 2A.3, 2A.4, 2A.9 |
| SE-02 | Set a PIN from the wall with an open session, from `noOwner`, from `kidLeo` | Refused | 2A.3 |
| SE-03 | A PIN of 5 digits, letters, 13 digits | 400 with a plain message | 2A.3 |
| SE-04 | The PIN in any answer, export or log | Never present | 2A.4 |
| SE-05 | Unlock the wall with the right PIN | A token; `budget.opened` event naming the wall | 2A.2, 2A.9 |
| SE-06 | 5 wrong tries on the wall, then a 6th try (even right) within 15 minutes | 429 with the wait in minutes; one `budget.pin_failed` event for the run, without the PIN | 2A.5, 2A.9 |
| SE-07 | 20 wrong tries spread over 4 shared devices, then a 21st anywhere | 429 family-wide | 2A.5 |
| SE-08 | A kid's tablet or an everyday device with the right PIN | 403; no session | 2.4 |
| SE-09 | The session token sent from a different key | 401 `locked` | 2A.6 |
| SE-10 | The clock moves 4:59 with no use, then a request | Allowed; `last_used_at` is refreshed | 2A.7 |
| SE-11 | 5:01 with no use | 401 `locked` | 2A.7 |
| SE-12 | Used every minute for 30:01 | 401 `locked` | 2A.7 |
| SE-13 | `DELETE /session`, then a request with the same token | 401 `locked` | 2A.7, 2A.8 |
| SE-14 | The `budget_sessions` table after unlocking | Holds the hash only; rows older than a day are purged | 2A.6 |
| SE-15 | Unlock with Alex's passkey | Session for Alex; passkey counter updated; **no `api_keys` row and no 30-day sign-in created** | 2A.2, 2A.6 |
| SE-16 | Passkey options on the wall | Only grown-ups' passkeys (and those with no owner); Leo's passkey is refused at verify | 2A.2 |
| SE-17 | Replay the same passkey challenge | Refused | 2A.2 |
| SE-18 | With an open session, the wall calls a parent-only route (`/api/settings` write, `/api/keys`) | Refused exactly as before | 2A.6 |
| SE-19 | Without a PIN set | Only the passkey is offered | 2A.3 |

### 5.4 Money math (Release 1, `budget-math.test.ts`, pure)

| Id | Case | Expect | Req. |
|---|---|---|---|
| MA-01 | A pending $40.00 row in "Dining out" | Spent $0.00; the pending line $40.00; not in `toSort` | 6.2–6.4 |
| MA-02 | A pending row split $30.00/$18.00, and a pending row marked Not in budget | Both categories $0.00; the pending lines show the parts; nothing in any total | 6.2, 6.3 |
| MA-03 | A pending row left unsorted | Not Uncategorized, not in `toSort`, only in the month's pending line | 6.4 |
| MA-04 | The same row posted at $48.00 | Spent $48.00, remaining $152.00, no pending line | 6.5, 6.6 |
| MA-05 | A posted split row in review: parts $30.00/$18.00, amount $52.30 | $30.00 and $18.00 in their categories; $4.30 Needs review; month spent $52.30 counted once | 6.7, D19 |
| MA-06 | Posted unsorted $25.00 | Uncategorized $25.00; `toSort` 1 | 9.6 |
| MA-07 | Not in budget | In no total | 10.4 |
| MA-08 | A $60.00 purchase and a $20.00 refund in "Household" | Spent $40.00 | 13.2 |
| MA-09 | Refunds larger than purchases | Shows "$15.00 back" (negative); not capped | 13.3 |
| MA-10 | $2,000.00 in "Paycheck 1", planned $4,000.00 | Income received $2,000.00 of $4,000.00 | 13.4, 8.6 |
| MA-11 | Planned income $5,000.00 and planned spending $4,800.00, $5,000.00 and $5,100.00 | "$200.00 left to budget"; "Every dollar has a job"; "$100.00 over budget" | 8.3, 8.4 |
| MA-12 | Spent above plan | "[amount] over" | 9.3 |
| MA-13 | Group totals | Sum of its categories' planned, spent, remaining | 9.4 |
| MA-14 | `budgetMonthOf()`: authorized Nov 30, posted Dec 2 | November; with no authorized date, the date | 9.7 |
| MA-15 | A row moved to the next month | Counts there only | 9.7 |
| MA-16 | 1,000 rows of $0.01, $0.10, $0.33 | Totals exact in cents (no floats anywhere) | 9.8 |
| MA-17 | Archived category with spending in a past month | Shown in that month; not in new months | 7.5 |

### 5.5 Rules and parts (Release 1)

| Id | Case | Expect | Req. |
|---|---|---|---|
| RU-01 | "is" Target vs merchant "TARGET", and "contains" "costco" in "COSTCO WHSE #123" | Match, ignoring case | 11.1 |
| RU-02 | A rule limited to "Chase Visa" and a row on checking | No match | 11.1 |
| RU-03 | Two matching rules | The first in order wins | 11.2 |
| RU-04 | A row sorted by a person | Never changed by a rule, by apply, or by a new import | 11.3 |
| RU-05 | A refund from a merchant with a rule | Lands in the rule's category | 11.7 |
| RU-06 | A rule whose category is archived or deleted | Turned off; listed as needing a new category | 11.6 |
| RU-07 | Preview, then apply | The preview count equals the rows changed: Uncategorized plus rows this rule sorted before | 11.4 |
| RU-08 | Apply twice | The second apply changes nothing | 11.4 |
| RU-09 | Hits and the last-hit time | Counted for import, apply and preview never | 11.5 |
| RU-10 | "Always put Luigi's in Dining out" from a sort | Creates the rule; the row is sorted by a person | 10.7 |
| RU-11 | The rule's text in the database | Sealed | 18.2 |
| RU-12 | Parts that add up to $47.99 of $48.00 | 400: "The parts add up to $47.99; the purchase is $48.00 ($0.01 left)." | 10.3 |
| RU-13 | Money out into "Paycheck 1" | 400: "Income categories only take money coming in." | 13.5 |
| RU-14 | A split of $2,100.00 in and $100.00 out between income and spending | Allowed | 13.5 |

### 5.6 Categories, plans and the month (Release 1)

| Id | Case | Expect | Req. |
|---|---|---|---|
| PL-01 | `POST /setup` with the starter list | Exactly the groups and categories in R7.1, in order; the names come from `msg()` | 7.1 |
| PL-02 | Start empty; setup twice | One income group; the second run changes nothing | 7.1, 7.3 |
| PL-03 | Rename, reorder, move, add an emoji | Saved; versions checked | 7.2 |
| PL-04 | Delete an unused category | Deleted | 7.4 |
| PL-05 | Delete a category with a plan or a part | Archived instead; still shown in its months | 7.5 |
| PL-06 | Two active "Groceries" in "Food"; archived "Groceries" plus a new one | Refused; allowed | 7.6 |
| PL-07 | Remove the last income group | Refused | 7.3 |
| PL-08 | Start month: the default; one month earlier; two months earlier | The month it was turned on; allowed; refused | 7.7 |
| PL-09 | Open a month with no plan | `hasPlan: false`; "Copy last month's plan" copies every plan; "Start from zero" sets none | 8.5 |
| PL-10 | Set a plan of $10,000,000.01, of −$1 | 400 | 8.2 |
| PL-11 | Change a past month's plan | Allowed | 8.7 |
| PL-12 | `GET /months/{m}` | Matches `monthView()` for the same rows; counts and amounts for To sort and Needs review | 8, 9 |
| PL-13 | A month before the start month | Not offered (400 or empty with a plain message) | 8.1 |

### 5.7 Transactions (Release 1)

| Id | Case | Expect | Req. |
|---|---|---|---|
| TX-01 | Add by hand: $12.50 out, "Farmers market", "Groceries" | "Added by hand"; "Added by Alex"; counts | 14.1, 14.2, 2.10 |
| TX-02 | Edit and delete a manual row | Works | 14.2 |
| TX-03 | Delete an imported row | 403; the plain message offers Not in budget | 14.3 |
| TX-04 | Raw row after adding | `details` and `note` start with `enc:v1:`; amount, date and category are plain | 18.2 |
| TX-05 | Without `ENCRYPTION_KEY` | 500 with the setup guidance; nothing stored | 18.3 |
| TX-06 | One-tap category | The whole amount counts in it; `sorted_by = 'person'` | 10.2 |
| TX-07 | Not in budget; back to Uncategorized | Totals follow | 10.4, 10.8 |
| TX-08 | A note of 500 and 501 characters | Saved; 400 | 10.5 |
| TX-09 | Move a row one month back, one forward, two | Allowed; allowed; 400 | 9.7 |
| TX-10 | Sort a pending row early | Saved; still counts zero | 6.4 |
| TX-11 | Fix a row in review with "add the difference to Groceries" | Parts add up; `needs_review = 0`; Needs review empty | 6.7 |
| TX-12 | Fix a row in review with parts that still don't add up | 400 with the difference; still in review | 6.7, 10.3 |
| TX-13 | List: order, pages of 50, each filter | Newest first; correct pages; filters combine | 10.1 |
| TX-14 | Search "luigi" | Finds "LUIGI'S TRATTORIA" in a description, a merchant and a note | 10.1 |
| TX-15 | After a search, every Budget table and every other table | No unencrypted copy of any searched text | 10.1, 18.2 |

### 5.8 Privacy (Releases 1 and 3, `budget-privacy.test.ts`)

| Id | Case | Expect | Req. |
|---|---|---|---|
| PR-01 | Every kind of Budget write, with a catch-all outgoing webhook registered | Nothing is sent to `hooks.example.com` | 17.1 |
| PR-02 | Every Budget route and the sync, with sentinel values ("SENTINEL-MERCHANT", $987.65, a note "SENTINEL-NOTE", a token "access-sandbox-fake-0001") | No log line contains any sentinel, including on errors | 17.5 |
| PR-03 | MCP: list tools; call every tool with `X-Kinwall-Source: mcp` | No Budget tool; no Budget data in any answer | 17.2 |
| PR-04 | Snapshot, Board, Newscast, Insights, member profiles, notifications and push text, share links, weekly planning, `/api/settings` | None contains a sentinel or a `budget*` settings key | 17.3 |
| PR-05 | Errors from Budget routes (400, 403, 404, 409, 500) and from a failing Plaid call | Plain words; no SQL, Plaid code, stack or internal name | 17.6 |
| PR-06 | Budget data in the web offline cache | See WA-01 | 17.4 |

### 5.9 Plaid client and schedule (Release 2)

| Id | Case | Expect | Req. |
|---|---|---|---|
| PC-01 | `PLAID_ENV=sandbox` and `production` | Calls go only to that host | 18.8 |
| PC-02 | A connection stored as sandbox, used with `PLAID_ENV=production` | Refused before any call | 18.9 |
| PC-03 | Plaid answers 400 with an error body | `PlaidError` with code, type and status only; no body text or token in its message | 17.5 |
| PC-04 | Plaid takes longer than 15 s | Times out as a temporary failure | 19.6 |
| PC-05 | The secret in any error, log or answer | Never | 18.4 |
| SC-01 | `scheduled()` with the Budget cron and with Kinwall's cron | Each runs only its own tick | 5.1, D5 |
| SC-02 | Budget off | The Budget tick does nothing and calls nothing | 1.4 |
| SC-03 | Node: the interval starts and calls the same tick | Yes | 19.3 |
| SC-04 | No `PLAID_CLIENT_ID` | The tick does nothing; `/settings` says unavailable | 3.12 |
| SB-01 | `PLAID_SANDBOX_TESTS=1`: create a Hosted Link token, finish it with `user_good`, exchange, sync one page, remove the Item | Each step succeeds against the real sandbox; the stored shapes match our fixtures | 3.1, 5.4 |

### 5.10 Connecting banks (Release 2)

| Id | Case | Expect | Req. |
|---|---|---|---|
| CN-01 | `POST /connect` | `link/token/create` asks for `transactions` only, `hosted_link: {}`, `days_requested` per D20 (≥ 30); the answer has the URL, never the link token | 3.1, 3.2, D20 |
| CN-02 | `days_requested` for a start month of this month, last month, and for a bank added 5 months later | Days since the first of the start month; since the first of last month; at least 30 | 5.7, D20 |
| CN-03 | Webhook URL | Sent only when `BUDGET_WEBHOOKS` is on | 5.2, 19.3 |
| CN-04 | 8 connections used, then 10 | "2 left" warning; Connect refused with the reason | 3.10, 3.11 |
| CN-05 | `GET /connections` | Bank names, account names and last 4 digits, status, "Added by"; no token, no Plaid id | 3.8, 18.1 |
| CN-06 | Check while waiting; after exit | `waiting`; `exited`, "Your bank wasn't connected.", nothing saved, no slot used | 3.4 |
| CN-07 | Check after success | Token exchanged and stored sealed; connection and accounts saved; slot counter +1; status `importing` | 3.3, 18.1 |
| CN-08 | Accounts: checking, savings, credit, loan, investment | Loan and investment not saved; checking and credit in the budget; savings not | 3.6, 3.7 |
| CN-09 | Sam's device checks the link Alex's device started (different key and member) | Refused | 3.5 |
| CN-10 | A new connection with the same institution, account types and last 4 digits as an existing one | Removed at Plaid; token wiped; existing untouched; the answer says it was a duplicate and **that it still used a slot**; counter stays up | 3.8, 3.9 |
| CN-11 | Same institution, different accounts | Kept (not a duplicate) | 3.8 |
| CN-12 | One disconnected account with the same bank, type and last 4 digits | Attached; the answer says so | 3.8a |
| CN-13 | Two candidates, or none that match exactly | `needs_match`; nothing imported until `/match`; "A new account" creates one | 3.8a |
| CN-14 | Reconnect in update mode | Same connection; no slot used; resumes from the saved cursor | 4.3 |
| CN-15 | No `ENCRYPTION_KEY` | Connect refused; nothing stored | 18.3 |
| CN-16 | No Plaid keys | `/settings` says unavailable; Connect refused with the plain message; manual still works | 3.12 |
| CN-17 | Connect called 11 times in a minute | Rate-limited | 18.6 |
| CN-18 | Renaming and switching a budget account | Saved with versions | 3.7 |

### 5.11 Applying an import page (Release 2, `budget-apply.test.ts`, pure)

The core of Release 2, so the cases are listed in full. Each runs the page, then checks rows
and `monthView()` totals.

| Id | Case | Expect | Req. |
|---|---|---|---|
| AP-01 | A new posted row, no rule | Inserted, Uncategorized, counted in `toSort` | 5.4 |
| AP-02 | The same page applied twice | Identical rows; no duplicates | 5.4, 5.11 |
| AP-03 | A new row matching a rule | Sorted by the rule | 11.2 |
| AP-04 | Pending in one category posts with the same amount, `added` and `removed` on one page | One row, same id, posted, still in the category; no pending line | 6.5 |
| AP-05 | As AP-04, but $40.00 → $48.00 | The single part follows: $48.00 counted | 6.6 |
| AP-06 | Pending split $30.00/$18.00 posts at $52.30 | Parts kept; `needs_review = 1`; $4.30 Needs review; month counts $52.30 | 6.7, D19 |
| AP-07 | Pending split posts at exactly $48.00 | Parts kept; not in review | 6.5 |
| AP-08 | Pending marked Not in budget posts | Still Not in budget | 6.5 |
| AP-09 | Pending with a note and a moved month posts | Note and month kept | 6.5 |
| AP-10 | `removed` (pending) on page 1, `added` (posted, pointing at it) on page 2 | Tombstone between pages counts nothing; then carried over as AP-04 | 6.5, D10 |
| AP-11 | `added` on page 1, `removed` on page 2 | Carried over on page 1; the removal of the old pending id on page 2 changes nothing | 6.5 |
| AP-12 | A pending row removed with no posted row by the end of the update | Tombstone purged; no total ever changed | 6.8 |
| AP-13 | Pending with no early choice posts | Rules, then transfer matching, like a new row | 6.9 |
| AP-14 | `modified`: new description, same amount | Updated; choices kept | 5.5 |
| AP-15 | `modified`: new amount, single part / several parts | Part follows / review with the difference | 5.5, 10.6 |
| AP-16 | `removed`: a posted row | Deleted with its parts | 5.6 |
| AP-17 | A row whose budget month is before the start month | Never stored, never sealed (count `seal` calls) | 5.8, D20 |
| AP-18 | `modified` moves a stored row before the start month | Deleted | 5.8 |
| AP-19 | A person sorts a row between the read and the write | The import's update is skipped by the version check; the person's choice stays | 11.3 |
| AP-20 | Fields stored | Only those in R5.9; no location, payment details or raw response | 5.9 |
| AP-21 | A restored account with an existing row of the same date, amount and `details_mac` | The row is adopted, not duplicated | 15.6 |

### 5.12 Transfers and card payments (Release 2)

| Id | Case | Expect | Req. |
|---|---|---|---|
| TR-01 | $500.00 out of checking (hint: card payment) and $500.00 in on the Visa 2 days later | Both Not in budget, linked as "Card payment"; no category changes | 12.2, 12.7 |
| TR-02 | Money arriving on a credit card with no Plaid hint | Counts as a hint; matched | 12.3, D11 |
| TR-03 | $50.00 Venmo out and an unrelated $50.00 deposit in 3 days later, no hint | Both Uncategorized; not linked | 12.3, 12.8 |
| TR-04 | $300.00 to "AMEX EPAYMENT" with a card-payment hint; Amex not connected | Uncategorized with "Looks like a transfer or card payment"; counts in `toSort`; **not** Not in budget | 12.4, 12.8 |
| TR-05 | The other side arrives 4 days later on a later page | Matched then | 12.3 |
| TR-06 | The other side arrives 6 days later | Not matched | 12.3 |
| TR-07 | Two possible counterparts | The nearest date wins, then the lowest id | D11 |
| TR-08 | A counterpart already sorted by a person | Not used | 11.3 |
| TR-09 | Undo a match | Both sides back to Uncategorized; not matched again automatically | 12.5 |
| TR-10 | A transfer into savings put in "Emergency fund" | Counts as spending there | 12.6 |
| TR-11 | Every way a row can become Not in budget during import | Only a matched pair or a rule | 12.8 |
| TR-12 | Matched pairs in the list | Labeled "Transfer" or "Card payment" | 12.8 |

### 5.13 Running imports, health and webhooks (Release 2)

| Id | Case | Expect | Req. |
|---|---|---|---|
| SY-01 | Two due connections | One run handles one page of one connection | D5, D7 |
| SY-02 | A run's database work (`countingDb`) | One read batch, **one write batch** with rows, parts, balances, cursor and `budgetRev` | 5.11, 19.1 |
| SY-03 | `has_more: true`, then `false` | Due again now; then due in 6 hours, `update_start_cursor` saved, tombstones purged | 5.1, 5.10 |
| SY-04 | A mutation error on page 3 | Restarts from `update_start_cursor`; the final rows equal a clean run's | 5.4, D9 |
| SY-05 | The write batch fails | The cursor isn't advanced; the next run redoes the page with the same result | 5.11 |
| SY-06 | The cron and "Refresh" claim the same connection | Only one applies the page | Risk 4 |
| SY-07 | A first import of 300 transactions | Done in 6 runs at 50 per page; "Importing…" until then | 5.10, D7 |
| SY-08 | Refresh twice within 15 minutes | The second is refused with when it last checked | 5.3 |
| SY-09 | Refresh | One page runs within the request | 5.3 |
| HE-01 | `ITEM_LOGIN_REQUIRED`, `INVALID_CREDENTIALS`, `INSUFFICIENT_CREDENTIALS`, `ACCESS_NOT_GRANTED` | "Needs you to sign in again"; Reconnect shown | 4.1, 4.2 |
| HE-02 | `ITEM_NOT_FOUND`, `USER_PERMISSION_REVOKED` | "Bank access removed" | 4.1 |
| HE-03 | 1, 2, then 3 temporary failures | "Having trouble" only at 3; backoff 10 min, 1 h, 6 h; the next success clears it | 4.4 |
| HE-04 | `PENDING_DISCONNECT` | Reconnect shown; status unchanged | 4.2 |
| HE-05 | Plaid unreachable | Last data and "Last updated" kept; other Kinwall routes unaffected | 19.6 |
| HE-06 | Disconnect | `/item/remove` called; token wiped; importing stops; transactions kept as disconnected | 4.5, 4.6 |
| HE-07 | Disconnect and delete transactions | Rows and parts gone; the plan stays | 4.6 |
| HE-08 | Disconnect when `/item/remove` fails | Token still wiped; "may still list Kinwall as connected" | 4.7 |
| HE-09 | Disconnect | Slot counter not lowered | 3.9 |
| WH-01 | A valid `SYNC_UPDATES_AVAILABLE` | That connection becomes due; picked up on the next run | 5.2 |
| WH-02 | Wrong signature; wrong body hash; `iat` 6 minutes old; `alg` HS256 or none; unknown `kid` | Ignored (200 with no change, nothing logged from the body) | 18.5 |
| WH-03 | A valid webhook carrying transaction data | The data is never used; only "due" is set | 18.5 |
| WH-04 | The key is fetched once per `kid`, then cached | One `/webhook_verification_key/get` call | 18.5 |
| WH-05 | 100 webhooks in a minute | Rate-limited | 18.6 |
| WH-06 | The webhook route without a sign-in | Reachable (public), and nothing else under `/api/budget` is | 18.5 |
| WH-07 | `LOGIN_REPAIRED`, `USER_PERMISSION_REVOKED` | Status follows the diagram | 4.1 |

### 5.14 Export, import and delete (Release 3)

| Id | Case | Expect | Req. |
|---|---|---|---|
| EX-01 | Export from `alexOwn` | Groups, categories, plans, rules, accounts, transactions with parts and notes (readable, as other export data), start month | 15.1 |
| EX-02 | The export file | No token, Plaid item, account or transaction id, Plaid setting, PIN hash or slot counter | 15.2 |
| EX-03 | Export and import by a connected app | No Budget data out; the Budget part of an import ignored | 15.3, 15.7 |
| EX-04 | The export answer when Budget has data | Includes the warning flag the screen shows | 15.4 |
| EX-05 | Import into a new family | Everything restored; accounts "Disconnected: reconnect to resume importing" | 15.5 |
| EX-06 | Export → import → export | Same Budget data apart from status | 15.8 |
| EX-07 | Reconnect after a restore; Plaid sends the same transactions | Attached to the restored accounts; rows adopted; parts and notes kept; nothing doubled | 15.6 |
| DE-01 | Delete all with 2 connections | Both removed at Plaid; tokens wiped; every Budget row and setting gone except the slot counter | 16.2, D8 |
| DE-02 | One Plaid removal fails | Everything else deleted; the answer names that bank | 16.3 |
| DE-03 | Delete all while Budget is off | Works | 16.4 |
| DE-04 | Delete all from a kid's tablet, the wall without a session | Refused | 2.4 |

### 5.15 Web logic (`web/test/budget*.test.ts`)

| Id | Case | Expect | Req. |
|---|---|---|---|
| WA-01 | The `CACHEABLE` pattern against every Budget path | No match | 17.4 |
| WA-02 | `budget-api.ts` | Uses `request` (never `get`); adds `X-Budget-Session` only when a token exists | 17.4, 2A.6 |
| WA-03 | A 409 and a 401 `locked` answer | Typed errors: conflict with the current row and the name; locked | 2.9, 2A.8 |
| WB-01 | `budgetAccessHint()` for: own device, shared, wall, kid, everyday, no owner | Open; "Locked"; "Locked"; hidden; hidden; "Locked" with the set-the-device hint | 2A.1, 2.2, D4 |
| WB-02 | Recent categories | The 5 most recently used, newest first, no archived | 20.3 |
| WB-03 | Labels | Left to budget states, "[amount] over", "[amount] back", "[amount] pending", review text, connection statuses, all through `t()` and `money()` | 8.4, 9.3, 13.3, 6.7, 4.1, 20.5 |
| WB-04 | The review text for $48.00 → $52.30 | "Posted at $52.30, not $48.00. $4.30 isn't in a category yet." | 6.7 |
| WS-01 | No tap for 4:59, then a tap | Still open | 2A.7 |
| WS-02 | No tap for 5:00 | Locked; the token is gone from memory | 2A.7 |
| WS-03 | Taps every minute for 30 minutes | Locked at 30:00 | 2A.7 |
| WS-04 | `SAVER_START_EVENT`; the Night screen starting; leaving the screen; "Lock now" | Locked at once | 2A.7 |
| WS-05 | Hidden for 5 minutes | Locked | 2A.7 |
| WS-06 | The token in `localStorage`, `sessionStorage`, IndexedDB or a cookie | Never | 2A.6 |
| WL-01 | Open screen; `rev` changes | Reloads within 20 s | 2.8 |
| WL-02 | Screen closed or locked | Polling stops | 2.8, 2A.8 |
| WM-01 | `web/src/budget-math.ts` vs `server/src/budget/math.ts` | Identical | D15 |
| — | `screen-loading.test.ts` | Budget isn't in the startup bundle | 20.7 |

## 6. Performance, limits and cost

Deterministic checks run in CI. Timing checks run by hand, because shared CI machines give noisy
times.

| Id | Check | Pass when | Req. |
|---|---|---|---|
| CO-01 | `EXPLAIN QUERY PLAN` for the 4 month-view reads and the transaction list | Every read uses an index; no full scan of `budget_transactions` or `budget_splits` | 19.2, 19.5 |
| CO-02 | Month view with 1,000 transactions (`seedMonth`) | Rows read ≤ 3 × the month's rows; answers in under 1 s; **zero** decrypt calls | 19.5, D6 |
| CO-03 | One import page of 50 | Exactly one write batch and one read batch; seals ≤ 2 per stored row; no decrypts | 19.1, D6 |
| CO-04 | A typical month (4 connections, 300 transactions, 6-hour checks) | Rows written per day ≤ 2,000 and rows read ≤ 50,000 (well under 100k and 5M) | 19.2 |
| CO-05 | One scheduled run | ≤ 3 Plaid calls and ≤ 10 database calls (batches count once) | 19.1 |
| BE-01 | `BUDGET_BENCH=1`: CPU time (`process.cpuUsage`) to parse, apply, seal and build the batch for a page of 50, median of 20 runs after warm-up | ≤ 5 ms on a developer laptop, leaving headroom for Workers' 10 ms. Otherwise lower `BUDGET_SYNC_PAGE_SIZE` (Risk 1) | 19.1 |
| BE-02 | `BUDGET_BENCH=1`: month view of 1,000 transactions | ≤ 50 ms server time | 19.5 |

## 7. Example scenarios as tests (requirements Appendix A)

Each scenario is one test in `budget-scenarios.test.ts`. The test's name is the scenario title,
and it runs through the API with the demo family, so it checks behavior end to end.

| Scenario | Release | Also unit-tested by |
|---|---|---|
| A pending charge is shown but not counted | 1 (pending set up as a fixture row), 2 (imported) | MA-01, MA-03 |
| A pending charge keeps its category when it posts with a tip | 2 | AP-04, AP-05 |
| A split pending charge posts with a different amount | 2 | AP-06, MA-05, TX-11 |
| Paying the credit card is not counted twice | 2 | TR-01 |
| Paying a card that is not connected | 2 | TR-04 |
| Equal amounts that don't look like a transfer stay in the budget | 2 | TR-03 |
| A refund returns money to its category | 1 | MA-08, RU-05 |
| A paycheck counts as income received | 1 | MA-10 |
| A month-end purchase counts in the month it was made | 1 | MA-14 |
| A change made in the meantime is not overwritten | 1 | CC-01 |
| A grown-up unlocks the budget on the wall screen | 1 | SE-05 |
| The budget locks itself again | 1 | SE-11, WS-02 |
| Guessing the PIN | 1 | SE-06 |
| Opening Budget doesn't open anything else | 1 | SE-18 |
| The wall screen's own sign-in can't reach the budget | 1 | GU-01 |
| A kid's tablet never sees it | 1 | AC-11, SE-08 |

### Journeys (`budget-journeys.test.ts`)

| Id | Journey | Release |
|---|---|---|
| JO-01 | Turn Budget on → starter list → copy-free first month → plan income and spending to "Every dollar has a job" → add three manual transactions → sort them → the month view is right | 1 |
| JO-02 | Alex on their phone and Sam on the wall (PIN) edit the same month; Sam's screen sees Alex's change through `/rev`; a conflict is refused and re-applied | 1 |
| JO-03 | Connect Chase (fake) → first import over several runs → a pending charge sorted early → it posts with a tip → a card payment matched → a rule created from a sort sorts the next import → totals right at each step | 2 |
| JO-04 | The bank needs sign-in → Reconnect → importing resumes with no slot used and nothing doubled | 2 |
| JO-05 | Export → Delete all → import the file → reconnect → no duplicates, parts and notes intact | 3 |

## 8. Security testing

Security is covered by the cases above. In summary:

- **Authorization:** AC-01–13 cover every caller kind, including D4's conditions (a device set
  to a grown-up never grants access by itself). GU-01 calls every route as every caller, and
  grows automatically with the routes. SE-08 and SE-18 cover the shared-device sign-in.
- **Session safety:**
  - bound to the device (SE-09);
  - expiry (SE-10–13, WS-01–05);
  - only a hash stored (SE-14);
  - never persisted in the browser (WS-06);
  - no full-access sign-in created (SE-15).
- **Brute force:** SE-06, SE-07 (PIN), CN-17, SY-08, WH-05 (rate limits).
- **Data at rest:** TX-04, RU-11, CN-07 (sealed text and token); EN-01–05 (`seal.ts`:
  round trip, AAD binding, format, refusal without a key, `textMac` normalizing); TX-05,
  CN-15 (fail closed).
- **Leaks:** PR-01–05, WA-01, EX-02, PC-03, PC-05.
- **Third-party input:** WH-02, WH-03 (forged or replayed webhooks); CN-09 (someone else's
  link result); PC-01, PC-02 (fixed hosts, environments kept apart).
- **Not loosening the CSP** (R18.7): a test reads `web/public/_headers` and asserts it is
  unchanged from `main` for `script-src`, `frame-src` and `connect-src`.

A manual review before Release 2 ships: read the diff of `auth.ts`, `app.ts` and every
`budget*` route for any path that skips the guard. Also look in a real database file for any
unsealed text.

## 9. Manual testing

These can't be automated in this repo, so they're done by hand. Each UI task (6.x, 10.x)
isn't done until its rows pass. All of them are repeated before each release.

### Screens (demo build: `cd web && VITE_MOCK=1 npm run dev`)

At phone 390×844, phone landscape, tablet 1024×768 and wall 1366×1024, each in light and dark:

| Id | Check | Req. |
|---|---|---|
| MN-01 | Every Budget screen and sheet fits, scrolls, and nothing overlaps | 20.1 |
| MN-02 | Every control is at least 44px and works by touch; nothing needs hover; mouse users get a pointer and a hover state | 20.2 |
| MN-03 | Sorting an Uncategorized row with a recent category takes 2 taps | 20.3 |
| MN-04 | Pending, over, back, Needs review, Locked and every connection status are shown in words, not only color; check with the color-vision helpers | 20.6 |
| MN-05 | VoiceOver (iPad) and TalkBack or ChromeVox: the words read are the words shown; the PIN pad is usable | 20.6 |
| MN-06 | Plain words only: no "Item", "excluded", "allocation" anywhere | 20.4 |
| MN-07 | Switch the app's language to one with translations: Budget text follows; money uses the family currency | 20.5 |
| MN-08 | The wall: the nav shows "Locked" with a lock icon; unlock with the PIN; no taps for 5 minutes locks it and clears the amounts; the screen saver locks it | 2A.1, 2A.7, 2A.8 |
| MN-09 | Leo's tablet and an everyday device: no Budget entry; typing the Budget link goes home | 2A.1, 1.5 |
| MN-10 | The split review: "Posted at …" text and the one-tap fix are clear | 6.7 |
| MN-11 | The transfer hint: "Not in budget" is first, and the row is easy to find under To sort | 12.4, 12.8 |
| MN-12 | Connect: the connected-bank list shows banks and account names; the duplicate message says the slot isn't given back | 3.8 |

### Bank connections (Release 2)

| Id | Check | Req. |
|---|---|---|
| MN-20 | Plaid sandbox, `user_good`, on a laptop: connect, import, refresh, disconnect (SB-01 automates most of it) | 3, 4, 5 |
| MN-21 | **The real-bank spike:** one real Chase connection on the Trial plan, from a phone (Kinwall app), a tablet and a laptop. Hosted Link opens in the system browser; the Chase app sign-in returns; the result is picked up | 3.2a, Risks 2–3 |
| MN-22 | The same with Wells Fargo | 3.2a |
| MN-23 | Pending to posted on a real card over two days (a restaurant tip, a gas station hold) | 6.5–6.8 |
| MN-24 | Webhooks arrive on the hosted Workers deploy (a `SYNC_UPDATES_AVAILABLE` within 15 minutes) | 5.2 |
| MN-25 | On Docker with no public address: imports run on the schedule and Refresh alone | 19.3 |

The real-bank checks use the family's own banks. Their data never goes into the repo,
screenshots or fixtures.

## 10. Acceptance criteria and traceability

A requirement is accepted when every test listed for it passes in `scripts/check.sh` (or in its
gated run), and its manual checks pass.

| Req. | Automated tests | Manual |
|---|---|---|
| 1 Feature switch | SW-01–04, SC-02, WB-01 | MN-09 |
| 2 Access | AC-01–13, GU-01–05, CC-01–04, SE-08, SE-18, DE-04, WL-01–02 | — |
| 2A Shared-device sign-in | SE-01–19, WS-01–06, WA-02–03, WB-01 | MN-08 |
| 3 Connect | CN-01–18, SC-04 | MN-12, MN-20–22 |
| 4 Health | HE-01–09, WH-07, CN-14 | MN-20 |
| 5 Import | AP-01–03, AP-14–20, SY-01–09, WH-01, CN-02–03 | MN-24, MN-25 |
| 6 Pending | MA-01–05, AP-04–13, TX-10–11, WB-04 | MN-10, MN-23 |
| 7 Categories | PL-01–08, MA-17 | — |
| 8 Plan | MA-10–11, PL-09–13 | — |
| 9 Category view | MA-12–16, PL-12, TX-09 | — |
| 10 Sorting | TX-06–15, RU-10, RU-12 | MN-03 |
| 11 Rules | RU-01–11, AP-03, AP-19, TR-08 | — |
| 12 Transfers | TR-01–12 | MN-11 |
| 13 Refunds and income | MA-08–10, RU-13–14 | — |
| 14 Manual | TX-01–03 | — |
| 15 Export | EX-01–07, AP-21, CN-12–13 | — |
| 16 Delete all | DE-01–04 | — |
| 17 Privacy | PR-01–06, WA-01, PC-03 | — |
| 18 Security | EN-01–05, TX-04–05, RU-11, CN-07, CN-15, CN-17, PC-01–05, WH-02–06, section 8 CSP test | Section 8 review |
| 19 Free plans and Node | CO-01–05, SC-03, HE-05, SY-02 | BE-01–02 |
| 20 Interface | WB-02–03, `screen-loading.test.ts` | MN-01–07 |
| 21 Upstream | MG-01, `scripts/check.sh`, `migrate.test.ts` | — |

### Release exit criteria

A release is ready to merge to `main` and deploy when:

1. `scripts/check.sh` passes, and `scripts/budget-coverage.sh` meets section 2's goals.
2. Every automated test listed for the release's requirements passes, and the requirement's
   Appendix A scenarios pass.
3. Its manual checks pass at every size and theme.
4. Release 2 only:
   - the sandbox contract test (SB-01) and the benchmark (BE-01) pass;
   - the real Chase check (MN-21) passed before any production keys are added.
5. No known failing or skipped Budget test, except the gated ones.
