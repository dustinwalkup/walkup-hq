# Requirements Document: Household Finance

Status: **Approved v5** (2026-12-07; v4 and v5 come from the design review)
Phase: 1 of 5 (EARS: Requirements → Design → Tasks → Test Plan → Implementation Notes)

### Change log

- **v5 (2026-12-07):** Applied the design approval.
  - Duplicate banks (3.8): the banks already connected are listed, with their account names,
    before Plaid opens. A duplicate that still gets through is removed at once, and the
    grown-up is told that it still used a connection slot.
  - Own devices (2.2): the server checks both that the device belongs to a grown-up and that
    the sign-in itself has full access. A device setting alone never grants access.

- **v4 (2026-12-07):** Applied the design review.
  - Starting fresh: no past history is imported. Transactions dated before the budget start
    month are never stored (5.7, 5.8, 7.7, assumptions, glossary).
  - Pending accounting is stated without exceptions (6.2). A split purchase that posts with a
    different amount counts the difference as "Needs review" and shows the change clearly
    (6.7, 10.6).
  - Transfers are matched automatically only when one side looks like a transfer or card
    payment. A transaction is never left out of the budget just because it looks like one: an
    unmatched one stays visible and easy to sort by hand (12.3, 12.4, 12.8).

- **v3 (2026-12-07):** Applied the second review.
  - Rewrote access (Requirement 2). Grown-ups' own devices open Budget directly. Shared and wall
    devices always need a grown-up to authenticate. Limited-access and kids' sessions never get
    in. The server enforces all of it.
  - Replaced the Hidden/Locked setting with a session-aware sign-in (2A). It is finance-only,
    expires and is never kept.
  - Pending transactions are excluded from group totals as well, and carry every choice over.
  - Starter categories are an editable, EveryDollar-inspired list; categories and groups can be
    archived.
  - "Budget" is the label everywhere (1.6).
  - Closed the open questions: the setup key is allowed, and the lock ends after 5 minutes idle
    or 30 minutes in total.

- **v2 (2026-12-07):** Applied the review answers.
  - Named the screen "Budget".
  - Pending transactions are shown but don't count as spent.
  - Added the Budget lock for shared devices.
  - Concurrent edits are no longer silently overwritten.
  - Reconnecting keeps history and asks when an account match is uncertain.
  - Search runs on the server after decrypting.
  - Banks that sign in through their own site or app (OAuth: Chase, Wells Fargo) are in scope.
  - Uses the EveryDollar-style starter categories.
  - Added release phases.
- **v1 (2026-12-07):** First draft.

## Introduction

Household Finance adds a simple, shared, zero-based monthly budget to Walkup HQ (a fork of
Kinwall). It works the way the classic EveryDollar app did:

1. The family gives every dollar of planned income a job, across budget categories, until
   "Left to budget" reaches $0.
2. Transactions from checking accounts and credit cards are imported automatically through Plaid.
3. The grown-ups sort each transaction into a category, or merchant rules sort it for them.
4. Every category shows how much is left this month.

Both grown-ups see and change the same budget from their own devices. On a shared screen, such
as the kitchen tablet, the budget opens only after a grown-up signs in. Kids' own devices and
connected apps never see it.

In the app the feature is called **Budget**. "Household Finance" is the module's working name in
code and specs.

The module is deliberately small. It is **not** a full personal-finance app. The non-goals below
are part of the requirements.

### Goals

- A zero-based plan for each month that takes a few minutes to set up and copy forward.
- Little manual work: after the first month, most transactions are sorted by rules.
- Correct totals: credit card payments, transfers, refunds and pending transactions never
  double-count or distort a category.
- Financial data protected at least as well as Kinwall protects health data.
- Runs on the family's existing free infrastructure.
- Stays easy to merge with upstream Kinwall.

### Non-goals (out of scope for this module)

- Investments, net worth, loans, mortgages and debt payoff plans.
- Moving money, paying bills or anything that writes to a bank. Access is read-only.
- Forecasting, cash-flow projections, reports and charts beyond the monthly budget view.
- Sinking funds, category rollover from month to month, and goals. These may come in a later
  version, so the design should not rule them out.
- More than one currency, and per-person private budgets.
- Receipts, attachments, and AI or automatic categorization beyond merchant rules and Plaid's
  own category hints.
- Finance tools for MCP and AI connectors, a Board card, push notifications, and webhook events.
  These are excluded on purpose for the first version (see Requirement 17).

### Constraints

- **Hosting:** Cloudflare Workers **Free** plan with D1 (the current deployment). The same code
  must also run on the Node/Docker host that Kinwall supports.
- **Bank data:** Plaid's free **Trial plan**, which allows at most **10 bank connections
  ("Items") in production**. Removing a connection does **not** return its slot.
