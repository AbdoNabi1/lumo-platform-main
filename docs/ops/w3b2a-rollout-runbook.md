# Wave 3b-2a rollout runbook: refund money

Owner queries: `w3b2a-owner-counts.sql` (blocks 1–6). Rehearsed by the lead on 2026-12-24 on a disposable local Postgres 16: the
93 earlier migrations with a pending, a completed and a failed refund planted, blocks 1–4 before, the apply script, a second
apply ("already exists"), blocks 4–6 after. Supabase itself is not rehearsed (**UNVERIFIED**).

## 0. In short

What ships: a refund whose answer is lost is shown as **not confirmed**, keeps its money held, and is never sent again by itself.
An admin checks it or records what the provider's dashboard shows. A decided return refund can be finished. One migration. No new variable.

| Who       | Does                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| **Owner** | Picks the time, tells staff, runs SQL in the Supabase SQL Editor (R1–R5). No Railway. |
| **Opus**  | Railway (through the owner's browser session), git, checks, evidence.                 |

**Order (the only supported one):**
wave 3b-1b-3 released → gates → owner checks → hold `runtime-api` + `admin-web` + `storefront` → **refunds paused** →
**migration** → **worker** → **runtime-api** → old API instances REMOVED → **admin-web** → `storefront` → refunds resumed.

Why this order:

- The new API does not work without the new columns, so the migration is first.
- The worker must know the numbered return keys (`<returnId>:refund:<n>`) before the API writes one; an older worker files that
  refund under the wrong source.
- An old API instance sends any pending refund again. While one is alive, nobody refunds.
- The old API ignores the screen's attempt id, so the web never goes before the API.

A failed or unexpected result **stops** the release. Nothing is improvised. Production migrations are the owner's hand-run SQL
only: never `prisma migrate deploy` or `prisma migrate resolve`. For every query Opus sends the **full SQL text** of that one
block with its expected result, one at a time, and waits for the screenshot.

## 1. Gates (all true before anything)

- [ ] Wave 3b-1b-3 is released and its after-checks are clean (`w3b1b3-rollout-runbook.md`). Same sitting is fine; never before it.
- [ ] Independent review of the whole range approved. PR #45 out of draft, CI fully green on its final head.
- [ ] The DB Integration job log shows the payments suites **executed**, none skipped.
- [ ] PR #45 merged to `main`. Merging deploys nothing. Opus records the **merge SHA** and the migration blob id
      (`git rev-parse <SHA>:packages/db/prisma/schema/migrations/20261215000000_refund_settlement/migration.sql`; at `667bd9ff` it is
      `9fc0bf63d18e64a8183980cdef5f2e641229c3c0`).
- [ ] The merge SHA is a fast-forward of the deploy branch `morbeh/w0-w17-w12`.

## 2. Railway: read and hold (Opus)

As in section 4 of `w3b1b3-rollout-runbook.md`: record source, branch and ACTIVE deployment of every service; the pre-deploy command
of `runtime-api` must be empty; hold `runtime-api`, `admin-web` and `storefront`, reload, confirm. `worker` stays connected.

## 3. Owner steps

### R1. Before — run BLOCK 1

**Expected:** `sees_all_tenants = true`, `returns_wave_present = true`, `new_columns_present = 0`, `unknown_status = 0`.
Anything else: stop. If `new_columns_present` is above 0, run BLOCK 4 and send both.

### R2. Pause refunds

Tell staff:

> From now until I say it is done: do not refund any order or return, not even once.

There is no switch for this in the code. Anyone who refunds from another screen or through the API must stop too.

### R3. Refunds with no proven result — run BLOCKS 2 and 3, at least 2 minutes after R2

- **BLOCK 2:** each row is looked up **in the Paymob or Stripe dashboard** (for cash: was it handed back?) and the answer is written
  down. `failed` from the old version does **not** prove that nothing was paid.
- **BLOCK 3:** `completed` = paid, the return only needs closing. Empty or `failed` = look it up the same way.
- Do not edit any row in SQL and do not send any refund again. The rows are handled after the release (section 6).
- A row less than 5 minutes old in BLOCK 2: somebody is still refunding. Stop them and repeat R3.

### R4. The migration

Opus gives you one file, `w3b2a-apply.sql`, built from the merge SHA. Open a **new** tab, paste the whole file, press **Run once**.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- the whole of migration.sql, unchanged
COMMIT;
```

**The whole file in one run, never line by line.** In pieces, a refund inserted between two statements would read as "never sent" and
could be paid twice. It locks `payments.refunds` until `COMMIT`; it adds five empty columns, one default and one check, and
fills `sent_at` for pending rows only.

**Expected:** `Success. No rows returned`. Anything else: do not run it again; go to R5.

### R5. Confirm — run BLOCK 4

**Expected:** `migration_ok = true`, `new_columns = 5`, `default_ok = true`, `status_check_ok = true`, `pending_without_sent = 0`.

| What you saw                                 | What it means                | What to do                                                    |
| -------------------------------------------- | ---------------------------- | ------------------------------------------------------------- |
| `migration_ok = true`                        | applied                      | go on                                                         |
| `new_columns = 0`, after `lock timeout`      | rolled back, nothing changed | run `ROLLBACK;`, then R4 again. Twice more at most, then stop |
| `new_columns = 0`, after another error       | rolled back, nothing changed | run `ROLLBACK;`, stop, send the error                         |
| page lost, or the spinner never ended        | unknown                      | new tab, BLOCK 4; do not apply again before reading it        |
| `new_columns = 5` but `migration_ok = false` | applied, something differs   | stop, send the screenshot                                     |

The old API keeps working on the new database. Never undo the migration.

## 4. Worker, then runtime-api (Opus)

1. Fast-forward `morbeh/w0-w17-w12` to the merge SHA (no force). Only the worker deploys. One ACTIVE at the merge SHA, the previous one
   **REMOVED**; log `worker.consumers_registered` lists `orders.refund-completed`; no `schema_missing`, no `delivery_withheld`.
2. Deploy the merge SHA on `runtime-api`. Without signing in, on `https://<API_HOST>`:

   | Request                                                      | Expected                      |
   | ------------------------------------------------------------ | ----------------------------- |
   | `GET /healthz`, `GET /readyz`                                | 200                           |
   | `POST /api/v1/no-such-route` (control)                       | 404                           |
   | `POST /api/v1/payment-intents/<zeros>/refunds/<zeros>/check` | **401** (404 = the old build) |
   | `POST /api/v1/returns/<zeros>/refund/finish`                 | **401** (404 = the old build) |

   `<zeros>` = `00000000-0000-4000-8000-000000000000`. If the control is also 401, this proves nothing.

3. **Drain:** exactly one ACTIVE `runtime-api` at the merge SHA, every earlier one **REMOVED**. Until then refunds stay paused.

## 5. admin-web, then resume

1. Deploy the merge SHA on `admin-web`; one ACTIVE, old REMOVED. `GET https://<ADMIN_HOST>/api/healthz` is a direct 200.
2. Read-only: an order page and its Returns page load. An order from BLOCK 2 with a `pending` refund shows **Refund not confirmed**.
3. Reconnect the held triggers, always choosing `morbeh/w0-w17-w12`. This wave changes nothing in `storefront`.
4. Everyone **reloads** open admin pages. Then the owner sends section 7 to staff: refunds resume.

No refund is tried in production as a test. The first real one is watched: BLOCK 5 right after it must not list it.

## 6. The rows found in R3

- **`pending`:** the order page shows "Refund not confirmed". An admin records **It was paid** or **It was not paid**, from the written answer.
- **`failed` on an order, and it was paid:** do not press Refund. Send the row to Opus; there is no screen for it.
- **`failed` on an order, and it was not paid:** Refund may be pressed again.
- **An open return:** paid → close it, or send it to Opus if the screen does not offer that. Not paid → **Finish the refund**; it asks an
  admin to confirm that the earlier one was not paid.

## 7. What staff should know (send this)

- **"Refund not confirmed"**: we sent the money and got no clear answer. **Do not refund it another way.** Press **Check again** (راجع تاني).
- After 10 minutes an admin looks in the Paymob or Stripe dashboard, then presses **It was paid** or **It was not paid** and writes what they saw.
- **Paymob:** we cannot ask Paymob by ourselves with the keys we have, so the dashboard is the only proof. "It was not paid" by mistake
  can pay the customer twice.
- A return is closed after its money is back. Closing without a refund needs an admin and a reason.

## 8. After checks

BLOCK 5 the same day and the next day: any row waiting over a day needs a person. Nothing alerts on it yet. BLOCK 6: who settled what, and why.

## 9. Rollback

1. **Web first, and usually only the web.** The old web on the new API was tested: a refund with no answer shows "Something went wrong",
   and the API still refuses a second one. The old web cannot settle a refund.
2. **The API goes back only if all are true:** refunds paused as in R2 · BLOCK 5 returns **no rows** · the web went back first. With one
   row in BLOCK 5 **the API must not go back**: the old version would send that refund again. Settle it first, or fix forward.
3. **Database:** never undone. **Worker:** stays; an older one would misfile numbered return refunds.

## 10. Go / no-go

**Go** only if all are true: gates · R1 as expected · holds confirmed · refunds paused · every row of R3 has a written answer ·
`migration_ok` · worker verified · API verified and old instances REMOVED.

**Not in this release:** partial refunds by line (3b-2b), alerts on waiting refunds, Finance postings for refunds.

## Evidence

| Item                                                 | Value |
| ---------------------------------------------------- | ----- |
| Merge SHA / migration blob / CI run                  |       |
| BLOCK 1, 2, 3 and the written answers                |       |
| Previous deployment ids, holds                       |       |
| Apply output and time, BLOCK 4                       |       |
| Worker, runtime-api, admin-web (ids, old REMOVED at) |       |
| BLOCK 5 after the first refund, and the next day     |       |
