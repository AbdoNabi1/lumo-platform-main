# Wave 3b-1b-3 rollout runbook

Code references are to `8471c6c8`; the `page.tsx` line numbers are those of `morbeh/w3b1b3-review-fixes`.
**UNVERIFIED** marks what was not checked against a running system.

**Release commit.** PR #42 is already merged: `10eae9fe` (tree `565819648264c95d9df4fee8217d73dfe7e76dd2`, the same tree as
its head `4e79553c`). The catch-up review held that tree, so it does **not** ship. The merge of
`morbeh/w3b1b3-review-fixes` into `main` **replaces** it and is the only commit deployed after the bridge:

> `<RELEASE_SHA>` = `____________________` (fill in after that merge)

Owner queries: `w3b1b3-owner-counts.sql` (blocks 1–9). Rehearsed by the lead on 2026-12-23 on a disposable local Postgres 16 holding the
92 earlier migrations: blocks 1–5 before and after, the apply script, a blocked apply (it gave up on `lock timeout` and changed nothing), a
second apply ("already exists", nothing changed), and blocks 6–8 on a copy with a fault planted for each (each one listed it). Supabase
itself, its editor and its role are not rehearsed (**UNVERIFIED**).

## 0. In short

What ships: returns that match the order (checked lines, several returns per order), a recorded receipt and inspection, and
**accepting a return puts units back into the warehouse they shipped from**. One database migration. No new variable.

