# Wave 3b-2b-2 rollout runbook: restock items from the refund page

Owner queries: `w3b2b2-owner-counts.sql` (blocks 1–5). Rehearsed by the lead on 2026-12-25 on a disposable local Postgres 16: the
95 earlier migrations with stock history and refund rows in them, block 1, the apply script, a second apply ("already exists"),
block 2; blocks 2–5 on the database of the browser run. Supabase itself is not rehearsed (**UNVERIFIED**).

## 0. In short

What ships: on the refund page, units the customer sends back can go back in stock with the same press. One migration. No new variable.

| Who       | Does                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| **Owner** | Picks the time, runs SQL in the Supabase SQL Editor (R1–R3), tells staff. No Railway. |
| **Opus**  | Railway (through the owner's browser session), git, checks, evidence.                 |

**Order (the only supported one):**
wave 3b-2b-1 live, its **worker** running everywhere → gates → owner check → hold `runtime-api` + `admin-web` + `storefront` →
**migration** → **worker** → **runtime-api** → old API instances REMOVED → **admin-web** → `storefront`.

Why this order:

- The worker of 3b-2b-1 is the first one that accepts a seventh kind of stock history. An older worker stops counting shipments after
  this migration. So this release never goes in the same step as 3b-2b-1: its worker must already be ACTIVE.
- The new worker and the new API read the new columns, so the migration comes before both.
- An old API instance does not count stock a refund put back, so a return handled by it could put the same units back again. The box
  arrives with the web, after the old instances are gone.

Refunds and returns do **not** need a pause for this wave alone. The migration checks the stock history again and blocks it while it
does, so run it in a **quiet hour**; it gives up after 5 seconds of waiting and changes nothing.

A failed or unexpected result **stops** the release. Nothing is improvised. Production migrations are the owner's hand-run SQL
only: never `prisma migrate deploy` or `prisma migrate resolve`. For every query Opus sends the **full SQL text** of that one
block with its expected result, one at a time, and waits for the screenshot.

## 1. Gates (all true before anything)

- [ ] Wave 3b-2b-1 is released, its after-checks are clean, and its worker is the only ACTIVE worker.
- [ ] Independent review of the whole range approved. PR #47 out of draft, CI fully green on its final head.
- [ ] The DB Integration job log shows the order refund and restock suites **executed**, none skipped.
- [ ] PR #47 merged to `main`. Merging deploys nothing. Opus records the **merge SHA** and the migration blob id
      (`git rev-parse <SHA>:packages/db/prisma/schema/migrations/20261217000000_order_refund_restock/migration.sql`; now
      `c8c0eed4687702046ba9b912bcbe390fa4896d56`).
- [ ] The merge SHA is a fast-forward of the deploy branch `morbeh/w0-w17-w12`.

## 2. Railway: read and hold (Opus)

As in section 4 of `w3b1b3-rollout-runbook.md`: record source, branch and ACTIVE deployment of every service; the pre-deploy command
of `runtime-api` must be empty; hold `runtime-api`, `admin-web` and `storefront`, reload, confirm. `worker` stays connected.

## 3. Owner steps

### R1. Before — run BLOCK 1

**Expected:** `sees_all_tenants = true`, `refund_page_wave_present = true`, `new_columns_present = 0`, `unknown_kinds = 0`.
`history_rows` is only information: above 500,000, stop and ask Opus, because the check would take longer.

### R2. The migration

Opus gives you one file, `w3b2b2-apply.sql`, built from the merge SHA. Open a **new** tab, paste the whole file, press **Run once**.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- the whole of migration.sql, unchanged
COMMIT;
```

**Expected:** `Success. No rows returned`. Anything else: do not run it again; go to R3.

### R3. Confirm — run BLOCK 2

**Expected:** `migration_ok = true`, `new_columns = 4`, `checks = 4`, `once_index = 1`, `ledger_index = 1`.

| What you saw                                 | What it means                | What to do                                             |
| -------------------------------------------- | ---------------------------- | ------------------------------------------------------ |
| `migration_ok = true`                        | applied                      | go on                                                  |
| `new_columns = 0`, after a lock timeout      | the stock history was busy   | run `ROLLBACK;`, wait a few minutes, tell Opus         |
| `new_columns = 0`, after another error       | rolled back, nothing changed | run `ROLLBACK;`, stop, send the error                  |
| page lost, or the spinner never ended        | unknown                      | new tab, BLOCK 2; do not apply again before reading it |
| `new_columns = 4` but `migration_ok = false` | applied, something differs   | stop, send the screenshot                              |

The running version ignores the new columns. Never undo the migration.

## 4. Worker, then runtime-api (Opus)

1. Right after R3: the running worker still counts shipments, no `schema_missing` and no `delivery_withheld` in its log.
2. Fast-forward `morbeh/w0-w17-w12` to the merge SHA (no force). Only the worker deploys. One ACTIVE at the merge SHA, the previous one
   **REMOVED**; `worker.consumers_registered` in the log; no `schema_missing`, no `delivery_withheld`.
3. Deploy the merge SHA on `runtime-api`. `GET /healthz` and `GET /readyz` are 200. This wave adds no route, so the build is proved by the
   deployment's commit, not by a request.
4. Open one order and one item's stock history in the admin, still on the old web: both load.
5. **Drain:** exactly one ACTIVE `runtime-api` at the merge SHA, every earlier one **REMOVED**, before the web.

## 5. admin-web

1. Deploy the merge SHA on `admin-web`; one ACTIVE, old REMOVED. `GET https://<ADMIN_HOST>/api/healthz` is a direct 200.
2. Read-only: on the refund page of a shipped, paid order, type a quantity under **Fulfilled**: **Restock items** appears, ticked. Leave
   the page without refunding.
3. Reconnect the held triggers, always choosing `morbeh/w0-w17-w12`. This wave changes nothing in `storefront`.
4. Everyone **reloads** open admin pages. The owner sends section 6 to staff.

No refund is tried in production as a test. After the first real one with the box ticked, BLOCK 3 must be empty.

## 6. What staff should know (send this)

- When you refund items the customer already has, **Restock items** puts them back in stock, at the place they were shipped from.
- It is **on** by default. Turn it off if the customer keeps the items, or if you already added them back yourself.
- If the items are not back yet, turn it off and open a return when they come.
- If they were shipped from two places, choose which one.
- Stock changes only when the refund is confirmed as paid.
- The order says what went back. If it says "not put back in stock", count that item and adjust it by hand.

## 7. After checks

BLOCKS 3 and 4 the same day and the next day. Any row in BLOCK 3 goes to Opus. A row in BLOCK 4 is a count for the shop to check.

## 8. Rollback

1. **Web first, and usually only the web.** The older web on the new API was tested: it refunds as before and restocks nothing.
2. **The API goes back only if BLOCK 5 shows 0 and 0**, and the web went back first. Otherwise fix forward.
3. **Worker:** stays. **Database:** never undone; 3b-2b-1 was tested on it.

## 9. Go / no-go

**Go** only if all are true: gates · R1 as expected · holds confirmed · `migration_ok` · worker verified · API verified and old
instances REMOVED.

**Not in this release:** each line's own discount (3b-2b-3), cancelling and editing an order (3b-3, 3b-4), Finance postings for refunds.

## Evidence

| Item                                                 | Value |
| ---------------------------------------------------- | ----- |
| Merge SHA / migration blob / CI run                  |       |
| BLOCK 1                                              |       |
| Previous deployment ids, holds                       |       |
| Apply output and time, BLOCK 2                       |       |
| Worker, runtime-api, admin-web (ids, old REMOVED at) |       |
| BLOCKS 3 and 4 after the first refund, and next day  |       |
