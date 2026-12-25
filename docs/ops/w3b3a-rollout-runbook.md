# Wave 3b-3a rollout runbook: cancel an order from its page

Owner queries: `w3b3a-owner-counts.sql` (blocks 1–5). Rehearsed by the lead on 2026-12-25 on a disposable local Postgres 16: the 96
earlier migrations, block 1, the apply script, a second apply ("already exists"), block 2; blocks 2–4 on the database of the browser
run, and block 3 against rows broken on purpose. Supabase itself is not rehearsed (**UNVERIFIED**).

## 0. In short

What ships: "Cancel order" asks for a reason and what to do with the money, and works on a paid order that has not shipped. One
migration (one new table). No new variable.

| Who       | Does                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| **Owner** | Picks the time, runs SQL in the Supabase SQL Editor (R1–R3), tells staff. No Railway. |
| **Opus**  | Railway (through the owner's browser session), git, checks, evidence.                 |

**Order (the only supported one):**
wave 3b-2b-2 live and clean → gates → owner check → hold `runtime-api` + `admin-web` + `storefront` → **migration** → **worker** →
**runtime-api** → old API instances REMOVED → **admin-web** → `storefront`.

Why this order:

- The cancellation is one transaction that writes the new table. Before the migration it fails and changes nothing, and the order page
  offers no cancellation.
- An old API instance could still ask a carrier for a label while a new one cancels the order. The new button arrives with the web,
  after the old instances are gone.

No pause for staff and no lock on a table that exists. A failed or unexpected result **stops** the release. Nothing is improvised.
Production migrations are the owner's hand-run SQL only: never `prisma migrate deploy` or `prisma migrate resolve`. For every query
Opus sends the **full SQL text** of that one block with its expected result, one at a time, and waits for the screenshot.

## 1. Gates (all true before anything)

- [ ] Waves 3b-2a, 3b-2b-1 and 3b-2b-2 are released and their after-checks are clean.
- [ ] Independent review of the whole range approved. PR #48 out of draft, CI fully green on its final head.
- [ ] The DB Integration job log shows the order cancellation suites **executed**, none skipped.
- [ ] PR #48 merged to `main`. Merging deploys nothing. Opus records the **merge SHA** and the migration blob id
      (`git rev-parse <SHA>:packages/db/prisma/schema/migrations/20261218000000_order_cancellations/migration.sql`; now
      `b379d15a14953c97c3d767fe408a0331644c4ad9`).
- [ ] The merge SHA is a fast-forward of the deploy branch `morbeh/w0-w17-w12`.

## 2. Railway: read and hold (Opus)

As in section 4 of `w3b1b3-rollout-runbook.md`: record source, branch and ACTIVE deployment of every service; the pre-deploy command
of `runtime-api` must be empty; hold `runtime-api`, `admin-web` and `storefront`, reload, confirm. `worker` stays connected.

## 3. Owner steps

### R1. Before — run BLOCK 1

**Expected:** `sees_all_tenants = true`, `restock_wave_present = true`, `new_tables_present = 0`.

### R2. The migration

Opus gives you one file, `w3b3a-apply.sql`, built from the merge SHA. Open a **new** tab, paste the whole file, press **Run once**.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- the whole of migration.sql, unchanged
COMMIT;
```

**Expected:** `Success. No rows returned`. A notice that the policy "does not exist, skipping" is normal. Anything else: do not run it
again; go to R3.

### R3. Confirm — run BLOCK 2

**Expected:** `migration_ok = true`, `new_columns = 8`, `checks = 2`, `protected_tables = 1`, `policies = 1`, `one_per_order = 1`.

| What you saw                                 | What it means                | What to do                                             |
| -------------------------------------------- | ---------------------------- | ------------------------------------------------------ |
| `migration_ok = true`                        | applied                      | go on                                                  |
| `new_columns = 0`, after an error            | rolled back, nothing changed | run `ROLLBACK;`, stop, send the error                  |
| page lost, or the spinner never ended        | unknown                      | new tab, BLOCK 2; do not apply again before reading it |
| `new_columns = 8` but `migration_ok = false` | applied, something differs   | stop, send the screenshot                              |

The running version ignores the new table. Never undo the migration.

## 4. Worker, then runtime-api (Opus)

1. Fast-forward `morbeh/w0-w17-w12` to the merge SHA (no force). Only the worker deploys. One ACTIVE at the merge SHA, the previous one
   **REMOVED**; `worker.consumers_registered` in the log; no `schema_missing`, no `delivery_withheld`.
2. Deploy the merge SHA on `runtime-api`. `GET /healthz` and `GET /readyz` are 200. `POST /api/v1/orders/<any uuid>/cancel` without a
   login answers 401, not 404: the new route is there.
3. Open one order in the admin, still on the old web: it loads, and "Cancel order" is offered only before payment, as before.
4. **Drain:** exactly one ACTIVE `runtime-api` at the merge SHA, every earlier one **REMOVED**, before the web.

## 5. admin-web

1. Deploy the merge SHA on `admin-web`; one ACTIVE, old REMOVED. `GET https://<ADMIN_HOST>/api/healthz` is a direct 200.
2. Read-only: on a paid order that has not shipped, More actions → **Cancel order** opens the dialog with a reason and the refund choice.
   Press **Keep order**.
3. Reconnect the held triggers, always choosing `morbeh/w0-w17-w12`. This wave changes nothing in `storefront`.
4. Everyone **reloads** open admin pages. The owner sends section 6 to staff.

No order is cancelled in production as a test. After the first real one, BLOCK 3 must be empty.

## 6. What staff should know (send this)

- **Cancel order** now works on a paid order that has not shipped. Choose the reason, and whether the money goes back now or later.
- The items that have not shipped go back on sale by themselves.
- If part of a paid order shipped, make a return or a refund instead.
- If the order has a shipping label, cancel the shipment first.
- A cash parcel the customer refused: cancelling does not bring it back. Count its items when it returns and add them by hand.
- "Refund later" keeps the money. The order page says how much is still owed until you refund it.
- If the page says the refund is not confirmed, do not refund again. An admin settles it.
- If a customer's payment arrives after the order was cancelled, return it from the Paymob or Stripe dashboard.

## 7. After checks

BLOCKS 3, 4 and 5 the same day and the next day. Any row in BLOCK 3 goes to Opus. A row in BLOCK 4 is money that is still with the shop:
ask whether that was the choice. Every row in BLOCK 5 is looked up in the provider's dashboard: until wave 3b-3b a payment made after
the cancellation is refused by the platform and recorded nowhere, so only the dashboard shows it.

## 8. Rollback

1. **Web first, and usually only the web.** The older web on the new API was tested: it cancels unpaid orders as before.
2. **API:** the older API was tested on this database. Orders cancelled by the new one read correctly; only the reason is not shown. Run
   BLOCK 5 of `w3b2a-owner-counts.sql` first: with an unconfirmed refund open the API must not go back.
3. **Worker:** stays. **Database:** never undone.

## 9. Go / no-go

**Go** only if all are true: gates · R1 as expected · holds confirmed · `migration_ok` · worker verified · API verified and old
instances REMOVED.

**Not in this release:** money that arrives after a cancellation and releasing a card hold (3b-3b), cancelling in bulk, editing an
order (3b-4), each line's own discount (3b-2b-3).

## Evidence

| Item                                                  | Value |
| ----------------------------------------------------- | ----- |
| Merge SHA / migration blob / CI run                   |       |
| BLOCK 1                                               |       |
| Previous deployment ids, holds                        |       |
| Apply output and time, BLOCK 2                        |       |
| Worker, runtime-api, admin-web (ids, old REMOVED at)  |       |
| BLOCKS 3 and 4 after the first cancellation, next day |       |