| Who       | Does                                                                                               |
| --------- | -------------------------------------------------------------------------------------------------- |
| **Owner** | Picks the time, tells staff, runs SQL in the Supabase SQL Editor (steps O1–O9). No Railway clicks. |
| **Opus**  | Railway (through the owner's browser session), git, checks, evidence.                              |

**Order (the only supported one):**
gates → owner checks → hold `runtime-api` + `admin-web` + `storefront` → **bridge worker** → verify → **migration** →
verify + restart bridge → verify the pinned release tree → **full worker** → **runtime-api** → old API instances REMOVED →
**admin-web** → storefront → after-checks.

A failed or unexpected result **stops** the release. Nothing is improvised.

For every owner query, Opus sends the **full SQL text** of that one block (not the file name) with its expected result, one
step at a time, and waits for the screenshot.

## 1. What ships, and what it needs from earlier waves

| Migration (under `packages/db/prisma/schema/migrations/`) | Wave          | Needed because                                          |
| --------------------------------------------------------- | ------------- | ------------------------------------------------------- |
| `20261212000000_order_refunds`                            | 3b-1a         | order money records                                     |
| `20261213000000_inventory_order_shipment`                 | 3b-1b-1       | restock is calculated from the shipment rows it created |
| `20261214000000_returns_restock`                          | **this wave** | the only file applied in this release                   |

The project ledger records the first two as applied by the owner (2026-12-08 and 2026-12-13). That is a record, not a
check: **BLOCK 1 (step O2) checks the database itself.**

Production migrations are the owner's hand-run SQL only. Never `prisma migrate deploy` or `prisma migrate resolve`
against production.

## 2. Gates (all true before anything)

- [ ] `morbeh/w3b1b3-review-fixes` is reviewed, merged into `main`, and `<RELEASE_SHA>` is written above. **Nothing is
      deployed from any other commit:** not the tip of `main`, which moves, and not a branch tip.
- [ ] `git rev-parse <RELEASE_SHA>^{tree}` equals the tree that was reviewed (record both). A difference → stop.
- [ ] CI on `<RELEASE_SHA>` is fully green.
- [ ] `<RELEASE_SHA>` contains the React patch (`patches/`, PR #44, in `main` since `ac4eb69a`): without it a saved action may
      not show until a reload.
- [ ] The DB Integration job log shows these files **executed** (non-zero counts, none skipped). Record each count:
      `apps/admin/src/infrastructure/cross-context/{return-restock-coordinator,returns-create,returns-order-facts.adapter}.integration.test.ts`,
      `apps/runtime/src/consumers/inventory-shipment-commit.consumers.integration.test.ts`,
      `services/inventory/src/infrastructure/{prisma-inventory-adjustment-log,prisma-restock-returned-items,prisma-stock-write}.integration.test.ts`,
      `services/returns/src/infrastructure/{prisma-return-request-repository,prisma-return-request-repository.scoped}.integration.test.ts`.
- [ ] Final full-range review approved, and the browser paths the fixes changed (a lost refund answer; then a returns list,
      and an order, that cannot be read) rerun on a build of `<RELEASE_SHA>`; this runbook committed.
- [ ] Migration blob:
      `git rev-parse <RELEASE_SHA>:packages/db/prisma/schema/migrations/20261214000000_returns_restock/migration.sql`
      is `62d4bc03721e9f43164a80184207e654ff4b7fca`, as at `10eae9fe`. Anything else → stop.
- [ ] Bridge commit `8f003d4c` is still a fast-forward of the deploy branch, and an ancestor of `<RELEASE_SHA>`
      (`git merge-base --is-ancestor`). At last record the deploy branch `morbeh/w0-w17-w12` is at `0d772ea2`.
      `0d772ea2..8f003d4c` changes only the worker's schema probe and tests. **The bridge is an ancestor of `main`** (it is
      inside `10eae9fe`) and, at last record, not deployed (**UNVERIFIED**).

## 3. Owner steps before the release

### O1. Pick a time and tell staff

Choose a quiet time. Send staff, before step O4:

> From now until I say it is done: do not use Returns, do not receive or adjust stock, and do not mark orders as shipped.

No planned downtime: each service restarts in the usual way. If the fallback in step 8 is needed, the admin API is down
for a short while **and shop checkout depends on it**, which is why the time should be quiet.

### O2. Check the earlier waves — run BLOCK 1

- **Expected:** one row, `prerequisites_ok = true`, both `new_..._present = 0`.
- **If a `*_present` column is `false`:** an earlier wave is not (fully) in the database. Stop; send the screenshot. Do
  not apply an older file on your own.
- **If `new_columns_present` or `new_objects_present` is above 0:** this migration, or part of it, is already there. Run
  BLOCK 4 and send both screenshots. Do not apply.

### O3. Record the baseline — run BLOCK 2

- **Expected:** `sees_all_tenants = true`, `bad_kinds = 0`. The rest is recorded, not pass/fail.
- **If `sees_all_tenants = false` or `bad_kinds` is not 0:** stop.
- `refund_decisions_open` above 0: also run BLOCK 6 and send it. Handle each row by section 11. It does not block the
  release, but someone must own it.
- `shipments_waiting` above 0: also run BLOCK 7. Rows older than 15 minutes: section 12.
- `returns_by_status`: returns already accepted before this release **never moved stock**, whatever the screen said. This
  release does not correct or backfill them, and which lines chose "restock" was not saved. Returns sitting in
  `package_received` or `inspection_completed` will need the receipt and inspection recorded again.

## 4. Railway: read and hold — Opus

Read and screenshot, before any push:

1. Source repo, branch and trigger of **every** service. Last record (2026-12-20): `runtime-api`, `worker`, `admin-web`
   **and `storefront`** all deploy from `morbeh/w0-w17-w12`. **UNVERIFIED today, in particular `admin-web`.** If
   `admin-web` (or any other service) builds `main`, **stop** and report before going on: `main` already carries this wave
   (`10eae9fe`), so that service may already be running it.
2. ACTIVE deployment id and SHA of every service (the rollback targets).
3. **Pre-deploy command** on `runtime-api` must be empty. `infrastructure/railway/runtime-api.railway.json:8` still records
   `prisma migrate deploy`; the dashboard is what counts. If it is set, clear it or stop.
4. `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0` on API and worker; `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` 30 (API), 90 (worker).
5. `AUTH_MODE` on `runtime-api` **and** `admin-web`: both `native` (section 10). And `PARTIAL_FULFILLMENT_ENABLED` (record
   it; this release does not touch it).
6. The public hostnames of the admin site and the API (`<ADMIN_HOST>`, `<API_HOST>` below).

**Hold** `runtime-api`, `admin-web` and `storefront`: disconnect the branch trigger or turn automatic deployments off,
reload the page and confirm. If Railway offers neither, stop. `worker` stays connected.

**Before every move of the deploy branch** (steps 5.1 and 7.3), read every service's trigger and hold again. Anything not
as recorded → stop: the push is what deploys.

Railway stages every change until **Apply changes → Deploy**. Reconnecting a source builds the branch tip, and its branch
list defaults to `main`: always pick `morbeh/w0-w17-w12`, and check the deployment's SHA. Never point a service at `main`.

**If a build fails.** PR #44 changed the dependency stage of all five Dockerfiles. CI built only the runtime image; admin-web, storefront,
platform-admin and collector were never built in full on Linux, so the first deploy build of each is the proof. A failed build replaces nothing: the
running version keeps serving. Do not start the next service. Read the build log: `ERR_PNPM_PATCH_*` means the patch files did not reach the install
(fix in the Dockerfile); a registry timeout is a plain rebuild. The migration and the services already deployed stay as they are.

## 5. Bridge worker first — Opus

The bridge accepts both the old and the new shape of the stock ledger. A worker without it, restarted after the migration,
stops processing shipments and cancellations (`shipment-commit-schema.ts:62-69`).

1. Read the triggers and holds again (section 4). Then fast-forward `morbeh/w0-w17-w12` from `0d772ea2` to `8f003d4c` (no
   force). Only the worker deploys.
2. **Smoke (no money):**
   - `worker` has exactly one ACTIVE deployment at `8f003d4c`; the previous one is **REMOVED** (every replica).
   - Log `worker.consumers_registered` (`worker.ts:141`), `transport: postgres`, `delivery: direct`, listing
     `inventory.shipment-commit` and `inventory.cancel-cleanup`.
   - A first `inventory.shipment_commit.reconcile` line.
   - **No** `inventory.shipment_commit.schema_missing` (`worker.ts:218`), **no** `…delivery_withheld` (`worker.ts:278`).
   - The other services still show their old SHAs.
3. A green Railway health check is **not** proof: the worker's `/healthz` only says the process is alive, and the worker has
   no public address for `/readyz`. Use the log lines.

Not satisfied → stop. Nothing in the database has changed; redeploy the previous worker.

## 6. The migration — owner

### What it locks

The script is one transaction: every lock below is held **until `COMMIT`**. Statement lines are those of `migration.sql`.

| Lines  | Statement                                                | Table                             | Lock and work                                                        |
| ------ | -------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------- |
| 12, 67 | `SET` / `RESET row_security`                             | —                                 | none                                                                 |
| 15-16  | add column `return_request_id`                           | `inventory.inventory_adjustments` | ACCESS EXCLUSIVE (blocks reads and writes); catalog only, no rewrite |
| 18     | drop the old kind CHECK                                  | same                              | catalog only                                                         |
| 19-21  | add kind CHECK with `order_return`                       | same                              | **reads every row** to validate                                      |
| 26-37  | add `inventory_adjustments_order_return_check`           | same                              | reads every row                                                      |
| 40-42  | unique index `…order_return_once_idx`                    | same                              | reads every row to build (not `CONCURRENTLY`)                        |
| 45-47  | index `…order_ledger_idx`                                | same                              | reads every row to build                                             |
| 50-54  | add 4 columns (2 nullable, 2 JSON with constant default) | `returns.return_requests`         | ACCESS EXCLUSIVE; catalog only, no rewrite                           |
| 56-61  | add 3 CHECKs on the submission key and digest            | same                              | reads every row, three times                                         |
| 63-65  | unique index `return_requests_submission_key_idx`        | same                              | reads every row to build                                             |

So it is short only while both tables are small; BLOCK 2 gives their size. In the rehearsal the whole script took 0.4 s on empty tables and
0.8 s with 300,000 ledger rows and 50,000 returns, on a developer machine; production will differ.
While it runs, stock history, stock edits, shipment stock processing and the returns screens wait. Neither table is the
checkout or product catalog table. The `lock_timeout` below makes it give up rather than queue everyone behind it.

### O4. Check nobody is using the tables — run BLOCK 3

- **Expected:** `0` and `0`. Otherwise wait a minute and repeat; still not zero → stop and send the screenshot.

### O5. Apply

Opus gives you one file, `w3b1b3-apply.sql`, built from the pinned SHA: the three lines below, then `migration.sql`
**unchanged**, then `COMMIT;`.

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- the whole of migration.sql, unchanged
COMMIT;
```

Open a **new** query tab, paste the whole file, press **Run once**. If the editor warns that the query is destructive
(it drops and re-adds one constraint), confirm.

- **Expected:** `Success. No rows returned`.
- **Anything else:** do not run it again yet. Go to O6, which tells you which state you are in.

### O6. Confirm — run BLOCK 4

- **Expected:** `migration_ok = true`, `new_objects_found = 13`, every other check `true`, `new_columns = 5`,
  `return_checks = 3`.

| What you saw                                                                 | What it means                                            | What to do                                                       |
| ---------------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------- |
| `migration_ok = true`                                                        | applied                                                  | go to O7                                                         |
| `new_objects_found = 0`, after `lock timeout`                                | rolled back, nothing changed                             | run `ROLLBACK;`, repeat O4 and O5. Twice more at most, then stop |
| `new_objects_found = 0`, after "violated by some row" or a statement timeout | rolled back, nothing changed                             | stop; send the error                                             |
| `current transaction is aborted`                                             | the failed run is still open in that tab                 | run `ROLLBACK;`, then BLOCK 4                                    |
| Page lost or spinner never ended                                             | unknown                                                  | open a new tab, run BLOCK 4; do not re-apply before reading it   |
| "already exists"                                                             | it was applied before                                    | BLOCK 4 decides; do not apply again                              |
| `new_objects_found = 13` but `migration_ok = false`                          | applied, but something differs                           | stop; send the screenshot                                        |
| any other number                                                             | partly applied (not possible with the script as written) | stop; send the screenshot. Do not repair by hand                 |

### O7. Confirm it wrote no data — run BLOCK 5

- **Expected:** `0` and `0`. Otherwise stop.

### Opus, right after

Restart the bridge worker (Railway → `worker` → Restart) and repeat the checks of step 5 on the new database. This proves
the bridge boots against the new schema; it is the lowest worker you may ever go back to.

The old API keeps working on the new database (the new columns are optional to it). Do not delete or undo any of it.

## 7. Full worker — Opus

1. Nothing is merged now. Check `<RELEASE_SHA>` once more: its tree is the reviewed one and its migration blob is the
   pinned one (section 2).
2. Read every trigger and hold again (section 4) and confirm that no held service started a deployment.
3. Fast-forward `morbeh/w0-w17-w12` to exactly `<RELEASE_SHA>` (no force), never to whatever `main` is by now. The worker
   deploys.
4. **Smoke:** the same list as step 5 at `<RELEASE_SHA>`, old deployment REMOVED. This worker also requires the column
   `return_request_id` (`shipment-commit-schema.ts:27-37`); a `schema_missing` line means stop.

The worker does not check the new constraints, indexes or row security. BLOCK 4 is the only proof of those.

## 8. runtime-api, and draining the old one — Opus

1. Deploy `<RELEASE_SHA>` on `runtime-api` (reconnect the source, or deploy that exact commit).
2. **Smoke, no money, no writes.** All `GET`:

   | Request on `https://<API_HOST>`                                               | Expected                                                                                      |
   | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
   | `/healthz`                                                                    | 200                                                                                           |
   | `/readyz`                                                                     | 200                                                                                           |
   | `/api/v1/no-such-route` (control)                                             | 404                                                                                           |
   | `/api/v1/orders/00000000-0000-4000-8000-000000000000/returns` without sign-in | **401** (404 = old build still serving). If the control is also 401, this test proves nothing |

3. **Drain:** exactly one ACTIVE `runtime-api` deployment at `<RELEASE_SHA>`, every earlier one **REMOVED**. A new ACTIVE row
   alone, or the configured draining seconds, is not proof.
   _Fallback if the old one does not reach REMOVED:_ stop **all** serving `runtime-api` deployments, the new one included
   (remove each by hand), wait until every one is REMOVED, check `/healthz` no longer answers 200, then deploy
   `<RELEASE_SHA>` again. While the new one is serving, health cannot go dark. This is the only case with downtime.
4. **Signed-in reads** (if Opus has a signed-in session that can read the API; otherwise check through the screens in step 9):
   - `GET /api/v1/orders/<order with a return>/returns` → 200, `"returnsUiVersion":"w3b1b3"` (`returns-routes.ts:376-378`).
   - No `actorLabel` contains `@` or equals its `actorId` (`returns-routes.ts:231-237`).
   - History flags on `GET /api/v1/inventory/adjustments`: with neither flag, no `order_shipment` or `order_return` row;
     `includeOrderShipments=true` adds only shipments; `includeOrderReturns=true` adds only returns
     (`prisma-inventory-adjustment-log.ts:256-259`). Before the first restock there are no return rows, so the second flag
     can only be shown after section 9's write test.
5. With the **old** admin site: an order page and the stock history still load.

Between this step and step 9 the old screens meet the new API: old Accept is refused (`returns-routes.ts:530-543`), old
inspection is refused (quantity now required, `:44`), old "receive" records something that does **not** count as a receipt
(`:34-35`), but an **old refund decision still goes through**, with no lost-answer warning. Keep the staff freeze.

## 9. admin-web, storefront — Opus

1. Only after step 8.3. Deploy `<RELEASE_SHA>` on `admin-web`; one ACTIVE, old REMOVED; reconnect its trigger.
2. **Web health:** `curl -sS -i https://<ADMIN_HOST>/api/healthz` must be a direct **200**, `content-type: application/json`,
   body exactly `{"status":"ok"}` (the screens accept nothing else), **no `Location` header**, and not served from a cache
   (no `Age` above 0, no cache `HIT` header).
   The screens rely on this before refreshing after a lost answer (`when-reachable.ts`); the route calls nothing else
   (`apps/admin-web/src/app/api/healthz/route.ts`), so it says **nothing** about orders, the API or Payments. If an edge
   redirects it or returns HTML, fix the routing before reopening returns.
3. **Screen smoke, read-only:** an order's Returns page shows the new screen (not "The server needs an update…"); the stock
   history drawer loads; staff show as names, "Staff" or "a staff member", never an email or an id. An owner whose account
   has no real name shows as "Staff": expected. With a viewer account: no action buttons. With an operator: the refund
   choice is absent.
4. **Retries:** confirm nothing retries or duplicates a `POST`: Railway → each service → Settings (the restart policy
   restarts a crashed process; it is not a request retry) and Networking; then whatever DNS / proxy sits in front of the
   two hostnames (Workers, load-balancer retry or hedging rules). The repo has no automatic write retry
   (`apps/admin-web/src/lib/api/client.ts`) and no retry rule in `infrastructure/caddy/Caddyfile`. Live settings
   **UNVERIFIED**.
5. Deploy `<RELEASE_SHA>` on `storefront`; one ACTIVE, old REMOVED; reconnect its trigger. Its source changes are tests
   only, but it **runs the patched React runtime** (`patches/`, copied in by `web.Dockerfile`): check the shop's home page
   loads and adding to and removing from the cart shows without a reload.
6. Tell staff to **reload** every open admin page, then lift the freeze (O8).

**Write test (optional, moves real stock, no money).** Only on a test order the owner designates, already shipped, with the
owner's own email: create a return of 1 unit → approve → RMA → mark as received → inspect (pass) → accept with Restock.
Expect On hand +1, a history row "Returned — order #…", and the result on the return. **Stop there: do not record a
resolution.** If the unit did not physically come back, correct the stock by hand afterwards. Without this test, record
"restock not exercised in production".

### O8. Staff may resume

Send staff the text of section 13.

### O9. After checks — run BLOCKS 8 and 9 (same day, and again after the first real restock)

- BLOCK 8 **expected:** no rows. Any row → stop using Returns and send it.
- BLOCK 9 **expected:** no rows until a return is restocked; then each `return_status` is filled and is past inspection.

## 10. Who may do what

No new permission names. New routes reuse existing ones (`returns.admin-controller.ts`).

| Action                                                         | Permission                                                        | viewer | operator | admin |
| -------------------------------------------------------------- | ----------------------------------------------------------------- | ------ | -------- | ----- |
| See returns (old and new list)                                 | `returns:read`                                                    | yes    | yes      | yes   |
| Create                                                         | `returns:create`                                                  | no     | yes      | yes   |
| Approve / reject, RMA, receive / mark received, inspect, close | `returns:decision`, `:rma`, `:receive`, `:inspection`, `:advance` | no     | yes      | yes   |
| Accept (restock) or reject items                               | `returns:accept`                                                  | no     | yes      | yes   |
| Decide replacement / repair                                    | `returns:resolution`                                              | no     | yes      | yes   |
| Decide a **refund**                                            | `returns:resolution` **and** `payments:refund`                    | no     | **no**   | yes   |

**Change to announce:** before this wave an operator could record a refund decision; now only an admin can
(`returns.admin-controller.ts:151-167`).

**Never switch `AUTH_MODE` to `ory` as a rollback.** Browser tests on 2026-12-23 showed that sign-in then loops (the middleware gates `/icon.svg`) and
the returns screen turns every change off (Ory tokens carry no `tenant_id`), although `infrastructure/railway/README.md:347` still documents that switch.

**Before rollout, confirm `AUTH_MODE=native` on both `runtime-api` (`composition.ts:344-401`) and `admin-web`
(`lib/auth/native.ts:12`).** The ledger indicates it; **UNVERIFIED**. If either is not `native`, this is a no-go.

- **`native`:** rights come from the table in `packages/auth/src/role-table-access-control.ts:42-53`, narrowed by the
  member's current role. Nothing to seed; existing roles already work.
- **`ory`:** checking or adding Ory grants does **not** make it releasable. Sign-in loops (the middleware gates `/icon.svg`)
  and the returns screen turns every change off (no `tenant_id` in the token), whatever the grants are.

## 11. A refund decision with no confirmed money

A refund is recorded on the return **first**, then Payments is called (`return-lifecycle.use-cases.ts:409-505`). If that
call fails or its answer is lost, the return stays `refund_requested` (or is later closed) and **nothing retries it**.
Finishing it safely is a separate, not-yet-built task.

- Find them: **BLOCK 6** (read-only).
- For each row, a person checks Payments, the order's refunds and the payment provider (for cash on delivery: whether cash
  was handed back), and writes down the outcome.
