# Wave 3b-1b-2 release and activation runbook

What ships: partial-quantity fulfilment. An order line can be fulfilled in several shipments (for example 2 of 5, then 3 of 5),
each fulfilment is accounted per line (allocated / shipped / delivered / remaining), the order reads "Partially fulfilled"
until every unit has shipped, the shipment mail lists the items in that shipment, carrier (Bosta) shipping stays whole-order
only, and cancellation releases exactly the unshipped remainder. One new runtime env var, **`PARTIAL_FULFILLMENT_ENABLED`**
(default `false`, read once at boot). **There is no database migration in this wave.**

This runbook is the **only** supported order. It implements amendments-1 R11 (activation), amendments-2 O-5 and O-9, Sol plan
review 1 (activation/rollback) and plan review 2 #2, the C6 activation section and the "wave disposition" gates of
`task-3-rereview-2`. Every step records its output in the PR and in `progress.md`. A failed or partial step **stops** the
release; nothing here is improvised. Green CI alone is **not** authorization to activate.

| Who       | Does                                                                                                                                                                                                                                          |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Owner** | Runs the one SQL statement (Q1) in the **Supabase SQL Editor** and sends a screenshot, before the merge and again after activation. Resolves GitHub billing. Designates a test order. Nothing else; no Railway clicks.                        |
| **Opus**  | Drives Railway through the owner's browser session (Settings, Deployments, Variables, logs), merges the PR, fast-forwards the deploy branch, verifies every service by SHA, flips the flag, runs the smoke tests, records the evidence table. |

## Railway facts (production)

- Project `focused-achievement`. Services: `runtime-api`, `worker`, `admin-web` (also `storefront`, `Morbeh-admin`, `Redis`).
- `runtime-api` and `worker` deploy from the branch **`morbeh/w0-w17-w12`** (Settings → Source). Merging to `main` alone deploys
  neither; the deploy branch is fast-forwarded to the merge commit (never forced).
- **`admin-web`'s source branch is UNKNOWN.** Opus reads Settings → Source of `admin-web` (branch and the Automatic
  deployments / branch trigger control) in step 2, **before** anything is merged or pushed. The hold in step 2 applies whichever
  branch it turns out to build, because the merge to `main` and the fast-forward of the deploy branch must not deploy it ahead
  of the API.
- `EVENT_TRANSPORT=postgres`, `TENANT_MODE=single`, tenant `tenant-local`. This wave adds **no** `TENANT_DEFAULT_ID` line and no
  other variable than `PARTIAL_FULFILLMENT_ENABLED`.
- `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0` and `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` (`runtime-api` 30, `worker` 90) were set for
  wave 3b-1b-1; step 2 re-verifies they are still set.
- No API downtime window is needed: there is no migration, and the first deploy (flag off) is wire-compatible with the old
  admin-web. Do not announce downtime. (Each deploy still restarts its service for the usual short moment.)

## Does the worker redeploy? Yes — with no variable or setting change

`git diff 6a9df63f fef94e85 -- apps/runtime` shows only `config.ts` (the flag), `api.ts` (passes the flag to the API),
`config.partial-fulfillment.test.ts` and an extended integration test. The worker's consumer sources, topics and consumer groups
are unchanged, the worker never reads the flag, and the worker has no new variable.

It still **must run the merge SHA** before the flag is flipped: the worker image is built from the same monorepo and its
stock-cleanup consumers (`inventory.shipment-commit`, `inventory.cancel-cleanup`) load `@platform/fulfillment`,
`@platform/orders` and `@platform/admin`, all of which changed (deterministic ordering and the new accounting in the fulfilment
repository, the order-lines query). Those consumers are what settle stock for several fulfilments of one order. The
fast-forward of `morbeh/w0-w17-w12` redeploys the worker by itself; step 5 verifies it. Running the worker on an older SHA while
partial fulfilments exist is not supported.

## Order at a glance

0. **Gates** — final-head CI green with executed gated counts; release-head SHA pinned; Sol's disposition; this runbook committed.
1. **Q1 on production, before the merge** — owner; O-5 handling decision for every non-zero class.
2. **Railway pre-reads and holds** — Opus: sources, Pre-deploy command, overlap/draining, flag absent; hold `admin-web`; open the old tab.
3. **Merge the PR** — Opus; record the merge SHA.
4. **Fast-forward `morbeh/w0-w17-w12`** — `runtime-api` and `worker` deploy, flag off.
5. **Verify the worker** — Opus.
6. **Verify `runtime-api`** — Opus: ACTIVE SHA, old REMOVED, healthz, capability **false**.
7. **Deploy `admin-web`** at the merge SHA, verify, re-enable its trigger — Opus.
8. **Verify both SHAs and run the flag-off smoke** — Opus.
9. **Activate**: set `PARTIAL_FULFILLMENT_ENABLED=true` on `runtime-api`, redeploy it — Opus.
10. **Verify capability true, run the activation smoke, repeat Q1** — Opus / owner.

