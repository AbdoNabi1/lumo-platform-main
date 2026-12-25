# Wave 3b-2b-1 rollout runbook: the refund page

Owner queries: `w3b2b-owner-counts.sql` (blocks 1–5). Rehearsed by the lead on 2026-12-25 on a disposable local Postgres 16: the
94 earlier migrations, block 1, the apply script, a second apply ("already exists"), block 2; blocks 3–5 on the database of the
browser run. Supabase itself is not rehearsed (**UNVERIFIED**).

## 0. In short

What ships: **Refund** on an order opens a page where staff choose units, shipping and an amount, write a note and decide whether the
customer gets an email. Units refunded before they shipped leave the order and go back on sale. One migration. No new variable.

| Who       | Does                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| **Owner** | Picks the time, runs SQL in the Supabase SQL Editor (R1–R3), tells staff. No Railway. |
| **Opus**  | Railway (through the owner's browser session), git, checks, evidence.                 |

**Order (the only supported one):**
wave 3b-2a released → gates → owner check → hold `runtime-api` + `admin-web` + `storefront` → **migration** → **worker** →
**runtime-api** → old API instances REMOVED → **admin-web** → `storefront`.

Why this order:

- The new worker and the new API read the two new tables on **every** order. Without them no order opens, so the migration is first.
- The worker closes a refund's choice when its money is known, so it is there before the API stores one.
- An old API instance would still offer refunded units for shipping. The page that refunds units arrives with the web, after they are gone.

Refunds do **not** need a pause for this wave alone: until the new web is live, staff keep the old button, and old web on new API was
tested. In one sitting with 3b-2a, that wave's own pause (its step R2) covers both.

A failed or unexpected result **stops** the release. Nothing is improvised. Production migrations are the owner's hand-run SQL
only: never `prisma migrate deploy` or `prisma migrate resolve`. For every query Opus sends the **full SQL text** of that one
block with its expected result, one at a time, and waits for the screenshot.

## 1. Gates (all true before anything)

- [ ] Wave 3b-2a is released and its after-checks are clean (`w3b2a-rollout-runbook.md`). Same sitting is fine; never before it.
- [ ] Independent review of the whole range approved. PR #46 out of draft, CI fully green on its final head.
- [ ] The DB Integration job log shows the order refund request suites **executed**, none skipped.
- [ ] PR #46 merged to `main`. Merging deploys nothing. Opus records the **merge SHA** and the migration blob id
      (`git rev-parse <SHA>:packages/db/prisma/schema/migrations/20261216000000_order_refund_requests/migration.sql`; now
      `16c3698232e4d78f821184e6e9236e6168de53be`).
- [ ] The merge SHA is a fast-forward of the deploy branch `morbeh/w0-w17-w12`.

## 2. Railway: read and hold (Opus)

As in section 4 of `w3b1b3-rollout-runbook.md`: record source, branch and ACTIVE deployment of every service; the pre-deploy command
of `runtime-api` must be empty; hold `runtime-api`, `admin-web` and `storefront`, reload, confirm. `worker` stays connected.

## 3. Owner steps

### R1. Before — run BLOCK 1

**Expected:** `sees_all_tenants = true`, `refund_money_wave_present = true`, `new_tables_present = 0`.
Anything else: stop. If `new_tables_present` is above 0, run BLOCK 2 and send both.

### R2. The migration

Opus gives you one file, `w3b2b-apply.sql`, built from the merge SHA. Open a **new** tab, paste the whole file, press **Run once**.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- the whole of migration.sql, unchanged
COMMIT;
```

It creates two empty tables and touches no table that exists, so nothing in the shop waits for it.

**Expected:** `Success. No rows returned`. Anything else: do not run it again; go to R3.

### R3. Confirm — run BLOCK 2

**Expected:** `migration_ok = true`, `new_tables = 2`, `protected_tables = 2`, `policies = 2`, `checks = 9`, `links = 1`, `indexes = 4`.

| What you saw                                | What it means                | What to do                                             |
| ------------------------------------------- | ---------------------------- | ------------------------------------------------------ |
| `migration_ok = true`                       | applied                      | go on                                                  |
| `new_tables = 0`, after an error            | rolled back, nothing changed | run `ROLLBACK;`, stop, send the error                  |
| page lost, or the spinner never ended       | unknown                      | new tab, BLOCK 2; do not apply again before reading it |
| `new_tables = 2` but `migration_ok = false` | applied, something differs   | stop, send the screenshot                              |

The running version ignores the new tables. Never undo the migration.

## 4. Worker, then runtime-api (Opus)

1. Fast-forward `morbeh/w0-w17-w12` to the merge SHA (no force). Only the worker deploys. One ACTIVE at the merge SHA, the previous one
   **REMOVED**; log `worker.consumers_registered` lists `orders.refund-request-paid` and `orders.refund-request-unpaid`; no
   `schema_missing`, no `delivery_withheld`.
2. Deploy the merge SHA on `runtime-api`. Without signing in, on `https://<API_HOST>`:

   | Request                                     | Expected                      |
   | ------------------------------------------- | ----------------------------- |
   | `GET /healthz`, `GET /readyz`               | 200                           |
   | `POST /api/v1/no-such-route` (control)      | 404                           |
   | `POST /api/v1/orders/<zeros>/refunds`       | **401** (404 = the old build) |
   | `GET /api/v1/orders/<zeros>/refund-context` | **401** (404 = the old build) |

   `<zeros>` = `00000000-0000-4000-8000-000000000000`. If the control is also 401, this proves nothing.

3. Open one order in the admin, still on the old web: it loads. A general error here means the tables are missing: stop.
4. **Drain:** exactly one ACTIVE `runtime-api` at the merge SHA, every earlier one **REMOVED**, before the web.

## 5. admin-web

1. Deploy the merge SHA on `admin-web`; one ACTIVE, old REMOVED. `GET https://<ADMIN_HOST>/api/healthz` is a direct 200.
2. Read-only: a paid order's **Refund** opens the page with its items and the right "available to refund". Press nothing.
3. Reconnect the held triggers, always choosing `morbeh/w0-w17-w12`. This wave changes nothing in `storefront`.
4. Everyone **reloads** open admin pages. The owner sends section 6 to staff.

No refund is tried in production as a test. The first real one is watched: BLOCKS 3 and 4 after it must not list it.

## 6. What staff should know (send this)

- **Refund** now opens a page. Choose how many of each item, and the shipping if you want. You can change the amount.
- **Items that have not shipped** leave the order when you refund them: do not pack them. The packing slip already leaves them out.
- **Items the customer has:** a refund here returns the money only, stock does not change. If the items are coming back, open a return.
- **Items in a fulfillment that has not shipped:** cancel that fulfillment first.
- **Cash:** the page only records it. You hand the money back yourself.
- The reason is for you and your team. The customer never sees it.
- "Refund not confirmed" works as before: do not refund it another way.

## 7. After checks

BLOCKS 3 and 4 the same day and the next day. A `pending` row in BLOCK 3 over a day old needs an admin. Any row in BLOCK 4 goes to Opus.

## 8. Rollback

1. **Web first, and usually only the web.** The old web on the new API was tested: its button refunds all that is left, once.
2. **The API goes back only if BLOCK 5 returns no rows**, and the web went back first. With a row, the old version would offer units for
   shipping whose money was already returned. Fix forward instead.
3. **Worker:** stays. **Database:** never undone; the previous version ignores the new tables.

## 9. Go / no-go

**Go** only if all are true: gates · R1 as expected · holds confirmed · `migration_ok` · worker verified · API verified and old
instances REMOVED.

**Not in this release:** putting refunded units that had shipped back in stock from this page (3b-2b-2), cancelling and editing an order
(3b-3, 3b-4), Finance postings for refunds.

## Evidence

| Item                                                 | Value |
| ---------------------------------------------------- | ----- |
| Merge SHA / migration blob / CI run                  |       |
| BLOCK 1                                              |       |
| Previous deployment ids, holds                       |       |
| Apply output and time, BLOCK 2                       |       |
| Worker, runtime-api, admin-web (ids, old REMOVED at) |       |
| BLOCKS 3 and 4 after the first refund, and next day  |       |