- **Never resend by hand**: not from this list, not by creating a second return, not by calling the API again. Do not edit
  the return in SQL. `no_record` does **not** prove no money moved.

## 12. A shipment that never finishes

Restock is refused ("still being processed") while a shipment that could contain the item has no stock record and no
reconcile marker (`return-restock-coordinator.ts:93-100`, `order-shipment-settlement.ts:36-60`). The worker sweeps every
10 minutes by default (`config.ts:366`). There is no time-out, by design.

- Find them: **BLOCK 7**.
- Look in the **worker** logs for `inventory.shipment_commit.reconcile_attempt_failed`
  (`shipment-commit-reconciler.ts:349-365`): tenant id, fulfilment id and error type, at most once an hour per shipment.
  Also check the `…reconcile` summary lines appear at all; no lines means the sweep is not running.
- **Safe:** wait; accept the return later; accept now with a non-restock choice if that is the true decision (it is final);
  report the error to the developer.
- **Not safe:** inserting a marker or ledger row by hand, clearing `dispatched_at`, or adding the stock manually **and**
  restocking later (counted twice). An alert on repeated failures does not exist yet.

## 13. What staff should do (send this)

- **"The shipment's stock deduction is still being processed."** Nothing changed. Try again later (give it at least
  15 minutes). If it is still there the next day, tell the owner the order number.