## 0. Gates (all must be true before step 1)

- **Final-head CI green.** On the PR head that will be pinned: `CI — Lint, typecheck, build, test` and `DB Integration —
Migrations + Prisma repository integration` both completed **success**. The DB Integration log must show the gated files
  **executed** — non-zero case counts, never "skipped" (a skipped suite exits 0; amendments-2 O-9). The gated files are:
  `prisma-create-fulfillment.integration.test.ts`, `prisma-ensure-carrier-target.integration.test.ts`,
  `prisma-fulfillment-order-repository.integration.test.ts`, `prisma-order-stock-gate.integration.test.ts` and
  `owner-counts-sql.integration.test.ts` (under `services/fulfillment`), `prisma-order-lines-query.integration.test.ts`
  (`services/orders`), `fulfillment-order-lines.adapter.integration.test.ts` (`apps/admin`) and
  `inventory-shipment-commit.consumers.integration.test.ts` (`apps/runtime`). Record the CI run URLs and the per-file counts.
- **GitHub Actions is currently billing-blocked** ("recent account payments have failed or your spending limit needs to be
  increased"): the jobs on `fef94e85` did not start. Local test runs do **not** satisfy this gate. The owner resolves billing;
  then the checks run on the final head. If CI cannot run, the release stops. Any substitute (for example running the gated
  suites against a disposable Postgres) needs Sol's written acceptance first.
- **No migration.** The DB Integration job still runs `prisma migrate deploy` plus the drift check on its throwaway database;
  they must be green and no `migration.sql` may be added by this wave (`git diff --stat <base> <release-head-SHA> --
packages/db/prisma` is empty). Production is never migrated with `prisma migrate deploy`.
- **Release-head SHA pin.** Opus pins the reviewed, CI-green head commit of PR #39 (this runbook is part of it) and records it.
  Nothing is pushed to the PR branch after the pin; if it moves, re-review, re-run CI and pin again before step 1. The merge
  must produce a tree identical to the pin: after step 3, `git diff --exit-code <release-head-SHA> <merge-SHA>` is silent (or the
  only differences are other, already-reviewed work that landed on `main` — Opus names each file).
- **Sol's disposition:** Tasks 1–3 accepted (`task-3-rereview-2`). The unchanged requirements of that disposition are steps 1, 6,
  8 and 10 below.

## 1. Q1 on production, before the merge — owner, with a written decision for every non-zero class

File: **`docs/ops/w3b1b2-owner-counts.sql`** — one read-only statement (it begins `WITH`), one result row. The owner opens it **at
the release-head SHA** (Supabase SQL Editor → New query → paste the whole statement → Run) and sends a screenshot of the row.
It writes nothing and corrects nothing. The tenant is `tenant-local` (`TENANT_MODE=single`).

Expected: `accounting_ok = true`, i.e. every one of these is 0:

`ambiguous_items`, `orphan_items`, `mismatched_items`, `duplicate_line_entries`, `over_allocated_lines`, `over_shipped_lines`,
`unknown_status_fulfilments`, `dispatch_marker_anomalies`, `bad_quantity_items`, `fulfilments_without_order`.

"Expected zero" is a hypothesis until the owner's real row is recorded; the row itself is the evidence. Paste it into
`progress.md` (and `owner-q1-result.md`).

**Handling rule for a non-zero count (amendments-2 O-5).** Any non-zero class makes `accounting_ok = false`, which **blocks the
release**: nothing is merged, deployed or flipped. Opus then writes, in `progress.md`, one decision **per non-zero anomaly class**:
the class, its count, the affected orders (Opus gives the owner a read-only listing query, proven on a disposable Postgres first,
when the counts alone are not enough), what the new code does to them, and the decision — fix the data by hand in the admin,
accept and leave, or hold the release. The new code never clamps silently: a blocked legacy product answers
`LEGACY_FULFILMENT_AMBIGUOUS`, and an over-allocated line has nothing remaining. The release continues only when **every**
non-zero class has its written decision. An unclassified class blocks. The SQL itself is never edited to hide a count.

**Context counters** (recorded, never a gate): `fulfilments`, `consuming_fulfilments`, `orders_with_fulfilments`,
`refless_items`, `refless_resolved_items`, `orders_with_several_fulfilments`, `orders_with_several_consuming`,
`blocked_orders`, `orders_not_exact`, `other_tenant_fulfilments`, and the three that change what the merchant sees:
`partial_status_orders` (those orders read "Partially fulfilled" the moment the new API is live, even with the flag off),
`failed_fulfilments` (will newly read "In progress") and `closed_after_delivery_fulfilments` (will newly read "Fulfilled", not
"Delivered"). Tell the owner these numbers before the merge.

## 2. Railway pre-reads and holds — Opus

All reads go through the owner's browser session. Variables are masked; never reveal or print a URL, key or secret variable.
Record each read with a screenshot.

1. **Source branch of every service:** `runtime-api`, `worker` (expected `morbeh/w0-w17-w12`) and **`admin-web` (unknown —
   record it)**, plus whether Automatic deployments / the branch trigger is on.
2. **Pre-deploy command** on `runtime-api` (Settings → Deploy). `infrastructure/railway/runtime-api.railway.json` records
   `prisma migrate deploy`; the dashboard setting is what counts. If a `prisma migrate deploy` pre-deploy is active, **clear it
   before step 4** (or stop and ask the owner): a deploy must never replay migration history on production. Same read on `worker`
   (its pre-deploy only provisions topics).
3. **Overlap/draining variables** still present: `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0` on both, `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`
   30 on `runtime-api` and 90 on `worker`. If absent, stop and ask; these are not proof that anything drained — steps 5 and 6 are.
4. **`PARTIAL_FULFILLMENT_ENABLED` is absent or not `true`** on `runtime-api` (it is not a secret; read the value). It must not
   exist on any other service.
5. **Hold `admin-web`.** In Railway → `admin-web` → Settings → Source, **disconnect the branch trigger** or turn off **Automatic
   deployments**, whichever the UI offers, and reload the page to verify the read-back (screenshot). If the UI offers neither
   control, release stops and Opus asks. Rationale: the new admin-web must never go live before the new API (a new web against an
   old API has no capability field and fails closed). Merging to `main` and the later fast-forward must not deploy it. (`storefront`
   may rebuild from the `main` merge; this wave changes nothing under `apps/storefront`.)
6. **Open the pre-activation tab.** With the **old** admin-web still serving, load the designated test order's page in the owner's
   browser and **leave that tab open** until step 10. It carries the old build's server-action ids and no
   `fulfillmentUiVersion`.
7. **Designated test order.** The owner designates (or places, with his own email as the customer) a throwaway order whose line has
   quantity 5 of a product whose stock may move by 5. Dispatches send real shipment mail to that email and move real stock for that
   product. Without such an order only the read-only (Tier A) checks of steps 6–8 and 10 can run: record "write smoke NOT
   PERFORMED — no safe test order" and **do not activate** without the owner's written acceptance of that gap.

## 3. Merge the PR — Opus

Only when steps 0–2 are complete. Merge PR #39 and record the actual **merge SHA**; this is the deployment SHA from here on.
Verify the release content (`git diff --exit-code <release-head-SHA> <merge-SHA> -- packages/db/prisma docs/ops
apps/runtime/src/config.ts` is silent). Record the SHA, then confirm in Railway that `admin-web` did **not** start a deployment
and `runtime-api`/`worker` did not either (they follow the deploy branch, not `main`).

## 4. Fast-forward `morbeh/w0-w17-w12` — Opus

Fast-forward the branch to the merge SHA — no force, no rewrite — and record the resulting tip
(`git ls-remote origin refs/heads/morbeh/w0-w17-w12` equals the merge SHA). If it is not a fast-forward, **stop** and escalate.
Railway then deploys `worker` and `runtime-api` from the push (if `runtime-api` has Automatic deployments off, deploy that exact
commit manually). `PARTIAL_FULFILLMENT_ENABLED` is **not** touched: absent means `false`. Do not push anything else to that branch
until step 9 is done, because the flag redeploy in step 9 builds the branch tip.

## 5. Verify the worker — Opus

All of these (unchanged consumers; this proves the new code boots and the old worker is gone):

- Deployments tab: exactly one ACTIVE deployment on `worker`, the merge SHA; the previous one **REMOVED** (every old
  worker/relay REMOVED).
- Worker log: **`worker.consumers_registered`** with `transport: postgres` and `delivery: direct`, listing both
  `{ consumerGroup: "inventory.shipment-commit", topic: "fulfillment.order.shipment_dispatched.v1" }` and
  `{ consumerGroup: "inventory.cancel-cleanup", topic: "orders.order.cancelled.v1" }`. The `consumers: N` count of `worker
started` is **not** evidence of either group.
- A first `inventory.shipment_commit.reconcile` line; **no** `inventory.shipment_commit.schema_missing` and **no**
  `inventory.shipment_commit.delivery_withheld`.
- Worker `/readyz` answers 200.

Not satisfied → stop. The API is already (or about to be) on the new SHA, but the flag is off, so nothing partial can be written;
fix the worker before continuing.

## 6. Verify `runtime-api` — Opus

New ACTIVE alone is **insufficient**. All of these:

- Deployments tab: exactly one ACTIVE deployment on `runtime-api`, the merge SHA, and the previous deployment **REMOVED** — not
  still draining. An old API creates fulfilments unguarded (no capacity check), so no old instance may serve once the new one is
  live. If the old deployment does not reach REMOVED, or the platform cannot show it, use a controlled stop-before-start: Remove
  the old ACTIVE deployment, wait for REMOVED, confirm the public `/healthz` no longer answers 200, and only then deploy the merge
  SHA. Do not equate a timer stop or a configured drain duration with a completed drain.
- The public runtime-api `/healthz` answers 200.
- **Capability false:** an authenticated read (a staff session from the owner's browser or the vault; never type a password) of
  `GET /api/v1/orders/:orderId` for the test order — or `GET /api/v1/orders?first=1` — returns
  `"supportsPartialFulfillment": false`. A response **without** the field means an old API is still serving: **STOP**.
- The detail response also carries `fulfillment` with `canCreate`; record `fulfillmentStatus` of the test order.

## 7. Deploy `admin-web` and verify — Opus

1. Deploy **the merge SHA** on `admin-web` (manual deploy of that exact commit — never "Deploy latest commit" of an unknown tip),
   wait for it to go live.
2. Deployments tab: exactly one ACTIVE deployment, the merge SHA, the previous one REMOVED.
3. **Re-enable** the branch trigger / Automatic deployments turned off in step 2 and verify the read-back.
4. The admin sign-in page and the order page answer (the owner's session or the vault); the test order page shows no partial
   quantity UI (the capability is false).

## 8. Verify both SHAs, then the flag-off smoke — Opus

Record, side by side: `runtime-api` ACTIVE SHA, `admin-web` ACTIVE SHA, `worker` ACTIVE SHA, merge SHA — **all four equal**, every
previous deployment REMOVED. Any mismatch → stop; do not continue to step 9.

**Tier A (read-only, always):** order list and detail answer; `supportsPartialFulfillment` is false on both; Home "Orders to
fulfill" equals the Unfulfilled tab (+ "need review"); CSV export statuses read sensibly; orders that Q1 counted in
`partial_status_orders` read "Partially fulfilled".

**Tier B (writes on the designated test order, quantity 5, flag off).** Retain the adopted quantity-5 sequence:

1. Fulfil **2** units: succeeds (the first fulfilment may be a subset; amendments-2 O-3). Mark it shipped; one mail listing
   those items; stock for that product decreases by 2.
2. Fulfil **1** more: refused, **409 `PARTIAL_FULFILLMENT_DISABLED`**, shown localized. No second consuming fulfilment exists.
3. Request **5**: refused, **409 `OVER_FULFILLMENT`** (only 3 remain).

Read the order again after each step: allocated 2 / shipped 2 / remaining 3 before and after the refusals.

## 9. Activate — Opus

Only when steps 0–8 are recorded and green and every non-zero Q1 class has its written decision.

1. `runtime-api` → Variables → New Variable → `PARTIAL_FULFILLMENT_ENABLED` = `true` (exactly the word `true`; `1`, `on`, `yes` or
   a typo leave it off). Stage it, Apply the change, Deploy Changes. It is read once at boot, so the redeploy **is** the
   activation. Set it on `runtime-api` **only**; the worker, `admin-web` and `storefront` do not read it.
2. The redeploy builds the deploy-branch tip: confirm first that it still equals the merge SHA. Afterwards exactly one ACTIVE
   `runtime-api` deployment, **the same merge SHA** as before, the previous REMOVED, `/healthz` 200.

## 10. Verify capability true, activation smoke, repeat Q1 — Opus / owner

- **Capability true:** the authenticated read shows `"supportsPartialFulfillment": true`; all four SHAs unchanged.
- **Stale tab (a real open tab, not a unit test).** In the tab left open since step 2 (old build, loaded before the release) try to
  fulfil **1** more unit of the test order. Expected: refused or reload-required with **no write** — either the old build's
  server-action id no longer exists, or the server answers the reload-required refusal for a form that does not carry the current
  `fulfillmentUiVersion`. Read the order afterwards: allocated still 2, no new fulfilment. Admin-web server actions re-read the
  capability on every request, so a stale page cannot create partial work even if the flag flipped after it loaded. Also record
  what a tab loaded in step 8 (flag off) does on the same attempt. Then reload the page.
- **Partial smoke on the test order:** fulfil the remaining **3** (2-of-5 then 3-of-5, two distinct fulfilments); mark each shipped
  separately; two distinct shipment mails, each listing only its items; stock decreases by 3 for the second dispatch (no double
  decrement of the first); a further 1 is refused `OVER_FULFILLMENT`. On a second test order (optional): cancel after only the
  first dispatch releases exactly the unshipped remainder; Bosta refuses a partially fulfilled order with
  `CARRIER_PARTIAL_UNSUPPORTED` (carrier shipping is whole-order only).
- **Repeat Q1** (owner, same file): `accounting_ok` stays true and the counts move only as the smoke explains (the test order's
  fulfilments). Record both rows.

## Rollback — what is supported, written exactly

- **Stop partial writes (supported):** set `PARTIAL_FULFILLMENT_ENABLED` to `false` (or remove it) on `runtime-api` and redeploy
  it. The API then still enforces capacity and answers 409 `PARTIAL_FULFILLMENT_DISABLED` to a second consuming fulfilment;
  existing partial orders stay readable and can still be shipped or cancelled through the new readers. Verify capability false
  again with the authenticated read.
- Rolling back to an OLD API or OLD admin-web is unsupported once partial records exist. Stop partial writes first (flag false,
  redeploy `runtime-api`) and keep the new readers. Never roll back only one side: an old API creates fulfilments unguarded, and
  an old web prints the raw token `partially_fulfilled` and has no idea of remaining quantities.
- A rollback of the old API or web is only claimed safe if Opus has proven, read-only, that no fulfilment created since the release
  covers fewer units than its order. Absent that proof, treat records as partial.
- Do not roll back the worker alone while any order has several fulfilments: stock cleanup reads all of an order's fulfilments
  and this combination is not proven.
- There is no database change to undo; do not run any SQL to "undo" fulfilments.
- Setting the flag to `false` does not delete, merge or cancel existing partial fulfilments.

## Evidence table

| Item                                                                      | Value |
| ------------------------------------------------------------------------- | ----- |
| Release-head SHA (pinned) / CI run URLs / executed gated counts per file  |       |
| Merge SHA (deployment SHA)                                                |       |
| Q1 row before (screenshot, `accounting_ok`, context counters)             |       |
| O-5 written decision per non-zero class (progress.md reference)           |       |
| `admin-web` source branch / Automatic deployments read and hold verified  |       |
| `runtime-api` Pre-deploy command / overlap + draining variables           |       |
| Deploy branch tip after fast-forward                                      |       |
| Worker deployment (id, SHA, previous REMOVED at), log lines, `/readyz`    |       |
| `runtime-api` deployment (id, SHA, previous REMOVED at), healthz          |       |
| Capability false (authenticated read, time)                               |       |
| `admin-web` deployment (id, SHA, previous REMOVED at), trigger re-enabled |       |
| Four-SHA comparison (runtime-api, admin-web, worker, merge)               |       |
| Flag-off smoke: Tier A, Tier B (2 ok / 1 disabled / 5 over)               |       |
| Flag set true at / redeploy id and SHA / previous REMOVED at              |       |
| Capability true (authenticated read, time)                                |       |
| Stale-tab result (old-build tab, flag-off tab)                            |       |
| Partial smoke: 3-of-5, mails, stock, cancel, Bosta                        |       |
| Q1 row after                                                              |       |
| Rollback executed? (flag false at / verified)                             |       |

## Unsupported (written exactly)

- Rolling back to an OLD API or OLD admin-web is unsupported once partial records exist; stop partial writes first (flag false,
  redeploy `runtime-api`) and keep the new readers. Never roll back only one side.
- Activating the flag before BOTH `runtime-api` and `admin-web` run the merge SHA with every previous deployment REMOVED is
  unsupported.
- Activating with a non-zero Q1 class that has no written Opus handling decision is unsupported. No silent clamping.
- Treating green CI, a unit test or a new ACTIVE row alone as activation evidence is unsupported.
- Running the old admin-web against the flag-on API is unsupported (it is refused server-side, but it is not a mode to operate).
- No step of this wave migrates the database; applying any migration, `prisma migrate deploy` or `prisma migrate resolve` to
  production for this release is outside this runbook.
