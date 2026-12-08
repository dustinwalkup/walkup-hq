# Deleting everything

Kinwall has no in-app "delete my family" button. Your data lives wherever you deployed it, so you delete it there.

On a parent's device, **Settings → Access → Your data → Deleting your family's data** sums up the steps below and links here.

## Before you delete

* Optionally **Download export** (Settings → Access → Your data).
* Remove connected accounts in **Settings → Calendars** if you want Kinwall's access revoked at the provider. Removing a Google account revokes its token (best effort). For Microsoft and CalDAV, also revoke the app or app-specific password in your account settings.
* Delete [connected apps](../settings/access.md#connected-apps) and API keys if the instance might keep running for a while.

Removing a calendar or account from Kinwall never deletes anything at Google, Outlook or iCloud.

## Delete only the budget

**Settings → Family → Budget → Delete all budget data** (a grown-up's own device, or a shared screen signed in to Budget). It asks "Delete all budget data?" first, then:

* removes every connected bank at Plaid (as well as it can), so your bank no longer lists Kinwall as connected;
* deletes every saved bank access credential;
* deletes every account, transaction, category, plan and rule, the Budget start month and the Budget PIN.

It says when it's done, and names any bank that couldn't be removed at Plaid: remove Kinwall in that bank's own settings. It works while Budget is turned off, and it can't be undone: **Download export** first if you want a copy. Only the count of bank connections used stays, because Plaid's Trial plan counts a removed bank too. API: `DELETE /api/budget`.

## Docker / Node

```bash
docker rm -f kinwall
rm -rf ./data        # kinwall.sqlite + encryption.key
```

Delete any backups of `data/` too.

## Home Assistant add-on

Uninstall the add-on. Its `/data` is removed with it. Older Home Assistant backups still contain it.

## Cloudflare Workers

```bash
npx wrangler delete kinwall
npx wrangler d1 delete kinwall
```

Or delete the Worker and the D1 database in the dashboard. D1 Time Travel history goes with the database.

## Hosted by someone else

If your host set it up, **Settings → Access → Your data → Manage or delete this family** links to your host's page for this. Anything the host does on your instance shows up under [Hosting activity](../settings/access.md#hosting-activity).