- **No answer / "We couldn't confirm what happened" / an earlier attempt is shown.** Do not start over. Press
  **Check again** (راجع تاني) and read the return. Use **Send the same again** (ابعت نفس الطلب تاني) only when the screen
  offers it and the check shows nothing happened.
- **Anything about a refund:** open **Payments** and check **before** sending anything again.
- **The page will not load:** get the connection back, then reopen **the same order in the same tab**.
- **Never** clear browser data, and do not close that tab while a warning is open: the saved attempt lives in that tab only
  (`pending-operation.ts:101-104`). Do not work around it from another tab or device, and do not press
  **Forget this attempt** (انسى المحاولة دي) before checking the return.
- "Refund decision recorded" means **recorded**, not paid. Check Payments.
- Receipt or inspection recorded "the old way": record it again.

## 14. Old and new versions mixed

| Situation                                                         | What happens                                                                                                                                                                               | What to conclude                                                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| New web, order loads, new list route 404                          | treated as an old API: one return, **read-only** (`page.tsx:80-81`, `api/returns.ts:90-106`)                                                                                               | no changes until the API is updated                                                                      |
| New web, list answer malformed, another version, or another order | "couldn't load this order's returns", with the "check Payments" sentence on a fresh load                                                                                                   | unavailable, not "old server"                                                                            |
| New web, order itself does not load, or its body is cut off       | error page with "check Payments" note (`page.tsx:62`)                                                                                                                                      | reconnect, retry                                                                                         |
| **Old API**, history                                              | it ignores `includeOrderReturns`. At `0d772ea2` it filters **only** shipment rows, so after a restock it sends return rows anyway, and an **old web** then fails to load the whole history | an empty, partial or failed history is **not** evidence that no stock changed. Read the ledger (BLOCK 9) |
| **Old API**, staff names                                          | may send an email or a staff id as the name; the new web hides emails but cannot recognise an id without the actor id                                                                      | do not trust such a "name"; keep API before web                                                          |
| **Old API**, accept                                               | answers "accepted / restock" and moves **no stock**                                                                                                                                        | no returns writes against an old API, ever                                                               |

