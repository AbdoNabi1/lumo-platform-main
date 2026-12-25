# Wave 3b-3b rollout runbook: money that arrives after a cancellation

Owner queries: `w3b3b-owner-counts.sql` (blocks 1–4), run by the lead on 2026-12-25 on the database of the browser run.

## 0. In short

- A payment that arrives after the order was cancelled is recorded on the payment and on the order. The order stays cancelled, its page
  says the customer paid after the cancellation, and Refund returns the money.
- Cancelling an order cancels its open payment at the provider (Stripe). Paymob has no such call.
- **A provider's "paid" callback works on Postgres.** Before the commit `fix(payments): find a payment by the reference the provider
calls it by`, every callback that names the payment by the provider's own reference failed with 500, cancelled order or not. This fix
  needs nothing else of the wave and can be released alone, first.

**No migration, no new variable.** Order: wave 3b-3a live and clean → gates → hold `runtime-api` + `admin-web` + `storefront` →
**worker** → **runtime-api** → old API instances REMOVED → **admin-web**.

Why the worker first: it tells the order about the payment. The new API accepts a late payment; an older worker would refuse to tell
the order, and only the payment would show it (BLOCK 3).

A failed or unexpected result **stops** the release. Nothing is improvised. This wave only reads the production database.

## 1. Gates

- [ ] Wave 3b-3a is released and its after-checks are clean.
- [ ] Independent review of the whole range approved; PR out of draft; CI green on its final head; merged to `main`.
- [ ] The DB Integration job shows `record-webhook.integration.test.ts` and `order-cancel.integration.test.ts` **executed**.
- [ ] The owner ran BLOCK 1 (and BLOCK 2 when it shows open payments) and looked the open ones up in the dashboard.
- [ ] The merge SHA is a fast-forward of the deploy branch `morbeh/w0-w17-w12`.

## 2. Release (Opus, Railway)

1. Read and hold as in section 4 of `w3b1b3-rollout-runbook.md`; the pre-deploy command of `runtime-api` must be empty.
2. Fast-forward the deploy branch. Only the worker deploys: one ACTIVE at the merge SHA, the previous one REMOVED,
   `worker.consumers_registered` in the log.
3. `runtime-api` at the merge SHA; `/healthz` and `/readyz` 200; every earlier instance REMOVED.
4. `POST /api/v1/payments/webhook/paymob?hmac=0` with the body `{}` answers 401: an unsigned callback is refused.
5. `admin-web` at the merge SHA; one ACTIVE. Reconnect the triggers, always choosing `morbeh/w0-w17-w12`.

No payment is made in production as a test. The first real online payment is the proof: its order turns Paid within a minute.

## 3. What staff should know

- If a customer pays after you cancelled the order, the order page says so. Press **Refund** there; do not ship.
- The orders list shows such an order as "Paid". Open it before preparing anything: its page says "Order cancelled".

## 4. After checks

BLOCK 3 the same day and the next day: no rows. BLOCK 4: every `captured` row is refunded from its page. In the API log, the warning
`VoidPayment: the provider did not cancel the payment` is normal for Paymob; for Stripe it goes to Opus.

## 5. Rollback

The older web is safe: it shows the late payment and refunds it, without the sentence, and lists the cancellation twice in the timeline
(tested). The older API brings the callback failure back, so prefer going forward, and never go back while a refund is unconfirmed
(BLOCK 5 of `w3b2a-owner-counts.sql`). The database needs nothing.
