# Wave 3b-2b-3 rollout runbook: each order line keeps its own discount

Owner queries: `w3b2b3-owner-counts.sql` (blocks 1–4).

## 0. In short

A discount on one product stays on that product's line. Refunding another line suggests what the customer really paid for it. Only orders
placed after the release have this; older ones and draft orders share the discount as before, and their refund page says to check the
amount. Nothing a shopper pays changes.

**One migration, no new variable.** Order: wave 3b-3b live and clean → gates → BLOCK 1 → **migration (owner)** → BLOCK 2 → **worker** →
**runtime-api** → **admin-web**.

Why the migration first: the new API and the new worker read the column with every order. Without it no order can be read. The version that
runs before this release does not know the column and keeps working with it.

A failed or unexpected result **stops** the release. Nothing is improvised. The owner runs the SQL by hand; never `prisma migrate`.

## 1. Gates

- [ ] Waves 3b-3a and 3b-3b are released and their after-checks are clean.
- [ ] Independent review of the whole range approved; PR out of draft; CI green on its final head; merged to `main`.
- [ ] The DB Integration job shows `prisma-order-repository.integration.test.ts` **executed**.
- [ ] The merge SHA is a fast-forward of the deploy branch `morbeh/w0-w17-w12`.

## 2. Release

1. Hold `runtime-api`, `worker`, `admin-web` and `storefront` as in section 4 of `w3b1b3-rollout-runbook.md`; the pre-deploy command of
   `runtime-api` must be empty.
2. Owner: BLOCK 1, then the migration, then BLOCK 2. A quiet hour: it locks the order lines for a moment and gives up after 5 seconds
   ("lock timeout"). Then nothing was changed; wait a minute and run it once more.
3. Fast-forward the deploy branch. Worker, then `runtime-api` (`/healthz` and `/readyz` 200), then `admin-web`, each ACTIVE at the merge SHA
   with the previous one REMOVED. Reconnect the triggers, always choosing `morbeh/w0-w17-w12`.

## 3. After checks

BLOCK 3 the same day and the next day: no rows. BLOCK 4 after a few days: discounted shop orders say `recorded`. A row in BLOCK 3 goes to
Opus; until then that order's refund page shares the discount as before, so no refund is wrong because of it.

## 4. Rollback

Code only; the column stays. An older API leaves it empty for the orders it creates and ignores it on the others.
