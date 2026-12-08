# Budget

A shared, zero-based monthly budget for the grown-ups: give every dollar of income a job, sort what
you spend, and see what's left in each category. It is off until you turn it on in
**Settings → General → Features**. Budget is only for grown-ups. Kids' devices never show it, and
nothing from it reaches the Board, the Newscast, Insights, profiles, notifications, webhooks or
connected apps.

This page covers planning, sorting, rules, connecting your banks and opening Budget on a shared
screen. The demo has Budget on, with sample numbers and two made-up banks for the demo family.

## Who can open it

* **A grown-up's own device** (a full-access sign-in set to that grown-up under **Whose device is
  this?**) opens Budget directly.
* **A shared screen** (the kitchen wall, a family computer, a sign-in set to "shared") shows
  **Locked budget** in the menu. A grown-up opens it with their passkey or the Budget PIN. See
  [Budget on shared screens](sign-in-and-security.md#budget-on-shared-screens).
* **A full-access sign-in that belongs to nobody** also asks for the grown-up sign-in, and says
  "Set whose device this is to open Budget directly".
* **Kids' devices and everyday-access devices** have no Budget entry.

Both grown-ups have full, equal access. When one of you changes something, the other's open Budget
screen updates within about 20 seconds. If you both change the same thing, the second save is
refused with "[name] changed this since you opened it", and the sheet shows the current version
with what you typed still in it.

## Set up

The first time Budget opens, choose **Use the starter list** (Income, Giving, Saving, Housing,
Transportation, Food, Personal, Lifestyle, Health, Insurance and Debt, with their usual
categories) or **Start empty**. Everything can be changed later with **Edit categories** on the
Plan tab.

In **Edit categories** you can add, rename, reorder (the arrow buttons), move to another group,
give an emoji, and remove groups and categories.

* A group that holds money coming in is an income group. Budget always keeps at least one.
* Removing a category asks `Delete “Name”?`. A category that has transactions or a plan is
  **archived** instead: it disappears from new months and from pickers, and stays in the months
  where it was used. **Bring back** restores it.
* Two active categories in one group can't share a name.

## Plan the month

The **Plan** tab shows one month at a time, from the start month forward (and one month ahead).

1. A month with no plan yet offers **Copy last month's plan** or **Start from zero**.
2. Tap a category to set what you plan for it. **Left to budget** updates at once. It reads
   "$250 left to budget", "$12.50 over budget" or "Every dollar has a job".
3. Each group lists its categories with a progress bar and the words "$40 left", "$12 over" or
   "$8 back" (when refunds made spending go below zero). Group rows add up planned, spent and left.
4. Income shows planned next to received so far.

Pending charges never count. They show only as information ("$40 pending"), beside the category
and for the month. A charge counts when it posts, for the amount it posted at.

You can change past months' plans and sorting to fix a mistake.

## Sort transactions

The Plan tab shows **To sort: n** and **Needs review: n**. Tap one to start. The **Transactions**
tab lists the month newest first, with these filters: All, To sort, Needs review, Pending and Not
in budget. The **Category** filter shows only the transactions sorted into one category (a split
one shows under each of its parts). The search box looks through names and notes. A long list
loads more with **Show more**. Pending rows say **Pending**. Rows you added say **Added by hand**,
and **Added by** the grown-up's name when it was a grown-up's own device.

Tap a transaction to sort it:

* **One tap** on one of the five categories you used most recently, or pick any category from the
  list. That's two taps from the list to done. Afterwards a button offers **Always put [merchant]
  in [category]**, which makes a rule.
* **Split between categories** to share one purchase into parts. The parts have to add up exactly;
  the sheet shows the difference as you type ("$4.30 left to sort", "$0.70 too much", "The parts
  add up"). Money out can't go into an income category.
* **Not in budget** leaves it out of every total: a transfer between your own accounts, a card
  payment, anything that isn't spending. **Back to To sort** undoes any choice.
* **A row that needs review**: a split purchase posted for a different amount. Its parts stay, and
  the sheet says, for example, "Posted at $52.30, not $48. $4.30 isn't in a category yet." Tap
  **Add $4.30 to Groceries** (one chip for each part) to fix it.
* **Looks like a transfer or card payment**: Budget leaves these for you to decide; **Not in
  budget** is the first choice.
* A **note** of up to 500 characters, and **Counts in** to move one purchase to the month before or
  after the month of its date. A purchase on the 31st can count in next month, for example.
* **Always put [merchant] in the category I pick** (a switch before you sort), or the button that
  appears afterwards, makes a [rule](#rules) for that merchant.

Money you put into a spending category as a refund reduces what you spent there. Money out can't go
into an income category.

### Add by hand

**Add by hand** records cash or anything not on a bank statement: what it was, the amount, money
in or out, the date, an optional category and a note. To change what it was, the amount, money in or
out or the date, open it and edit **What you added**. To remove one, open it and choose **Delete
this purchase** (it asks first).

A transaction that came from a bank can't be deleted or have its amount, date or name changed.
Sort it, or mark it **Not in budget**, which leaves it out of every total.

## Rules

The **Rules** tab holds merchant rules: "Merchant is Corner Market → Groceries", or "Description
contains Transfer → Not in budget". Capital letters don't matter. The first matching rule in the
list wins; use the arrows to reorder. A rule never changes something you sorted yourself.

Saving a rule says how many transactions it will change (the ones still to sort and the ones this
rule sorted before, never one you sorted yourself) and asks before applying (**Apply** or **Not
now**). Applying again changes nothing the second time. Each rule shows how many transactions it
has sorted and when it last did, and who added it. A rule whose category was archived or removed
turns off and shows **Needs a new category**: open it and pick one to turn it back on. Deleting a
rule leaves the transactions it sorted where they are.

## Connect your banks

The **Accounts** tab brings your transactions in from your banks, so you don't type them. It is
optional: Budget works with transactions added by hand. Bank connections need the server to have
Plaid set up (see [Bank connections in Configuration](../self-hosting/configuration.md#budget-bank-connections-plaid)). Without it, the tab says
"Bank connections aren't set up on this server. You can still add transactions by hand."

### Connect a bank

1. On **Accounts**, choose **Connect a bank**. The sheet first lists the banks you already
   connected, with their account names and last 4 digits, so a repeat is easy to spot. To fix one of
   those, use **Reconnect** instead.
2. When 2 or fewer bank connections are left, the sheet says how many.
3. Choose **Continue to your bank**. Your bank's sign-in opens in a **new tab** of your browser, not
   inside Kinwall, so banks that sign in through their own app or site (Chase and Wells Fargo, for
   example) work. If the tab doesn't open, use **Open your bank's page again**.
4. Kinwall shows **Waiting for your bank…** and notices by itself when you finish. Close that sheet
   with **Cancel** at any time: nothing is saved until the sign-in finishes.
5. Each account shows its name and last 4 digits. Checking accounts and credit cards count in the
   budget; savings accounts don't until you turn on **Counts in the budget**. Loans and investment
   accounts are left out, and their transactions are not imported.

If you close the bank's page without finishing, the sheet says "Your bank wasn't connected." and
nothing is saved. If it turns out to be the same bank and accounts as one you already have, the new
connection is removed and the sheet says so, and that it **still used one of your bank
connections**, which isn't given back.

Kinwall asks your bank for read-only access to your transactions and balances. It can't move
money, and it never sees your bank username or password.

### Bank connections used

The Accounts tab shows "3 of 10 bank connections used". Every connection you ever make uses one,
including a duplicate that was removed, and **disconnecting does not give one back** (this follows
the current Plaid plan). **Reconnect** keeps the same connection, so it uses none. Connecting the
same bank again after you disconnected it uses a new one. When 2 or fewer are left, **Connect a
bank** says how many. When every connection is used, it is off and says why. You can still add
transactions by hand. Whoever runs the server can change the limit (see
[Configuration](../self-hosting/configuration.md)).

### Keep a bank working

Each bank shows its state in words, with when it was last updated and who added it:

* **Importing…**: the first transactions are coming in.
* **Up to date (checked 12 minutes ago)**.
* **Needs you to sign in again**: use **Reconnect**. You sign in on the bank's page again and
  importing picks up where it stopped. The accounts and transactions stay, and no bank connection
  is used. A line above the Budget tabs also offers **Reconnect** while a bank needs it, or says
  its access ends soon ("Access ends soon" on the bank, with **Reconnect** there too).
* **Bank access removed**: the bank says Kinwall's access is gone, for example because you removed
  it in your bank's own settings. Its history stays. Disconnect it, then connect it again to keep
  importing; that uses a new bank connection.
* **Having trouble**: "[bank] isn't responding. We'll keep trying." Kinwall retries on its own.
* **Disconnected**: importing has stopped; the transactions stay. The bank stays in the list with
  its accounts.
* **Disconnected: reconnect to resume importing**: the bank came back from a backup. Its accounts
  and transactions are all here, but no bank is connected yet. Connect the bank again to pick up
  where the backup left off.

**Last updated** says when Kinwall last heard from the bank. **Refresh** checks one bank for new
transactions now, once every 15 minutes per bank. Right after a check, **Refresh** is off and says
when it works again ("You can check again in 12 minutes"). It is also off while a bank needs you to
sign in again, or while its accounts wait to be matched. Kinwall checks on its own as well, and
sooner when your bank tells it something new arrived (if the server can be reached by your bank;
see [Configuration](../self-hosting/configuration.md#budget-bank-connections-plaid)).

### Accounts that look like ones you had

If you connect a bank again after disconnecting it (or after restoring a backup), Kinwall keeps the
history together. An account with the same bank, type and last 4 digits as a disconnected one joins
it, and the sheet says so. When it can't tell, it asks **Same account as [name] ••1234** or **A new
account** before importing anything. Nothing is imported twice.

### Disconnect a bank

On the bank's **More…** sheet, choose **Disconnect this bank**. The dialog `Disconnect “[bank]”?`
says the bank connection isn't given back, and that its transactions stay in the budget unless you
tick **Also delete its transactions**. Kinwall removes the connection at your bank's data provider
and deletes the stored access. If that last step fails, you still get **Disconnected here. [bank]
may still list Kinwall as connected.** In that case you can also remove Kinwall in your bank's own
settings. The bank connection still counts as used. Its accounts and transactions stay as history
from a disconnected bank. With **Also delete its transactions**, they are deleted instead; your plan,
categories and rules stay either way.

### Pending, transfers and card payments

Pending charges show **Pending** and count zero until they post (see [Plan the
month](#plan-the-month)). Your choices follow the charge: if you sort a pending charge, the choice
stays when it posts, even if the bank changes its details or amount a little.

Money moved between your own connected accounts, and card payments (the payment leaving a checking
account and arriving on a card), are matched and left out of the budget so nothing counts twice,
but only when one side looks like a transfer or card payment. Both sides stay in the list, labeled
**Transfer** or **Card payment**. If nothing matches, the row stays in **To sort** with the hint
"Looks like a transfer or card payment", and is never hidden. Open a matched row and choose **Undo
match**: both sides go back to **To sort** (Uncategorized) and aren't matched again by themselves,
unless someone sorted one side meanwhile, which keeps its category. That is also how to count a
move into savings in a category like "Emergency fund".

### What Kinwall keeps

The bank's name, your accounts' names, last 4 digits and balances, and your transactions. Bank
access is stored encrypted and is never shown or put in a backup. See
[Privacy](../your-data/privacy.md).

## Settings

**Settings → Family → Budget** (a grown-up's own device only):

* **Budget starts in**: the first month shown. It starts as the month you turned Budget on, and can
  be one month earlier.
* **Budget PIN**: a PIN of 6 to 12 digits for opening Budget on shared screens. Set, change or
  remove it only on your own device.
* **Delete all budget data** (at the bottom): removes every bank at Plaid, every saved bank
  sign-in, and all accounts, transactions, categories, plans and rules, the start month and the
  PIN. It works while Budget is off. Only the count of bank connections used stays. Export first
  if you want a copy.

## Your data

Budget keeps what you enter in its own tables. Names, notes and rule text are encrypted at rest.
See [Privacy](../your-data/privacy.md). Nothing from Budget is stored for offline use in the
browser, and a shared screen's Budget session lives only in memory.

The family export includes Budget when a grown-up downloads it from their own device (or a shared
screen with Budget open). The file holds your bank transactions in plain words, so keep it safe;
Kinwall asks before saving it. Importing it brings every bank back as disconnected: reconnect each
one in **Accounts**, and nothing is added twice. See [Export and import](../your-data/export-import.md).