- **Banks:** Chase and Wells Fargo first, with more possible later. Both use OAuth sign-in (the
  bank's own site or app). Plaid says the Trial plan includes immediate access to almost all
  OAuth banks, including these two. One older Plaid page disagrees, so a real connection must
  confirm it early (Release 2).
- **Database:** one database per household, so there is no multi-family data in it.
  Kinwall's existing sign-in model decides who can do what: full-access devices belong to
  grown-ups; wall screens and kids' devices have limited access.
- **Encryption:** Kinwall's existing `ENCRYPTION_KEY` is the only encryption key.
- **Kinwall's own rules** (AGENTS.md) apply: design, plain words, translations, health-data-style
  privacy, test-first, and docs in the same change.
- **Steering files:** `.ai/` is gitignored, so agents working in other git worktrees will not
  see these files unless they are given the path.

### Assumptions

- The family budgets in one currency, the family currency set in Kinwall Settings (USD).
- A "bank connection" is one sign-in at one bank. It can include several accounts, for example
  checking, savings and a credit card at the same bank.
- The family starts budgeting fresh and needs no past transactions. Only transactions from the
  budget start month onward matter.

### Glossary

| Term | Meaning |
|---|---|
| Grown-up | A family member marked as a grown-up in Kinwall. |
| Grown-up's device | A full-access Kinwall sign-in that belongs to a grown-up: their passkey, their app sign-in or their own API key. |
| Shared device | A device that belongs to no one person: a wall screen, or a full-access sign-in set as shared (for example a family computer). |
| Kid's device | A device that belongs to a kid. |
| Budget lock | What a grown-up must pass to open Budget on a shared device: their passkey or the family's Budget PIN. |
| Pending | A transaction the bank has not finished (posted) yet. Its amount can still change. |
| Bank connection | One sign-in to one bank through Plaid (Plaid calls this an Item). |
| Account | A checking, savings or credit card account inside a bank connection. |
| Budget account | An account whose transactions count in the budget. |
| Category group | A heading that holds categories, e.g. "Food". It is either an income group or a spending group. |
| Category | A line in the budget, e.g. "Groceries". |
| Plan | The amount planned for a category in one month. |
| Left to budget | Planned income minus planned spending for the month. The goal is $0. |
| Spent | For a spending category: posted money out minus posted refunds, counted in that category for that month. Pending transactions are not included. |
| Remaining | Plan minus spent for a spending category. |
| Uncategorized | A transaction that has not been sorted into a category or marked "Not in budget". |
| Not in budget | A transaction deliberately left out of the budget, e.g. a credit card payment or a transfer between the family's own accounts. |
| Split | One part of a transaction that is divided across categories. |
| Merchant rule | "Transactions from [merchant] go to [category]" (or "Not in budget"). |
| Budget month | The month a transaction counts toward. |
| Budget start month | The first month the family budgets. Older transactions are not imported. |

---

## Requirements

### Requirement 1: Turn the finance module on and off

**User Story:** As a grown-up, I want to turn Household Finance on or off for our family, so that
it only appears when we want to use it.

#### Acceptance Criteria

1. The system shall keep Household Finance **off** by default, for new and existing families.
2. WHEN a grown-up turns Household Finance on in Settings → Features THEN the system SHALL show a
   **Budget** entry in the navigation on grown-ups' devices, and on shared devices as Requirement
   2A allows.
3. WHILE Household Finance is off, the system shall hide it from navigation and settings, and
   shall answer every finance API request with "not found".
4. WHEN Household Finance is turned off THEN the system SHALL keep all finance data, and SHALL
   pause automatic imports until it is turned on again.
5. IF someone opens a link to the Budget screen while the module is off THEN the system SHALL
   send them to the usual home screen instead.
6. The system shall label the feature **Budget** everywhere people see it: navigation, screen
   titles, settings, the feature switch, help, messages and errors.

### Requirement 2: Who can see and change the budget

**User Story:** As a grown-up, I want both of us, and only us, to see and change the budget, so
that we share one budget while the kids never see our finances.

#### Acceptance Criteria

1. The system shall make Budget available only to authenticated grown-ups with full access.
   Both grown-ups have full, equal access to every part of it; neither has a private part.
2. WHEN a grown-up uses their own device (a full-access sign-in that belongs to them) THEN the
   system SHALL open Budget directly, with no extra password or unlock.
   - A device is a grown-up's own only when it is set to that grown-up under "Whose device is
     this?". Otherwise Budget asks for the grown-up sign-in of Requirement 2A, and explains how
     to change the device setting.
   - The server shall check both conditions on every request: the device belongs to a current
     grown-up, **and** the sign-in itself has full access. The device setting alone never
     grants access. A device set to a grown-up stays refused if its sign-in is a kid's,
     everyday-access or any other limited-access one (2.4).
3. WHEN Budget is opened on a shared household device (a wall tablet, the main household
   display, or a full-access sign-in set as shared) THEN the system SHALL require a grown-up to
   authenticate before anything from the budget is shown (Requirement 2A).
4. The system shall never let limited-access sessions or kids' sessions reach Budget or any
   finance API, by themselves or through any other route. Limited-access sessions are:
   - wall screens' own sign-ins;
   - everyday-access devices;
   - kids' devices;
   - the app's widget and Watch keys.

   On a shared device, only the separate grown-up session of Requirement 2A reaches Budget.
5. The system shall refuse every finance request from connected apps (MCP clients, AI
   connectors and OAuth-connected apps), and from shared automation keys that belong to no
   grown-up, such as a Home Assistant key.
6. The system shall enforce every one of these rules on the server, for every finance request.
   Hiding things in the app is never the only protection.
7. WHERE the server's setup key (`ADMIN_API_KEY`) is used, the system shall allow Budget, so
   that a locked-out grown-up can recover. That key can already create a grown-up's full-access
   sign-in, so refusing it would add no protection.
8. WHEN one grown-up changes finance data THEN the system SHALL show that change on the other
   grown-up's open Budget screen within 60 seconds, without a manual reload.
9. IF a grown-up saves a change to something the other grown-up changed after it was opened
   THEN the system SHALL NOT overwrite the other change silently. It SHALL:
   - refuse that save;
   - show "[name] changed this since you opened it", with the current version;
   - let the grown-up apply their change again on top of it.

   This covers a transaction, a plan amount, a category and a rule.
10. The system shall record which grown-up created each bank connection, merchant rule and
    manual transaction, and shall show it as "Added by [name]".

### Requirement 2A: Grown-up sign-in for Budget on shared devices

**User Story:** As a grown-up, I want to open the budget on our shared kitchen screen after
signing in as myself, so that we can review it together there while the kids still can't open
it.

#### Acceptance Criteria

1. WHILE Budget is on, the system shall show Budget in the navigation of shared household devices
   with a lock icon and the word "Locked". It shall never show Budget on kids' devices or
   everyday-access devices.
2. WHEN someone opens Budget on a shared device THEN the system SHALL show nothing from the
   budget until a grown-up authenticates with either:
   - their own passkey (the same sign-in Kinwall already uses for grown-ups); or
   - the family's Budget PIN, if the grown-ups have set one.
3. The system shall let a grown-up set, change or remove the Budget PIN only from a grown-up's
   own device. The PIN must be at least 6 digits. Without a PIN, only a passkey opens Budget.
4. The system shall store the Budget PIN only as a salted, slow hash, and shall never return,
   export or log it.
5. The system shall allow at most 5 wrong Budget PIN tries per device, and at most 20 for the
   whole family, per 15 minutes. After that it shall make people wait, and shall say how long.
6. WHEN a grown-up authenticates on a shared device THEN the system SHALL start a separate,
   short-lived Budget session:
   - It reaches finance data and nothing else. It shall not open Settings, parent-only actions
     or anything else on that device.
   - It belongs to that device and that browser session only.
   - It is kept only in that session's memory, so it never survives a reload, an app restart or
     a sign-out.
   - It leaves the device's own limited-access sign-in unchanged.
7. The Budget session shall end at whichever comes first:
   - leaving the Budget screen;
   - 5 minutes without a tap;
   - 30 minutes in total;
   - the screen saver or Night screen starting;
   - a tap on the visible "Lock now" button.
8. WHEN the Budget session ends THEN the system SHALL clear every finance detail from the screen
   at once, and the server SHALL refuse that session from then on.
9. The system shall record in the family's security activity each time Budget is opened on a
   shared device (which device, and which grown-up when a passkey was used), and each run of
   wrong PIN tries, without the PIN.

### Requirement 3: Connect bank accounts

**User Story:** As a grown-up, I want to securely connect our checking accounts and credit
cards, so that our transactions come in without typing them.

#### Acceptance Criteria

1. WHEN a grown-up chooses "Connect a bank" THEN the system SHALL start Plaid's sign-in flow.
   The grown-up signs in to the bank on Plaid's pages, and Kinwall never sees or stores bank
   usernames or passwords.
2. The system shall ask Plaid only for read-only access to transactions and balances. It shall
   not request any access that can move money, and shall not request full account or routing
   numbers.
2a. The system shall support banks that sign in through their own website or app (OAuth),
    including Chase and Wells Fargo, on phones, tablets and computers. That includes returning
    to Kinwall after the bank's own app or site.
3. WHEN the bank sign-in finishes successfully THEN the system SHALL save the connection and
   its accounts, show each account's name, type and last 4 digits, and start importing
   transactions.
4. IF the bank sign-in is cancelled or fails THEN the system SHALL save nothing, and SHALL tell
   the grown-up in plain words that the bank was not connected.
5. The system shall confirm that a sign-in result belongs to a flow that the same grown-up's
   sign-in started, and shall ignore any other result.
6. The system shall support checking, savings and credit card accounts. WHEN an account of
   another type is connected (for example a loan or an investment account) THEN the system SHALL
   leave it out of the budget, and SHALL not import its transactions.
7. The system shall let a grown-up choose, per account, whether it is a budget account.
   - Checking and credit card accounts are budget accounts by default.
   - Savings accounts are not budget accounts by default.
8. WHEN a grown-up starts connecting a bank THEN the system SHALL first list the banks already
   connected. Each shows the bank's name and its accounts' names and last 4 digits, so it's easy
   to recognize. The list says to use "Reconnect" to fix an existing bank instead of connecting
   it again. (The bank is picked on Plaid's page, so the system can't know in advance which
   one it will be.)
   - IF a new connection turns out to be the same bank with the same accounts as an existing
     one THEN the system SHALL remove the new connection at once, keep the existing one, and
     tell the grown-up in plain words that the duplicate was removed **and that it still used
     one of the family's bank connections**, which isn't given back (3.9).
8a. WHEN a newly connected bank has accounts that look like the family's disconnected accounts
    (for example after a disconnect, or after restoring an export) THEN the system SHALL keep the
    history together:
    - IF exactly one disconnected account has the same bank, type and last 4 digits THEN the
      system SHALL attach the new account to it, and SHALL say so.
    - IF the match is uncertain (no exact match, or more than one) THEN the system SHALL ask the
      grown-up to choose "Same account as [name] ••1234" or "A new account" before importing.
    - The system shall never import a transaction that the attached account already has
      (Requirement 15.6).
9. The system shall count every bank connection it has ever created, including removed ones, and
   shall show "[n] of 10 bank connections used". The limit is a setting, 10 by default, to
   match Plaid's Trial plan.
10. IF the family has used all of its bank connections THEN the system SHALL disable "Connect a
    bank" and explain why.
11. WHEN a grown-up starts connecting a bank while 2 or fewer connections remain THEN the system
    SHALL show how many remain before continuing.
12. WHILE Plaid is not set up on the server (no Plaid credentials), the system shall show
    grown-ups that bank connections are unavailable, and shall still allow budgeting with manual
    transactions.

### Requirement 4: Keep bank connections working

**User Story:** As a grown-up, I want to know when a bank connection needs attention and fix it
in a couple of taps, so that our budget doesn't silently go stale.

#### Acceptance Criteria

1. The system shall show each bank connection's status:
   - "Up to date (checked [time])"
   - "Needs you to sign in again"
   - "Bank access removed"
   - "Having trouble"
2. WHEN a bank needs the grown-up to sign in again, or the bank reports that access will expire
   soon, THEN the system SHALL show a "Reconnect" action on the Budget screen and on that
   connection.
3. WHEN a grown-up reconnects a connection that needs sign-in again THEN the system SHALL keep
   the same connection, accounts and transactions, SHALL not use up another connection slot, and
   SHALL resume importing from where it stopped.
   - IF the bank now reports different accounts THEN the system SHALL match them as in
     Requirement 3.8a.
4. IF importing for a connection fails 3 times in a row for a temporary reason THEN the system
   SHALL show "Having trouble" with a plain-words reason, and SHALL keep retrying on the normal
   schedule.
5. WHEN a grown-up chooses to disconnect a bank THEN the system SHALL ask for confirmation in a
   dialog titled `Disconnect “[bank name]”?`. The dialog shall say that:
   - the connection slot is not returned on the current Plaid plan;
   - the bank's transactions stay in the budget unless the grown-up also chooses to delete them.
6. WHEN a disconnect is confirmed THEN the system SHALL remove the connection at Plaid, SHALL
   delete its stored access credential, and SHALL keep its accounts and transactions as
   "disconnected" history, unless the grown-up chose to delete them.
7. IF removing the connection at Plaid fails THEN the system SHALL still delete the stored
   credential and stop importing, and SHALL tell the grown-up that the bank may still list
   Kinwall as connected.

### Requirement 5: Import transactions automatically

**User Story:** As a grown-up, I want new transactions to appear on their own, so that the budget
stays current without me doing anything.

#### Acceptance Criteria

1. WHILE a bank connection is working and the module is on, the system shall check that
   connection for new, changed and removed transactions at least every 6 hours.
2. WHERE the server can receive Plaid's update notices (a public HTTPS address), the system shall
   also check a connection within 15 minutes of Plaid announcing new transactions for it.
3. WHEN a grown-up taps "Refresh" THEN the system SHALL check that grown-up's connections
   promptly, at most once per connection every 15 minutes, and SHALL say when it last checked.
4. The system shall import each transaction exactly once. When a transaction is checked again,
   the system shall update it and shall never create a duplicate.
5. WHEN the bank changes a transaction that was already imported (amount, date or description)
   THEN the system SHALL update it, and SHALL keep its category, splits and note unless the
   amount change makes the splits no longer add up (see Requirement 10.6).
6. WHEN the bank removes a transaction THEN the system SHALL remove it from the budget.
7. WHEN a bank is connected THEN the system SHALL import only recent transactions: from the
   budget start month onward, and for a bank added later, from the start of the previous month
   onward. It shall not import older history.
8. IF the bank sends a transaction whose budget month (Requirement 9.7) is before the budget
   start month THEN the system SHALL not store it.
9. The system shall store, for each transaction, only what the budget needs:
   - the amount;
   - the date and the purchase date;
   - the description;
   - the merchant name;
   - pending or posted;
   - Plaid's category hint;
   - the account.

   It shall not store location, payment details or Plaid's raw response.
10. IF a first import is larger than one scheduled run can handle THEN the system SHALL continue
    it over the following runs until it is complete. It shall show "Importing…" on that
    connection meanwhile, and shall never lose or duplicate transactions if a run stops part
    way through.
11. WHILE importing, the system shall save each batch of changes together with the point to
    resume from, all or nothing. A run that stops part way through then resumes cleanly, and
    processing the same changes twice gives the same result.

### Requirement 6: Pending and posted transactions

**User Story:** As a grown-up, I want to see pending charges without them counting until they
post, because the final amount often changes (tips, gas holds). I also want any category I picked
early to carry over, so that I never sort the same purchase twice.

#### Acceptance Criteria

1. The system shall show pending transactions with a visible "Pending" label (words, not only a
   color or style).
2. The system shall **not** count pending transactions in any category's spending, group
   totals, remaining-budget amounts, income received, Uncategorized or "Needs review" amounts,
   or month totals. A pending transaction contributes exactly zero to every total, whatever it
   has been sorted into.
3. The system shall show, beside a category, the total of its pending transactions as
   information only, for example "$40.00 pending". The same goes for a month's total.
4. The system shall let a grown-up categorize, split, note or mark "Not in budget" a pending
   transaction ahead of time. A pending transaction never counts as Uncategorized, so it doesn't
   add to the sorting count until it posts.
5. WHEN a pending transaction posts THEN the system SHALL:
   - carry its category or splits, its note, its "Not in budget" choice, its budget month and
     every other choice a grown-up made over to the posted transaction;
   - show only the posted one;
   - count its final posted amount from then on.
6. WHEN a pending transaction with a single category posts with a different amount (for example
   a restaurant tip) THEN the system SHALL count the posted amount in that category.
7. IF a pending transaction with splits posts with a different amount THEN the system SHALL:
   - keep the parts as they were, and count each part in its category;
   - count the difference between the parts and the posted amount as "Needs review", so that
     every posted dollar is counted somewhere;
   - mark the transaction "Needs review" and show the pending amount, the posted amount and the
     difference in words, for example "Posted at $52.30, not $48.00. $4.30 isn't in a
     category yet.";
   - offer a one-tap way to add the difference to one of the parts.

   It stays "Needs review" until the parts add up to the posted amount.
8. WHEN a pending transaction disappears without posting (for example a released hold) THEN the
   system SHALL remove it.
9. WHEN a pending transaction posts and no early choice was made THEN the system SHALL sort it
   like any new transaction: rules first (Requirement 11), then transfer matching
   (Requirement 12).

### Requirement 7: Budget categories

**User Story:** As a grown-up, I want our own category groups and categories, so that the budget
matches how our family spends money.

#### Acceptance Criteria

1. WHEN Budget is first opened THEN the system SHALL set it up with an editable,
   EveryDollar-inspired starter list of groups and categories. A grown-up may instead start
   empty. Groups are in bold.
   - **Income:** Paycheck 1, Paycheck 2
   - **Giving:** Church, Charity
   - **Saving:** Emergency fund
   - **Housing:** Mortgage or rent, Water, Natural gas, Electricity, Internet, Trash
   - **Transportation:** Gas, Car maintenance
   - **Food:** Groceries, Restaurants
   - **Personal:** Clothing, Phone, Fun money, Hair and cosmetics, Subscriptions
   - **Lifestyle:** Pet care, Child care, Entertainment, Miscellaneous
   - **Health:** Gym, Medicine and vitamins, Doctor visits
   - **Insurance:** Health insurance, Life insurance, Auto insurance, Home or renters insurance
   - **Debt:** Credit card, Car payment, Student loan

   The starter names go through translation like any other words.
2. The system shall let a grown-up:
   - add, rename, reorder, archive and remove category groups and categories;
   - give a category an emoji;
   - move a category to another group.
3. The system shall keep at least one income group, and shall treat every category in an income
   group as an income category.
4. WHEN a grown-up removes a category that has no transactions and no plan in any month THEN the
   system SHALL delete it after a dialog titled `Delete “[name]”?`.
5. IF a grown-up removes a category that has transactions or plans THEN the system SHALL archive
   it instead:
   - it disappears from new months and from category pickers;
   - its history stays visible in the months where it was used.
6. The system shall not allow two active categories with the same name in the same group.
7. The system shall let a grown-up set the budget start month. By default it is the month
   Household Finance was first turned on, and it can be at most one month earlier. Moving it
   earlier later on doesn't bring back transactions that weren't imported; a grown-up can add
   those by hand (Requirement 14).

### Requirement 8: Plan each month (zero-based)

**User Story:** As a grown-up, I want to give every dollar of our expected income a job each
month, so that we spend on purpose.

#### Acceptance Criteria

1. The system shall show one budget per calendar month, from the budget start month onward,
   with month-to-month navigation.
2. The system shall let a grown-up set a planned amount for every income category and spending
   category in a month. Amounts are in dollars and cents, zero or more, up to $10,000,000.
3. The system shall show "Left to budget" = planned income − planned spending, and shall
   update it as soon as a plan changes.
4. WHILE "Left to budget" is above $0, the system shall show "[amount] left to budget". WHILE it
   is below $0, the system shall show "[amount] over budget". WHEN it is exactly $0 THEN the
   system SHALL show "Every dollar has a job". Each state uses words, not only color.
5. WHEN a grown-up opens a month that has no plan yet THEN the system SHALL offer "Copy last
   month's plan" and "Start from zero".
6. The system shall show planned income beside income received so far this month.
7. The system shall let a grown-up change past months' plans and categorization, so that
   mistakes can be fixed.

### Requirement 9: See what is left in each category

**User Story:** As a grown-up, I want to see at a glance how much is left in each category this
month, so that we can decide whether we can afford something.

#### Acceptance Criteria

1. The system shall show, for each spending category in a month, the planned, spent and
   remaining amounts and a progress bar.
2. The system shall compute spent as posted money out minus posted refunds, over every
   transaction split counted in that category for that budget month. Pending transactions are
   shown separately (Requirement 6.3).
3. WHEN a category's spent amount is greater than its plan THEN the system SHALL show
   "[amount] over" in words, in addition to any color.
4. The system shall show group totals (planned, spent, remaining) for each category group.
5. WHEN a grown-up taps a category THEN the system SHALL show that category's transactions for
   the month.
6. The system shall show the number of Uncategorized and "Needs review" transactions for the
   month prominently, with a single tap to start sorting them.
7. The system shall count a transaction in the budget month of its purchase date: the
   authorized date when the bank gives one, otherwise the transaction date. A grown-up can move
   a single transaction to the previous or next budget month.
8. The system shall compute all amounts in whole cents, so that totals never show rounding
   errors.

### Requirement 10: Categorize transactions

**User Story:** As a grown-up, I want to quickly sort each transaction into a category, split it
when needed, or leave it out of the budget, so that our numbers are right.

#### Acceptance Criteria

1. The system shall show a list of the month's transactions, newest first, with:
   - date, merchant or description, account, amount, money in or out, category, and Pending
     label;
   - filters for Uncategorized, Needs review, Pending, an account and a category;
   - a text search over description, merchant and note. The search runs on the server, only
     for an allowed request, and decrypts only for that request. The system shall not keep any
     unencrypted copy or search index of that text (Requirement 18.2).
2. WHEN a grown-up picks a category for a transaction THEN the system SHALL count the whole
   amount in that category, and SHALL save it in one tap.
3. The system shall let a grown-up split a transaction across two or more categories.
   - IF the parts do not add up exactly to the transaction amount THEN the system SHALL refuse
     to save, and SHALL show the difference.
4. The system shall let a grown-up mark a transaction "Not in budget", which removes it from
   every category total.
5. The system shall let a grown-up add or edit a short note on any transaction, up to 500
   characters.
6. IF a transaction's amount changes after it was split THEN the system SHALL handle it as in
   Requirement 6.7.
7. WHEN a grown-up categorizes a transaction from a merchant with no rule yet THEN the system
   SHALL offer "Always put [merchant] in [category]", which creates a merchant rule (Requirement
   11).
8. The system shall let a grown-up return a transaction to Uncategorized.

### Requirement 11: Merchant rules

**User Story:** As a grown-up, I want rules that sort transactions from known merchants
automatically, so that most of the budget sorts itself.

#### Acceptance Criteria

1. The system shall let a grown-up create, edit, reorder and delete merchant rules. Each rule has:
   - a match: the merchant or description, either **is** or **contains** some text, ignoring
     upper and lower case;
   - an outcome: a category, or "Not in budget";
   - optionally, an account it applies to.
2. WHEN a new transaction is imported and is not already categorized (Requirement 6.3) THEN the
   system SHALL apply the first matching rule in the family's rule order.
3. The system shall never change a transaction that a grown-up categorized, split or marked by
   hand, whatever a rule says.
4. WHEN a grown-up creates or edits a rule THEN the system SHALL offer to apply it to:
   - the transactions that are still Uncategorized; and
   - the transactions this rule sorted earlier.

   It shall say how many transactions will change before it applies.
5. The system shall show, for each rule, how many transactions it has sorted and when it last
   did.
6. WHEN a category used by a rule is archived or deleted THEN the system SHALL turn that rule
   off, and SHALL show it as needing a new category.
7. A rule shall apply to money in and money out alike, so that a refund from a merchant lands in
   the same category as that merchant's purchases.

### Requirement 12: Credit card payments and transfers

**User Story:** As a grown-up, I want credit card payments and moves between our own accounts
kept out of the budget, so that spending is never counted twice.

#### Acceptance Criteria

1. The system shall count credit card purchases in the budget when they are made, on the card
   account.
2. WHEN a payment from a budget account to a connected credit card is imported THEN the system
   SHALL mark both sides "Not in budget", and SHALL link them as "Card payment". The two sides
   are the money out of the paying account and the payment received on the card.
3. WHEN money leaves one connected account, the same amount arrives in another connected account
   within 5 days, and at least one side looks like a transfer or card payment THEN the system
   SHALL mark both sides "Not in budget", and SHALL link them as "Transfer". A side looks like
   one when Plaid's category hint says transfer or credit card payment, or when the money
   arrives on a credit card account. Two equal amounts with no such sign are never matched.
4. WHEN a transaction looks like a transfer or card payment but no matching other side is found
   THEN the system SHALL leave it Uncategorized, where it counts toward the number to sort, with
   the hint "Looks like a transfer or card payment". The system shall offer one tap for "Not in
   budget" and the usual category choices. A grown-up then decides; this matters most when the
   other account is not connected.
5. The system shall let a grown-up undo an automatic transfer match. Both sides then return to
   Uncategorized.
6. WHERE the family wants saving to count in the budget, the system shall let a grown-up assign
   a transfer into savings to a spending category (for example "Emergency fund"). The transfer
   then counts like spending.
7. The system shall never count the same money twice in category totals because of a transfer
   or card payment.
8. The system shall never mark a transaction "Not in budget" only because it looks like a
   transfer. It does so only when both sides are matched (12.2, 12.3), or when a grown-up or one
   of the family's rules chooses it. Matched pairs stay visible in the transaction list,
   labeled "Transfer" or "Card payment", with the undo from 12.5.

### Requirement 13: Refunds and income

**User Story:** As a grown-up, I want refunds to give money back to the category they came from
and paychecks to count as income, so that both sides of the budget are right.

#### Acceptance Criteria

1. WHEN money comes into a budget account and it is not a transfer or card payment THEN the
   system SHALL leave it Uncategorized (unless a rule applies), so that it can be sorted as
   income or as a refund.
2. WHEN a grown-up puts money in (a refund) into a spending category THEN the system SHALL
   subtract it from that category's spent amount for that budget month.
3. IF refunds make a category's spent amount negative THEN the system SHALL show the negative
   amount as "[amount] back". It shall not hide or cap it.
4. WHEN a grown-up puts money in into an income category THEN the system SHALL count it as income
   received for that budget month.
5. IF a grown-up tries to put money out into an income category THEN the system SHALL refuse
   and explain that income categories take only money coming in. A split may still combine
   both.

### Requirement 14: Manual transactions

**User Story:** As a grown-up, I want to add cash or other purchases by hand, so that the budget
includes money that doesn't go through a connected account.

#### Acceptance Criteria

1. The system shall let a grown-up add a manual transaction with date, amount, money in or out,
   description, category or splits, and an optional note.
2. The system shall label manual transactions "Added by hand", and shall let a grown-up edit and
   delete them. Deleting asks in a dialog titled `Delete “[description]”?`.
3. The system shall not let anyone delete an imported transaction. A grown-up may mark it "Not
   in budget" instead.

### Requirement 15: Back up, move and restore the budget (export and import)

**User Story:** As a grown-up, I want our budget included in Kinwall's family export, so that a
backup or a move to a new server doesn't lose our categories, plans, rules or history.

#### Acceptance Criteria

1. WHEN a grown-up's device exports the family's data THEN the system SHALL include the
   following in the export file, readable in the same way other family data in the export is:
   - category groups and categories;
   - monthly plans;
   - merchant rules;
   - accounts (name, type, last 4 digits, and whether each is a budget account);
   - transactions with their splits and notes;
   - the budget start month.
2. The system shall never include bank access credentials, Plaid identifiers that could be used
   to reach the bank, or the server's Plaid settings in an export.
3. IF an export is requested by a connected app THEN the system SHALL leave all finance data out
   of that export.
4. WHEN a grown-up starts an export while Household Finance has data THEN the system SHALL warn
   that the file will contain bank transactions, and that the file should be stored safely.
5. WHEN an export with finance data is imported THEN the system SHALL restore all of it, and
   SHALL show each imported account as "Disconnected: reconnect to resume importing".
6. WHEN an imported (disconnected) account's bank is connected again THEN the system SHALL
   attach the new connection to the existing account (confirming with the grown-up when the
   match is uncertain, Requirement 3.8a), and SHALL NOT create duplicates of transactions it
   already has.
7. IF an import is requested by a connected app THEN the system SHALL ignore the finance part of
   it.
8. Export followed by import followed by export shall produce the same finance data, apart from
   connection status.

### Requirement 16: Delete all finance data

**User Story:** As a grown-up, I want to delete everything in Household Finance in one step, so
that we can stop using it and leave nothing behind.

#### Acceptance Criteria

1. The system shall offer "Delete all budget data" at the bottom of the finance settings, in the
   danger area. It shall not sit beside a primary button.
2. WHEN a grown-up confirms it in a dialog titled `Delete all budget data?` THEN the system SHALL:
   - remove every bank connection at Plaid (best effort);
   - delete every stored access credential;
   - delete all accounts, transactions, splits, categories, plans and rules.
3. WHEN deletion finishes THEN the system SHALL report it in plain words. IF any bank could not
   be removed at Plaid THEN the system SHALL name that bank.
4. The system shall let this deletion run while the module is turned off.

### Requirement 17: Keep financial data private

**User Story:** As a grown-up, I want our financial data to go nowhere except our own Budget
screen, so that nothing leaks through other Kinwall features.

#### Acceptance Criteria

1. The system shall not include finance data, or the fact that finance data changed, in outgoing
   webhooks.
2. The system shall not offer any finance tools or finance data to MCP clients, AI connectors or
   connected apps.
3. The system shall not include finance data in the snapshot, Board, Newscast, Insights, member
   profiles, notifications, push notification text, share links or weekly planning.
4. The system shall not keep finance data in the app's offline cache on any device.
5. The system shall not write finance request bodies, response bodies, transaction details,
   amounts, merchant names, notes or bank credentials to any log.
6. The system shall show finance errors in plain words, without bank or Plaid internals,
   database details or stack traces.

### Requirement 18: Protect financial data and credentials

**User Story:** As a grown-up, I want our bank access and financial details protected at rest and
in transit, so that a leaked backup or a stolen database doesn't expose our finances.

#### Acceptance Criteria

1. The system shall encrypt each bank connection's access credential at rest with the family's
   encryption key, and shall never return it from any API.
2. The system shall encrypt at rest each transaction's description, merchant name and note, and
   each merchant rule's match text, with the family's encryption key. Amounts, dates, accounts
   and categories may stay unencrypted, so that totals can be computed.
3. IF the server has no encryption key THEN the system SHALL refuse to connect a bank or to save
   encrypted finance data, and SHALL show a grown-up the setup guidance. It shall store nothing
   unencrypted.
4. The system shall keep Plaid's client ID and secret in the server's deployment secrets, never in
   the repository, the database, the API or the export.
5. The system shall accept a Plaid update notice only if Plaid's signature, body checksum and
   timestamp (no more than 5 minutes old) are valid.
   - A notice shall only cause a check of the named connection; the system shall never trust
     transaction data from the notice itself.
   - Invalid notices shall be ignored.
6. The system shall rate-limit Plaid update notices, "Refresh" and "Connect a bank" requests.
7. The system shall not loosen the main app's Content Security Policy to connect a bank.
8. The system shall only send requests to Plaid's official API host for the configured Plaid
   environment (sandbox or production).
9. The system shall keep the sandbox and production Plaid environments separate. A connection
   made in one shall never be used against the other.

### Requirement 19: Run within free plans and on both hosts

**User Story:** As the person who runs our server, I want the module to work on the free
Cloudflare plan and on Docker, so that it costs us nothing extra and keeps Kinwall's hosting
options.

#### Acceptance Criteria

1. The system shall keep every finance request and every scheduled run within the Cloudflare
   Workers Free plan's limits for CPU time, database queries and outbound requests per
   invocation, and shall not need a Workers Paid plan.
2. The system shall keep a typical family's finance data and daily activity well within D1's free
   storage, read and write allowances. A typical family has 4 connections and about 300
   transactions a month.
3. The system shall work on Kinwall's Node/Docker host. WHERE that server cannot receive Plaid's
   update notices, imports shall rely on the schedule and "Refresh" alone.
4. The system shall add no new runtime dependency to the server unless the design shows that it
   runs on both Workers and Node.
5. The system shall return a month's budget view within 1 second of server time, for a month
   with up to 1,000 transactions.
6. The system shall keep working on the rest of Kinwall when Plaid is unreachable. Budget
   screens shall then show the last imported data and when it was last updated.

### Requirement 20: Simple, tablet-friendly, family-friendly interface

**User Story:** As a grown-up, I want the budget to be quick and pleasant on a tablet or phone,
so that keeping up takes a few minutes, not an evening.

#### Acceptance Criteria

1. The system shall make every finance screen work on a phone (390×844), in phone landscape, on
   a tablet (1024×768) and on large screens, in light and dark themes.
2. The system shall make every tappable control at least 44px, and nothing shall depend on hover.
3. The system shall let a grown-up categorize an Uncategorized transaction in at most 2 taps
   when the category is one of the 5 most recently used.
4. The system shall use Kinwall's existing styles and components, and plain words a family would
   use ("bank connection", "Not in budget", "Left to budget"). It shall not use technical terms
   ("Item", "excluded", "allocation").
5. The system shall put every word people see through Kinwall's translation system, and shall
   show money in the family currency format.
6. The system shall never use color as the only signal (over, pending, needs review, connection
   status), and shall give screen readers the same words that are shown.
7. The system shall keep the Budget screen out of the app's startup bundle (load it only when
   opened).

