-- Wave 3b-2a - refund money that is never paid twice and can always be finished.
-- Written by hand, NOT applied by the agent; the owner applies it to production BEFORE any release whose runtime
-- selects these columns.
-- Apply the whole file as ONE transaction (one run of the whole script; with psql add --single-transaction), never
-- statement by statement. ADD COLUMN locks payments.refunds until the commit, so no refund can be inserted between
-- the backfill and the default. Applied in pieces, a refund the running API inserts in that gap keeps sent_at NULL,
-- reads as "never sent" and can be paid twice.
-- Additive (MIGRATIONS.md section 1): five nullable columns, one column default, one backfill of pending rows and one
-- CHECK on payments.refunds. No new table, no new policy, no GRANT. The existing tenant_isolation policy is untouched.
SET row_security = off;

ALTER TABLE "payments"."refunds"
  ADD COLUMN "sent_at" TIMESTAMP(3),
  ADD COLUMN "settled_at" TIMESTAMP(3),
  ADD COLUMN "settled_by" TEXT,
  ADD COLUMN "settlement_note" TEXT,
  ADD COLUMN "failure_reason" TEXT;

-- A row still pending was (as far as anyone can know) sent: never send it again by itself.
UPDATE "payments"."refunds"
  SET "sent_at" = "occurred_at"
  WHERE "status" = 'pending' AND "sent_at" IS NULL;

-- Set AFTER the backfill so settled history stays NULL. The previous API does not name this column, so a row it
-- inserts from now on counts as sent. The new API always writes sent_at explicitly (NULL for a new reservation).
ALTER TABLE "payments"."refunds"
  ALTER COLUMN "sent_at" SET DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "payments"."refunds"
  ADD CONSTRAINT "refunds_status_check" CHECK ("status" IN ('pending', 'completed', 'failed')) NOT VALID;
ALTER TABLE "payments"."refunds" VALIDATE CONSTRAINT "refunds_status_check";

RESET row_security;