## 15. Rollback

**Web first. Keep the API, the database and the recorded decisions.**

1. Redeploy the previous `admin-web` deployment (id from section 4). Tell staff to **reload** open tabs (do not close a tab
   with an open warning before noting the order and checking Payments), and **not to use Returns** on the old screens: old
   refund entry asks for the amount in the smallest unit and has no lost-answer warnings.
2. Never clear saved session records and never start a new attempt as a deployment fix.
3. **Database:** never undo the migration; no columns, rows or decisions are removed.
4. **Worker:** the lowest allowed is the bridge `8f003d4c`. **Never a five-kind-only worker** (anything at `0d772ea2` or
   older, including the previous deployment recorded in section 4) after the migration.
5. Never bring back the old stock-writing paths over new decisions.
6. **If the API must go back** (emergency only, not a supported state):
   1. **Stop return writes first.** There is no switch for this in the code. The practical way: take `admin-web` offline
      (remove its deployment) and tell every API user to stop. If writes cannot be stopped, do **not** roll the API back;
      fix forward.
   2. Before reopening, reconcile: BLOCK 9 (stock put back), BLOCK 8 (none over shipped), BLOCK 6 plus Payments (refunds),
      every return not yet closed, and do not rely on the history screen (section 14).

## 16. Go / no-go

