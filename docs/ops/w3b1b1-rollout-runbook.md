# Wave 3b-1b-1 rollout runbook (DRAFT — Opus finalizes)

What ships: stock leaves **On hand** when a fulfilment is dispatched (`order_shipment` ledger rows), a cancelled order settles
its stock, a manual "mark as shipped" hand-off, and honest manual shipment metadata. Two new worker consumer groups
(`inventory.shipment-commit`, `inventory.cancel-cleanup`), a reconciler, a schema probe, and one additive migration.

This runbook is the **only** supported order. It encodes amendments-4 (Sol 3 #1: runtime-api is HELD, then replaced
stop-before-start) and Sol 3 #7 (the production migration is the owner's hand-written SQL, never an automatic replay).
Each step records its output in the PR / `progress.md`. A failed or partial step **stops** the release; nothing here is
improvised.

| Who       | Does                                                                                                                                                                                                     |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Owner** | Runs SQL in the **Supabase SQL Editor** (P1, the migration, P2, O-6, P3). Reads Railway variables. Is told the API downtime in advance.                                                                  |
| **Opus**  | Holds Railway `runtime-api`, fast-forwards `morbeh/w0-w17-w12`, verifies the worker, removes the old API, then starts the new one — through the owner's browser session (Deployments tab + worker logs). |

Railway: services `runtime-api` and `worker` both deploy from the branch **`morbeh/w0-w17-w12`**. Merging to `main` alone
deploys neither. The migration is manual: the worker's `preDeployCommand` only provisions topics.

## Order at a glance

1. **P1 (pre-migration)** — owner.
2. **Apply the migration** — owner, hand-written SQL.
3. **P2 (post-migration)** — owner; a hard gate.
4. **O-6 tenant coverage** — owner.
5. **P3 counts BEFORE** — owner.
6. Variables + announce the API downtime — owner / Opus.
7. **HOLD runtime-api** on the old SHA — Opus.
8. **Fast-forward `morbeh/w0-w17-w12`** — Opus: merge the PR, verify the migration blob matches the release-head SHA, then
   fast-forward; the worker deploys.
9. **Verify the worker** — Opus.
10. **Remove the active runtime-api deployment**, wait for REMOVED — Opus.
11. **Deploy the merge SHA on runtime-api**, re-enable the trigger — Opus.
12. **P3 counts AFTER** and record — owner / Opus.

## Gates before step 1 (all must already be true)

- CI on the PR branch: migration deploy + drift check green on its **fresh throwaway database**, and the four NEW gated
  files **executed** (non-zero case counts, not "skipped"), including the schema-absent / partial cases 24–26 that run the
  worker's probe SQL against real Postgres. Record the CI run URL and case counts.
- The PR text states plainly: an API on an unmigrated database breaks fulfilment and history **reads**, not only writes —
  which is why migration-first is a hard gate (P2 below).
- Opus pins the **release-head SHA**: the reviewed, CI-green head commit of the PR (not yet merged — the merge SHA does not
  exist before step 8 and is **not** needed for P1, the migration or P2). The owner takes the migration file from that
  SHA:
  `packages/db/prisma/schema/migrations/20261213000000_inventory_order_shipment/migration.sql`.
  Record the release-head SHA and the file's blob id (`git rev-parse <release-head-SHA>:<that path>`). Nothing is
  pushed to the PR branch after the pin; if it moves, re-review, re-run CI and pin again before step 1.

## 1. P1 (pre-migration) — owner

Run blocks **1.1–1.4** of `docs/ops/w3b1b1-owner-counts.sql`, one at a time. They do not trust `_prisma_migrations` (manual
applications there are unrecorded).

Expect: 1.1 both tables non-null · 1.2 `bad_kinds = 0` · 1.3 **0 rows** (none of the five new schema/table/column pairs
exists) · 1.4 record the fulfilment count (it sizes the index build).

If any expectation fails → **STOP.** A failed/partial preflight stops application; do not improvise reruns of
non-idempotent ALTER statements. Report to Opus.

## 2. Apply the migration — owner (hand-written SQL, Supabase SQL Editor)

