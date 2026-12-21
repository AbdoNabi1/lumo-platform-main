-- Wave 3b-1b-3 — returns that tell the truth: restock to the shipped warehouse, replay-safe return creation.
-- Written by hand, NOT applied by the agent; the owner applies it to production AFTER the bridge worker (T1a) is
-- running on every instance and BEFORE any release whose runtime selects these columns.
-- Additive / relaxing only (MIGRATIONS.md §1): one nullable column, one widened CHECK (the existing kind CHECK is
-- dropped and re-added with the same name), one new CHECK, one partial unique index and one partial read index on
-- inventory.inventory_adjustments; four columns, three CHECKs and one partial unique index on
-- returns.return_requests (section 4). No backfill, no data change, no new table, no new policy, no GRANT. Every existing
-- tenant_isolation policy is untouched, and so are inventory_adjustments_order_shipment_check and
-- inventory_adjustments_order_shipment_once_idx (the worker's schema probe vouches for exactly those). (A reader of
-- the OLD api would reject an unknown kind — the new kind is excluded from every history read that does not ask for it
-- with includeOrderReturns.)
SET row_security = off;

-- 1. history ledger: the order_return kind + the return it belongs to (a bare id, never an FK)
ALTER TABLE "inventory"."inventory_adjustments"
  ADD COLUMN "return_request_id" UUID;

ALTER TABLE "inventory"."inventory_adjustments" DROP CONSTRAINT "inventory_adjustments_kind_check";
ALTER TABLE "inventory"."inventory_adjustments"
  ADD CONSTRAINT "inventory_adjustments_kind_check"
  CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment', 'order_return'));

-- an order_return row names its order and its return, never a fulfilment, always PUTS stock back with the reason the
-- reason CHECK already allows, and always has a staff actor; every other kind carries no return id.
-- "non-blank" means at least one non-whitespace character (tab and newline do not count as content).
ALTER TABLE "inventory"."inventory_adjustments"
  ADD CONSTRAINT "inventory_adjustments_order_return_check"
  CHECK (
    ("kind" = 'order_return'
      AND "order_ref" IS NOT NULL AND "order_ref" ~ '[^[:space:]]'
      AND "return_request_id" IS NOT NULL
      AND "fulfillment_order_id" IS NULL
      AND "delta" > 0
      AND "reason" = 'return_restock'
      AND "actor_id" IS NOT NULL AND "actor_id" ~ '[^[:space:]]')
    OR ("kind" <> 'order_return' AND "return_request_id" IS NULL)
  );

-- 2. idempotency key per (return, physical stock row) — the claim target of RestockReturnedItems
CREATE UNIQUE INDEX "inventory_adjustments_order_return_once_idx"
  ON "inventory"."inventory_adjustments" ("tenant_id", "return_request_id", "item_id")
  WHERE "kind" = 'order_return';

-- 3. the ledger of ONE order (both system kinds, every physical row): the read of every restock decision
CREATE INDEX "inventory_adjustments_order_ledger_idx"
  ON "inventory"."inventory_adjustments" ("tenant_id", "order_ref", "item_id")
  WHERE "kind" IN ('order_shipment', 'order_return');

-- 4. returns: durable create-replay key + digest, the accept decision and the receipt evidence ({} = unset)
ALTER TABLE "returns"."return_requests"
  ADD COLUMN "submission_key" TEXT,
  ADD COLUMN "submission_digest" TEXT,
  ADD COLUMN "decision" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "receipt_evidence" JSONB NOT NULL DEFAULT '{}';

ALTER TABLE "returns"."return_requests" ADD CONSTRAINT "return_requests_submission_pair_check"
  CHECK (("submission_key" IS NULL) = ("submission_digest" IS NULL));
ALTER TABLE "returns"."return_requests" ADD CONSTRAINT "return_requests_submission_key_len_check"
  CHECK ("submission_key" IS NULL OR (length("submission_key") BETWEEN 1 AND 200));
ALTER TABLE "returns"."return_requests" ADD CONSTRAINT "return_requests_submission_digest_check"
  CHECK ("submission_digest" IS NULL OR "submission_digest" ~ '^[0-9a-f]{64}$');

CREATE UNIQUE INDEX "return_requests_submission_key_idx"
  ON "returns"."return_requests" ("tenant_id", "submission_key")
  WHERE "submission_key" IS NOT NULL;

RESET row_security;