### Requirement 21: Easy to maintain alongside upstream Kinwall

**User Story:** As the maintainer of this fork, I want the module isolated from upstream code, so
that merging upstream Kinwall stays easy.

#### Acceptance Criteria

1. The system shall keep finance code, styles, mock data, tests and docs in finance-only files.
   Changes to shared upstream files shall be limited to registering the module: routes,
   navigation, feature switch, schedule hook, settings and environment plumbing.
2. The system shall name finance database migrations so that they can never collide with
   upstream migration numbers.
3. The system shall pass all of the repository's existing checks (`scripts/check.sh`), and shall
   include finance mock data so that the demo build shows the module.
4. The system shall document the module for families (`docs/using/`), its settings, its
   environment variables, and what is encrypted (`docs/your-data/privacy.md`). It shall list the
   fork-only changes in `FORK.md`.

---

## Appendix A: Example scenarios (BDD) for the tricky rules

These make Requirements 6, 9, 12 and 13 concrete. They become acceptance tests in the test plan.

```gherkin
Feature: Counting money correctly

  Background:
    Given a budget for December with "Dining out" planned at $200.00
    And "Chase checking" and "Chase Visa" are connected budget accounts

  Scenario: A pending charge is shown but not counted
    Given a pending $40.00 charge at "Luigi's" on "Chase Visa"
    And a grown-up has already put it in "Dining out"
    Then "Dining out" shows $0.00 spent, $200.00 remaining and "$40.00 pending"
    And the month's Uncategorized count does not include it

  Scenario: A pending charge keeps its category when it posts with a tip
    Given the pending $40.00 "Luigi's" charge is in "Dining out"
    When it posts as $48.00
    Then "Dining out" shows $48.00 spent and $152.00 remaining
    And it no longer shows anything pending
    And the transaction is not Uncategorized

  Scenario: A split pending charge posts with a different amount
    Given "Groceries" is planned at $600.00
    And a pending $48.00 charge at "Costco" on "Chase Visa"
    And a grown-up has split it as $30.00 "Groceries" and $18.00 "Dining out"
    Then "Groceries" and "Dining out" each show $0.00 spent
    When it posts as $52.30
    Then "Groceries" shows $30.00 spent and "Dining out" shows $18.00 spent
    And the month shows $4.30 as "Needs review"
    And the transaction says "Posted at $52.30, not $48.00. $4.30 isn't in a category yet."
    When a grown-up adds the $4.30 to "Groceries"
    Then "Groceries" shows $34.30 spent
    And nothing in the month needs review

  Scenario: Paying the credit card is not counted twice
    Given $500.00 of December purchases on "Chase Visa" are categorized
    When a $500.00 payment leaves "Chase checking" and arrives on "Chase Visa" 2 days later
    Then both sides are "Not in budget" and linked as "Card payment"
    And no category's spent amount changes

  Scenario: Paying a card that is not connected
    Given "Amex" is not connected
    When a $300.00 payment to "AMEX EPAYMENT" leaves "Chase checking"
    And Plaid's hint says it is a credit card payment
    Then it is Uncategorized with the hint "Looks like a transfer or card payment"
    And it counts toward the number of transactions to sort
    And it is not left out of the budget until a grown-up chooses

  Scenario: Equal amounts that don't look like a transfer stay in the budget
    Given a $50.00 Venmo payment leaves "Chase checking"
    And an unrelated $50.00 deposit arrives in "Wells Fargo checking" 3 days later
    And neither looks like a transfer or card payment
    Then both are Uncategorized and neither is linked

  Scenario: A refund returns money to its category
    Given a $60.00 purchase at "Target" categorized as "Household"
    And a merchant rule "Target → Household"
    When a $20.00 refund from "Target" is imported
    Then it is categorized as "Household" by the rule
    And "Household" shows $40.00 spent

  Scenario: A paycheck counts as income received
    Given "Paychecks" is an income category planned at $4,000.00
    When a $2,000.00 deposit is categorized as "Paychecks"
    Then income received shows $2,000.00 of $4,000.00 planned

  Scenario: A month-end purchase counts in the month it was made
    Given the budget started in November
    And a card purchase authorized on November 30 that posts on December 2
    Then it counts in November's budget

Feature: Two grown-ups, one budget

  Scenario: A change made in the meantime is not overwritten
    Given Alex and Sam both open the $48.00 "Luigi's" transaction in "Dining out"
    And Sam moves it to "Entertainment" and saves
    When Alex moves it to "Groceries" and saves
    Then Alex's save is refused with "Sam changed this since you opened it"
    And Alex sees it in "Entertainment" and can move it to "Groceries" again

Feature: Grown-up sign-in for Budget on the kitchen screen

  Background:
    Given Budget is on
    And the family has a Budget PIN

  Scenario: A grown-up unlocks the budget on the wall screen
    When someone opens Budget on the wall screen
    Then nothing from the budget is shown until it is unlocked
    When a grown-up enters the Budget PIN
    Then the budget opens on that screen only

  Scenario: The budget locks itself again
    Given Budget is unlocked on the wall screen
    When nobody taps the screen for 5 minutes
    Then Budget is locked again and shows nothing from the budget

  Scenario: Guessing the PIN
    When 5 wrong PINs are entered on the wall screen within 15 minutes
    Then that screen must wait before trying again and says how long

  Scenario: Opening Budget doesn't open anything else
    Given Budget is unlocked on the wall screen
    When someone on the wall screen opens a parent-only setting
    Then it is refused as before

  Scenario: The wall screen's own sign-in can't reach the budget
    When the wall screen's own sign-in asks the server for budget data directly
    Then it is refused

  Scenario: A kid's tablet never sees it
    When Leo's tablet asks for anything from the budget
    Then it is refused, whatever the PIN or any unlock elsewhere
```