- Production migration = the owner's reviewed release-specific hand-written migration SQL, applied **only** for
  `20261213000000_inventory_order_shipment`, **after P1 succeeded**, followed by P2.
- Open the file above **at the release-head SHA** (the pre-merge source — the PR is not merged yet), paste it into the
  **Supabase SQL Editor**, run it once, in a quiet window (the plain `CREATE INDEX` on `fulfillment.fulfillment_orders`
  takes a short write lock).
- Production is never migrated with `prisma migrate deploy` — manual ledger DDL on this database is absent from
  `_prisma_migrations`, so an unqualified replay is wrong. **CI alone** uses `prisma migrate deploy`, against its fresh
  throwaway database.
- Do not replay or baseline older migrations automatically, and do not issue `prisma migrate resolve` without a
  separately reviewed history-reconciliation procedure.
- **`runtime-api` must not run a migration on deploy.** `infrastructure/railway/runtime-api.railway.json` records a
  `preDeployCommand` of `prisma migrate deploy`; Railway has deprecated config-as-code and that file is "the record of what
  the service should run, nothing more" (`infrastructure/railway/README.md`), but the dashboard setting is what counts. Opus
  reads `runtime-api` → Settings → Deploy → **Pre-deploy** command and records it. If a `prisma migrate deploy` pre-deploy
  is active, **clear it before step 8** (or stop and ask the owner) — never let a deploy replay history.
- Record migration output, P2 and service SHAs. (Output of the run, the time, the release-head SHA now and the merge SHA
  later, in step 8.)

## 3. P2 (post-migration) — a HARD GATE

Run blocks **2.1–2.6**. Expect: 2.1 **5 rows** · 2.2 two CHECKs, `convalidated = t`, the kind check lists
`'order_shipment'` · 2.3 two indexes, valid + ready, the ledger one unique with key `(tenant_id, fulfillment_order_id,
item_id)` and `WHERE kind = 'order_shipment'` · 2.4 RLS `t,t` on both tables · 2.5 exactly `tenant_isolation` ×2 and **no**
`shipment_commit_sweep_read` · 2.6 `shipment_rows = 0`, `marked = 0`.

Any red result → **STOP.** Nothing is deployed; do not rerun the migration. No merge, no deploy until P2 is green. (The
migration was applied from the pre-merge release-head SHA, so nothing here needs a merge.)

## 4. O-6 tenant coverage — owner, before the release proceeds

The reconciler discovers tenants from `tenancy.tenants` under the platform scope (multi mode) or uses the one configured
tenant (single mode). A fulfilment whose `tenant_id` is not discoverable is never reconciled.

1. Read **`TENANT_MODE`** and **`TENANT_DEFAULT_ID`** from the **worker** service's Railway variables. Do not guess.
2. Paste the id in place of `REPLACE_WITH_TENANT_DEFAULT_ID`, then run **3.1–3.3** (multi) or **3.4** (single).
3. Expect `uncovered_tenants = 0` (multi) / `other_tenants = 0` (single). Non-zero **blocks the release**; Opus then changes
   tenant discovery. Nothing is auto-corrected.

