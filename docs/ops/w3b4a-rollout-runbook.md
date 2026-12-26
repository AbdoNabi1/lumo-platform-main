# Wave 3b-4a rollout runbook: edit an unpaid cash order

Owner queries: `w3b4a-owner-counts.sql` (blocks 1–4).

## 0. In short

Staff can change quantities, add and remove products and change the shipping fee of a cash-on-delivery order whose cash is not collected
and which has no shipping label. Stock and the sum to collect follow. Also in this release: a label is refused when the order changed while
it was being made, and a label reference is never used twice for one order.

**One migration (one new table), no new variable.** Order: wave 3b-2b-3 live and clean → gates → BLOCK 1 → **migration (owner)** →
BLOCK 2 → **worker** → **runtime-api** → old API instances REMOVED → **admin-web**.

Why this order:

- The new API reads and writes the new table. Without it an edit fails and changes nothing, and the order page offers no edit.
- An old API instance could still make a label with the old sum while a new one edits the order. The Edit button arrives with the web,
  after the old instances are gone.

A failed or unexpected result **stops** the release. Nothing is improvised. The owner runs the SQL by hand; never `prisma migrate`.

## 1. Gates

- [ ] Wave 3b-2b-3 is released and its after-checks are clean.
- [ ] Independent review of the whole range approved; PR out of draft; CI green on its final head; merged to `main`.
- [ ] The DB Integration job shows `order-edit.integration.test.ts` **executed**.
- [ ] The merge SHA is a fast-forward of the deploy branch `morbeh/w0-w17-w12`.

## 2. Release

1. Hold `runtime-api`, `worker`, `admin-web` and `storefront` as in section 4 of `w3b1b3-rollout-runbook.md`; the pre-deploy command of
   `runtime-api` must be empty.
2. Owner: BLOCK 1, then the migration, then BLOCK 2. It touches no table that exists, so staff need not stop.
3. Fast-forward the deploy branch. Worker, then `runtime-api` (`/healthz` and `/readyz` 200, the previous one REMOVED), then `admin-web`,
   each ACTIVE at the merge SHA. Reconnect the triggers, always choosing `morbeh/w0-w17-w12`.

## 3. After checks

1. With the owner, on one real unpaid cash order he picks: edit it, compare the total on the order page with the payment card, and change it
   back. The timeline shows both edits.
2. BLOCK 3 the same day and the next day: no rows. BLOCK 4 lists the edits.
3. The first edited order that ships with a carrier: the sum on the carrier's side is the order's new total. No real carrier was tried
   before the release (**UNVERIFIED**).

## 4. Rollback

Code only; the table stays. Roll back `admin-web` first, then `runtime-api`: an older API does not check that a label's sum is still the
order's, so nobody may be editing while it runs. Orders already edited stay as they are, and older versions read them correctly; only the
edit entries are missing from the timeline.
