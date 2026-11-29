# Development backlog

Work for Claude that is agreed but not yet built. Items move to `CHANGELOG.md` when done.
(Things only Jammy can do are in `TODO-JAMMY.md`.)

## B1 — Backup to a file or folder, and restore from it (asked 27 Nov 2026)

**Already in 1.0.0-beta.1** (Settings › Updates & backups, Owner only):
- Automatic daily backup on the server, last 7 kept, plus a backup before every update and restore.
- "Back up now".
- A second copy of every backup (with photos) to a folder you choose, such as a NAS or USB drive.
- Restore from one of those backups, after a check, by typing the confirmation word and the
  Owner password. A safety backup is taken first.

**To build:**
1. **Backup to a file.** "Download backup" gives one file (e.g. `MyWineCorks-my-cellar-20261127.mwcbackup`)
   with the database and photos, which you can keep anywhere. It works on cloud workspaces too,
   where there is no folder to copy to.
2. **Automatic backup to a folder: settings.** How often (daily, or every N hours), what time, how many
   to keep in the folder, and photos on or off. Shows the last success, and a warning in the app and an
   email to the Owner when copying fails for 2 days.
3. **Restore from a file or folder.** Choose a `.mwcbackup` file, or a backup in the copy folder, as well
   as the server's own list. Same safety steps: check the file is genuine, from this workspace and not
   from a newer version; type the confirmation word and the Owner password; take a safety backup first.
   Write it to the change log.
4. **Restore onto a new computer.** On a fresh install, the first-run screen offers "Restore from a
   backup" next to "Create company", so a lost PC can be replaced without copying files by hand.
5. **Space limits.** Today each kind is capped (daily 7, manual 5, before-update 5, before-restore 5), the
   copy folder holds the same set, and photos are mirrored once rather than in every backup. Add: the
   number to keep per kind as a setting, a total size shown on the page, and removal of photos from the
   mirror 30 days after they are deleted in the app (today they stay there).
6. **Optional: encryption.** A password on the backup file, so a lost USB drive does not expose prices
   and customers. Without the password the file cannot be restored, so it must be kept safe.
7. Permissions: Owner only (decision 17). Tests for each restore check. Manual chapter "Running your own
   server" updated in both languages.

## B2 — Shrink photos on upload (found 27 Nov 2026 while costing the cloud)

Wine photos are stored exactly as the phone takes them (often 3–5 MB, up to 15 MB). Resize in the
browser before upload to about 1600 px on the long side, JPEG ≈ 80 % (≈ 200–400 KB), and keep a small
thumbnail (≈ 400 px) for lists and the portal. About 90 % less disk and backup space, and faster pages
on phones and in the portal. A one-time tool shrinks photos already stored (with a backup first).

## B3 — Support centre with video lessons (asked 27 Nov 2026)

A support page on MyWineCorks.com behind the client sign-in (the existing Client account, one-time email
link). It has short screen-recorded videos for every function, in zh-TW and en (or zh with subtitles):
first sign-in, storage and labels, stock-in, finding wine, moving and stocktake, the phone app, orders,
customer portal and catalogs, AI, users and roles, import, backups and restore, updates.
- Each video sits next to its manual chapter and has a search box; it is grouped by plan, so a Collector
  does not see merchant topics.
- Hosting: private videos (e.g. Cloudflare Stream or Vimeo with domain lock), or files served only to
  signed-in clients. Not public on YouTube.
- Also on the page: "Contact support" (goes to HQ › Website requests as a support ticket), release
  notes, and the status of their license.
- Jammy records the videos (or Claude writes the scripts and shot list first, then Jammy records).

## B4 — AI: our add-on, or the client's own Claude API key (asked 27 Nov 2026)

Two ways to switch on AI, chosen per license in HQ:
1. **MyWineCorks AI (add-on):** as now, through our gateway, with a monthly allowance, billed by us.
2. **Bring your own key:** the client pastes their own Claude API key (Owner only, Settings › AI). They pay
   Anthropic directly; there is no allowance from us and no AI add-on price.
- The key is stored encrypted, is never shown again after it is saved, and is never sent to phones, the
  portal or exports. A "Test key" button checks it. It is written to the change log as "AI key changed",
  without the key itself.
- The requests still go through the gateway, so the prompts, label rules and usage display stay the same.
  The gateway uses the client's key for that license and does not count it against our cap.
- Decision for Jammy: does bring-your-own-key need the AI module in the plan (a small fee), or is it free?

## B5 — Remote access for staff of self-hosted clients (asked 28 Nov 2026)

Today, on a self-hosted server: the customer portal already works anywhere (it runs in our cloud; the server
syncs outbound only). Staff phones and browsers only reach the server on the office network; away from it
they use the phone's offline copy, or a VPN the client sets up themselves.

Build: an outbound-only tunnel (Cloudflare Tunnel) from the client's server to
`https://<workspace>.remote.mywinecorks.com`.
- No router changes, no open ports; real TLS certificate, so phones need no office certificate.
- Off by default. The Owner turns it on in Settings, with an optional list of roles allowed remote access.
- Same sign-in, 2-step verification, permissions and data-visibility rules as on site.
- Every remote sign-in is written to the change log; HQ shows which installations use it.
- Provisioned from HQ (tunnel token per license); stops when the license is locked or revoked.
- Spec decision log entry needed (extends decision 18; keeps "self-hosted servers only make outbound
  connections").

## B6 — Customer storage 寄放 (asked 29 Nov 2026) — built in 1.0.0-beta.2 (spec §24 / decision 30)

The client keeps wines that belong to one of their customers in the client's cellar, records when each
bottle came in and went out, and may charge for storage.

**Ownership.** A bottle gets an owner: the client (as today) or a customer. Customer-owned bottles:
- are **not** the client's stock — excluded from stock value, cost, profit, available stock, catalogs,
  the portal offer and orders; they cannot be sold or reserved by mistake;
- keep everything else: bottle number and label, location, moves, stocktake (counted and shown separately),
  condition notes and photos at intake, the change log.

**Coming in (寄入).** Two ways:
1. *Bought here and left with us* — on an order, "keep in storage" instead of shipping: the bottles stay in
   place, ownership passes to the customer, the order closes as delivered-to-storage.
2. *Brought in by the customer* — a storage intake: customer, wines (search or AI label read), bottles,
   condition, declared value, location; labels printed; a signed intake receipt (PDF).

**Going out (取回).** Pick-up or delivery of some or all bottles, from the customer's storage page, a staff
action or a portal request; scan to pick; a release receipt (PDF); date and staff recorded per bottle.
A bottle can also go back to the client (customer sells it back) — recorded as a purchase.

**Storage charges.** A charge plan per customer (with a default in Settings): per bottle per month, per case
per month, per locker/slot per month, or a flat monthly fee; an optional free period (e.g. the first
12 months free for wines bought here); billing monthly, quarterly or yearly in advance. The app works out
bottle-days per period and produces a statement (PDF/Excel). Payment stays offline (decision 4): mark
statements paid or unpaid. Overdue storage can block pick-up until paid (setting).

**Customer portal.** "My stored wines": wine, quantity, in-date, declared value, statements. "Request
pick-up / delivery". Never: locations, bottle numbers or the client's costs (§9.3 still applies).

**Reports.** Stored bottles by customer, space used per locker, storage income, statements due, aging.

**Permissions.** New module "Storage": view, intake/release, charges (with the data-visibility rules).
Every action is in the change log. Spec: new section and a decisions-log entry before building.