## Appendix B: Product decisions (v4)

| Area | Decision | Where |
|---|---|---|
| Bank integration | Plaid (Trial plan, 10 connections) | Constraints, 3 |
| Initial banks | Chase and Wells Fargo (OAuth sign-in), more later | Constraints, 3.2a |
| Budgeting method | Zero-based | 8 |
| Household access | Both grown-ups have full, equal access | 2.1 |
| Grown-ups' own devices | Direct access, no extra password | 2.2 |
| Shared and wall devices | A grown-up must authenticate (passkey, or the Budget PIN if set). That opens a separate, finance-only session that expires and is never kept. | 2.3, 2A |
| Limited-access and kids' sessions | Never, enforced on the server | 2.4, 2.6 |
| Setup key (`ADMIN_API_KEY`) | Allowed, for recovery | 2.7 |
| Pending transactions | Visible and sortable early; count zero in every total until posted. A split that posts with a different amount shows the difference as "Needs review" | 6, 9.2 |
| Past transactions | Start fresh: nothing before the budget start month is imported | 5.7, 5.8, 7.7 |
| Transfers and card payments | Matched automatically only when one side looks like one; an unmatched one stays visible to sort, never silently left out | 12.3, 12.4, 12.8 |
| Simultaneous edits | Refused with "[name] changed this", never silently overwritten | 2.9 |
| Reconnecting | Keeps history; asks when the account match is uncertain | 3.8a, 4.3, 15.6 |
| Search over encrypted text | On the server, only for an allowed request; no unencrypted copy kept | 10.1, 18.2 |
| Starter categories | Editable, EveryDollar-inspired list | 7.1 |
| Navigation label | Budget, everywhere | 1.6 |
| Export | Budget included in the family export; never bank credentials | 15 |

## Release phases

The work ships in three releases. Each one is usable on its own: budgeting first, bank import
second, then backup and hardening. The design and task phases follow this order.

| Release | What families get | Requirements |
|---|---|---|
| **1: Manual budget** | Budget switch, who can see it, grown-up sign-in on shared screens, categories, monthly plans, Left to budget, manual transactions, sorting, splits, merchant rules, refunds and income, privacy, interface. Works with no bank connected. | 1, 2, 2A, 7, 8, 9, 10, 11, 13, 14, 17, 18 (1–3), 20, 21; Plaid-free parts of 19 |
| **2: Bank import** | Connect Chase and Wells Fargo, automatic import, pending and posted, card payments and transfers, connection health, reconnecting, disconnecting. | 3, 4, 5, 6, 12, 18 (4–9), 19 |
| **3: Backup and hardening** | Budget in the family export and import, matching history on reconnect after a restore, Delete all budget data, the operational and security checks to finish the job. | 15, 16, plus a hardening pass on 17–19 |
