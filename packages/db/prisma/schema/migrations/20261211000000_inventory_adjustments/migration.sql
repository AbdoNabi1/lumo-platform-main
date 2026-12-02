-- Wave 3a-2 (W3a-D4/D8) — append-only history of staff-initiated stock changes (receive / adjust / transfer legs).
-- Written by hand, NOT applied by the agent; the owner applies it to production before the release whose runtime writes it.
-- Additive and expand-only (MIGRATIONS.md §1): one new table in the existing `inventory` schema; no backfill, no column
-- change, no change to any existing table or to the outbox.
--
-- WHAT THE TABLE HOLDS. One row per stock change a staff member made: the movement kind (receive, adjust, transfer_out,
-- transfer_in), the business reason, the change in on-hand (never 0 — no-ops are not logged), the on-hand and reserved
-- levels after the change, the acting staff id and an optional short note. History starts at deploy and covers staff
-- changes only (order-driven reserve/commit movements are not recorded here). The app only inserts; it never updates or
-- deletes a row. `product_ref`, `variant_ref`, `warehouse_id` and `item_id` are bare references (no FKs, D-002).
-- `variant_ref` is the variant the edit targeted, even when it went through a legacy product-level stock row.
--
-- ISOLATION. RLS ENABLE + FORCE with the standard `tenant_isolation` policy (USING + WITH CHECK). Every index leads with
-- the tenant (ADR-0008). No grants: earlier migrations add none.
SET row_security = off;

CREATE TABLE "inventory"."inventory_adjustments" (
  "id"             UUID         NOT NULL,
  "tenant_id"      TEXT         NOT NULL,
  "item_id"        UUID         NOT NULL,
  "product_ref"    TEXT         NOT NULL,
  "variant_ref"    TEXT,
  "warehouse_id"   TEXT         NOT NULL,
  "kind"           TEXT         NOT NULL
    CONSTRAINT "inventory_adjustments_kind_check" CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in')),
  "reason"         TEXT         NOT NULL DEFAULT 'correction'
    CONSTRAINT "inventory_adjustments_reason_check" CHECK ("reason" IN ('correction', 'count', 'received', 'return_restock', 'damaged', 'theft_or_loss', 'promotion_or_donation')),
  "delta"          INTEGER      NOT NULL
    CONSTRAINT "inventory_adjustments_delta_nonzero_check" CHECK ("delta" <> 0),
  "on_hand_after"  INTEGER      NOT NULL
    CONSTRAINT "inventory_adjustments_on_hand_after_check" CHECK ("on_hand_after" >= 0),
  "reserved_after" INTEGER      NOT NULL
    CONSTRAINT "inventory_adjustments_reserved_after_check" CHECK ("reserved_after" >= 0 AND "reserved_after" <= "on_hand_after"),
  "actor_id"       TEXT,
  "note"           TEXT
    CONSTRAINT "inventory_adjustments_note_length_check" CHECK ("note" IS NULL OR char_length("note") BETWEEN 1 AND 200),
  "created_at"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "inventory_adjustments_pkey" PRIMARY KEY ("id")
);

-- explicit names (<= 63 chars), tenant first (ADR-0008); pinned with `map:` in the Prisma model so `migrate diff` stays clean
CREATE INDEX "inventory_adjustments_tenant_created_idx"
  ON "inventory"."inventory_adjustments" ("tenant_id", "created_at" DESC, "id" DESC);
CREATE INDEX "inventory_adjustments_tenant_variant_idx"
  ON "inventory"."inventory_adjustments" ("tenant_id", "product_ref", "variant_ref", "created_at" DESC, "id" DESC);
CREATE INDEX "inventory_adjustments_tenant_item_idx"
  ON "inventory"."inventory_adjustments" ("tenant_id", "item_id", "created_at" DESC, "id" DESC);

ALTER TABLE "inventory"."inventory_adjustments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "inventory"."inventory_adjustments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "inventory"."inventory_adjustments";
CREATE POLICY tenant_isolation ON "inventory"."inventory_adjustments" FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

RESET row_security;