Report `covered_by_platform_visit_only` (the platform's own shop, visited once per directory cycle) separately — it is
covered, not a defect.

## 5. P3 counts BEFORE — owner

Run blocks **4.1–4.6** and store the results. They are the baseline for step 12. `pre_cutover_drift` is reported, never
auto-corrected; `new_acknowledgement_unknown` is neither proven pending nor proven acknowledged.

## 6. Variables and announcement

Before deploying, set on the services (Railway UI):

| Service       | `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS` | `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` |
| ------------- | ------------------------------------ | ------------------------------------- |
| `runtime-api` | `0`                                  | `30`                                  |
| `worker`      | `0`                                  | `90`                                  |

The worker's graceful stop is **bounded**, not instant: it awaits an in-flight reconciler attempt (≤ 45 s) and then an
in-flight delivery pass (≤ 30 s) before closing the database; 90 s covers both. These variables are the documented Railway
mechanism for "SIGTERM → SIGKILL buffer" and "overlap"; they are **not** proof that anything drained — steps 9–10 are.

Optional: `SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS` on the worker (default `600000` = 10 min, floor `60000`; an unusable value
falls back to the default with a warning). Leave it unset for the release.

Announce to the owner **in advance**: runtime-api (admin API) is down for the stop-before-start window. Expected API downtime: 1-3 minutes.

## 7. HOLD runtime-api on the old SHA — Opus

Hold runtime-api on the old SHA while preparing this release; record and verify the Railway control that prevents the shared
source-branch fast-forward from activating it automatically.

- In Railway → `runtime-api` → Settings → Source: **disconnect the branch trigger** or turn off **Automatic deployments**,
  whichever the UI offers. Then **verify** it read-back (reload the page; screenshot into the record).
- If the UI offers neither control, release stops and Opus asks. No workaround.
- Do not fast-forward `morbeh/w0-w17-w12` until that hold is effective. (The worker is **not** held: it deploys from the
  push.)

## 8. Fast-forward `morbeh/w0-w17-w12` — Opus

**Only now** — P2 and O-6 are green and recorded, the hold of step 7 is effective — is the PR merged.

1. Merge the PR and record the actual **merge SHA**. (This is the deployment SHA from here on; the migration was applied
   from the earlier release-head SHA.)
2. **Verify the migration is the one that was applied:** the blob at the merge SHA must equal the blob recorded at the
   release-head SHA, i.e. `git rev-parse <merge-SHA>:packages/db/prisma/schema/migrations/20261213000000_inventory_order_shipment/migration.sql`
   equals `git rev-parse <release-head-SHA>:<same path>` (and `git diff --exit-code <release-head-SHA> <merge-SHA> -- <same
path>` is silent). Record both blob ids. If they differ → **STOP**: the deployment would not match the applied
   migration; do not fast-forward, and escalate.
3. Only after step 2 passes: fast-forward the branch to the merge commit — no force, no rewrite — and record the SHA.

Railway deploys the **worker** from the push. Confirm in the Deployments tab that `runtime-api` did **not** start a deployment (it must still show the old SHA
as the only ACTIVE one).

## 9. Verify the worker — Opus

After migration/P2, deploy and verify the new worker, both inventory groups, reconciler and schema readiness, with every old
worker/relay REMOVED. All of these:

- Deployments tab: exactly one ACTIVE deployment on `worker`, the merge SHA; the previous one **REMOVED** (every old
  worker/relay REMOVED — an old relay would mark the new dispatch rows unrouted).
- Worker log: the startup line **`worker.consumers_registered`** (logged once at boot, under both transports) with
  `transport: postgres` and `delivery: direct` lists in its `consumers` array — the very list handed to the delivery
  loop — both `{ consumerGroup: "inventory.shipment-commit", topic: "fulfillment.order.shipment_dispatched.v1" }` and
  `{ consumerGroup: "inventory.cancel-cleanup", topic: "orders.order.cancelled.v1" }`. A line with
  `delivery: withheld`, or without both pairs, means not ready. The `consumers: N` count in `worker started` is **not**
  evidence of either group (it also counts unrelated consumers), and `consumer started` lines exist only under Kafka.
- Worker log: a first `inventory.shipment_commit.reconcile` line (counts only — a tick with nothing to do logs zeros).
- Worker log: **no** `inventory.shipment_commit.schema_missing` and **no** `inventory.shipment_commit.delivery_withheld`.
- Worker `/readyz` answers **200** (it answers **503** while the schema probe has not passed).
- No `outbox delivery stop timed out` / `reconcile_stop_timeout` from the previous deployment's shutdown.

If the worker is unready or the groups are missing → do **not** continue to step 10; the API is still the old one. If the
worker boots with the schema absent or partial it stays alive and unready with no delivery loop: the fix is to
apply/verify the migration, then a verified worker restart (there is **no** automatic re-probe).

## 10. Remove the active runtime-api deployment — stop-before-start — Opus

Before the first new-API request, establish that all old API replicas and in-flight unconditional cleanup calls have
ended. A post-activation screenshot alone is insufficient; do not equate a timer stop or configured drain duration with a
completed drain.

1. `runtime-api` → Deployments → the ACTIVE (old) deployment → **Remove**. This is a controlled stop-before-start API
   replacement: the old API goes away first.
2. Wait until the Deployments tab shows it **REMOVED**, **and** the public healthz fails (request the public runtime-api
   `/healthz`; it must not answer 200 — connection error / 502 is the expected result). Record both.
3. Only then continue. If the old deployment does not reach REMOVED, or healthz keeps answering, stop and escalate; do not
   start the new API alongside it.

## 11. Deploy the merge SHA on runtime-api — Opus

Deploy the merge SHA on `runtime-api` (manual deploy of that commit), wait for its `/healthz`, then **re-enable** the branch
trigger / Automatic deployments that step 7 turned off, and verify that too. Confirm exactly one ACTIVE deployment = the
merge SHA. Expected API downtime: 1-3 minutes in total.

## 12. P3 counts AFTER and the record — owner / Opus

Re-run **4.1–4.6** and compare with step 5. Pre-cutover drift is reported, never auto-corrected; no Returns/Finance backfill
or "email was delivered" inference follows from these counts. Record: release-head SHA, merge SHA, worker deployment id + SHA, API deployment
id + SHA, migration time + output, P2 results, O-6 results, both P3 sets, the CI run URL.

Evidence table to fill:

| Item                                             | Value |
| ------------------------------------------------ | ----- |
| Release-head SHA (P1 / migration / P2 source)    |       |
| Migration blob id at release-head / at merge     |       |
| Merge SHA (deployment SHA)                       |       |
| Migration applied at / output                    |       |
| P2 (2.1–2.6)                                     |       |
| O-6 (`TENANT_MODE`, uncovered)                   |       |
| Worker deployment (id, SHA, previous REMOVED at) |       |
| Worker log: groups + first reconcile line        |       |
| Old runtime-api REMOVED at / healthz failing at  |       |
| New runtime-api deployment (id, SHA)             |       |
| Automatic deployments re-enabled (verified)      |       |
| P3 before / after                                |       |

## Unsupported (written exactly)

- Rolling back to an API with unconditional cancellation release, or a worker without cancellation cleanup, is unsupported while new dispatches/cancellations can occur: keep the compatible worker/API or stop those operations until compatibility is restored.
- The reconciler protects discarded DISPATCH events only while the required reservation has not been released; it does not make arbitrary API-first or old-cancellation overlap safe.
- No API activation or compatible-service rollback bypasses these conditions.
- API-before-migration is explicitly unsupported (an unmigrated database breaks fulfilment and history reads of the new API; it is not advertised safe).
- If the worker boots with the schema absent or partial it stays alive and unready with no delivery loop; the only fix is to apply/verify the migration and then a verified worker restart.

## Reference — the binding text this runbook implements

> Hold runtime-api on the old SHA while preparing this release; record and verify the Railway control that prevents the
> shared source-branch fast-forward from activating it automatically. Do not fast-forward `morbeh/w0-w17-w12` until that
> hold is effective. After migration/P2, deploy and verify the new worker, both inventory groups, reconciler and schema
> readiness, with every old worker/relay REMOVED. Before the first new-API request, establish that all old API replicas and
> in-flight unconditional cleanup calls have ended. If the platform cannot prove this ordering for a replacement, use a
> controlled stop-before-start API replacement: remove/stop all old API deployments, verify removal and
> completion/termination of their work, THEN start the new API. A post-activation screenshot alone is insufficient. Keep the
> documented overlap/draining variables and evidence gate, but do not equate a timer stop or configured drain duration with
> a completed drain. No API activation or compatible-service rollback bypasses these conditions. Main merge alone does not
> deploy these backend services; the normal automatic source-branch fast-forward is held for this cutover.
> — amendments-4 / Sol 3 #1

> Replace the production prisma migrate deploy instruction with the owner's reviewed release-specific hand-written
> migration SQL/application script, applying only 20261213000000_inventory_order_shipment after P1 succeeds, followed by
> P2. Do not replay or baseline older migrations automatically, and do not issue migrate resolve without a separately
> reviewed history-reconciliation procedure. A failed/partial preflight stops application; do not improvise reruns of
> non-idempotent ALTER statements. Record migration output, P2 and service SHAs. CI alone continues to use migrate deploy
> against its fresh throwaway database.
> — Sol 3 #7