**Go** only if all are true: section 2 gates · `AUTH_MODE=native` on web and API · O2, O3 answered as expected · holds
confirmed · bridge verified · quiet check
0/0 · `migration_ok` and 0/0 data · bridge restarted and verified · full worker verified · API verified and old instances
REMOVED · permissions settled (section 10).

**No-go / stop:** `<RELEASE_SHA>` not filled in, or a deployment at any other commit after the bridge; `AUTH_MODE` not
`native`; a service that builds `main`; a skipped or missing gated test file; an active pre-deploy migration command; no
way to hold a service;
`schema_missing` or `delivery_withheld`; any unexpected SQL result; old API not REMOVED.

**Stays off or unreleased:** carrier return-to-origin restock; customer notices about returns; exchanges and replacements
as flows; any refund money change and the retry of an interrupted refund; correcting old accepted returns or old shipments;
Finance postings for restock; alerts on reconcile failures; `PARTIAL_FULFILLMENT_ENABLED` is left as it is.

## Evidence

| Item                                                             | Value |
| ---------------------------------------------------------------- | ----- |
| `<RELEASE_SHA>`, its tree, migration blob                        |       |
| CI run URLs and gated counts                                     |       |
| BLOCK 1, BLOCK 2 (and 6, 7 if run)                               |       |
| Services: source, previous deployment ids, variables, holds      |       |
| Bridge worker (id, previous REMOVED, log lines)                  |       |
| BLOCK 3, apply output and time, BLOCK 4, BLOCK 5, bridge restart |       |
| Full worker (id, log lines)                                      |       |
| runtime-api (id, probes, old REMOVED at)                         |       |
| admin-web (id, healthz headers, screen smoke), storefront        |       |
| Retry / hedging settings read                                    |       |
| Write test, or "not exercised"                                   |       |
| BLOCK 8, BLOCK 9                                                 |       |
