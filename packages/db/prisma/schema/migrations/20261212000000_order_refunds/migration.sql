-- Additive order money record; apply with a bypass-capable migration role during the coordinated cutover.
SET row_security = off;

CREATE TABLE "orders"."order_refunds" (
  "id" UUID NOT NULL,
  "tenant_id" TEXT NOT NULL,
  "order_id" UUID NOT NULL,
  "payment_intent_id" UUID,
  "payment_refund_id" UUID,
  "source" TEXT NOT NULL
    CONSTRAINT "order_refunds_source_check" CHECK ("source" IN ('order_route', 'returns', 'payments_route', 'backfill')),
  "amount_minor" INTEGER NOT NULL
    CONSTRAINT "order_refunds_amount_positive_check" CHECK ("amount_minor" > 0),
  "currency" TEXT NOT NULL
    CONSTRAINT "order_refunds_currency_length_check" CHECK (char_length("currency") = 3),
  "refunded_at" TIMESTAMP(3) NOT NULL,
  "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "order_refunds_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "order_refunds_tenant_payment_refund_key"
  ON "orders"."order_refunds" ("tenant_id", "payment_refund_id");
CREATE INDEX "order_refunds_tenant_order_idx"
  ON "orders"."order_refunds" ("tenant_id", "order_id", "refunded_at");

ALTER TABLE "orders"."order_refunds" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "orders"."order_refunds" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "orders"."order_refunds";
CREATE POLICY tenant_isolation ON "orders"."order_refunds" FOR ALL
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

-- Count completed refunds without an eligible same-tenant, same-currency order.
DO $$
DECLARE skipped integer;
BEGIN
  SELECT count(*) INTO skipped
  FROM "payments"."refunds" AS r
  JOIN "payments"."payment_intents" AS pi
    ON pi."id" = r."intent_id" AND pi."tenant_id" = r."tenant_id"
  WHERE r."status" = 'completed'
    AND NOT EXISTS (
      SELECT 1 FROM "orders"."orders" AS o
      WHERE o."id"::text = lower(pi."order_ref") AND o."tenant_id" = pi."tenant_id" AND o."currency" = pi."currency"
    );
  RAISE NOTICE 'W3b1a: % completed payments.refunds row(s) have no matching order and were not backfilled', skipped;
END $$;

-- Cast the UUID side, never arbitrary order_ref; the text join may require a one-time hash join.
INSERT INTO "orders"."order_refunds"
  ("id", "tenant_id", "order_id", "payment_intent_id", "payment_refund_id", "source", "amount_minor", "currency", "refunded_at")
SELECT gen_random_uuid(), r."tenant_id", o."id", pi."id", r."id",
  CASE
    WHEN r."idempotency_key" IS NULL THEN 'backfill'
    WHEN left(r."idempotency_key", length(o."id"::text || ':order-refund')) = o."id"::text || ':order-refund' THEN 'order_route'
    WHEN r."idempotency_key" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:refund$'
      AND lower(left(r."idempotency_key", 36)) <> o."id"::text THEN 'returns'
    ELSE 'payments_route'
  END,
  r."amount_minor", pi."currency", r."occurred_at"
FROM "payments"."refunds" AS r
JOIN "payments"."payment_intents" AS pi
  ON pi."id" = r."intent_id" AND pi."tenant_id" = r."tenant_id"
JOIN "orders"."orders" AS o
  ON o."id"::text = lower(pi."order_ref") AND o."tenant_id" = pi."tenant_id" AND o."currency" = pi."currency"
WHERE r."status" = 'completed' AND r."amount_minor" > 0
ON CONFLICT ("tenant_id", "payment_refund_id") DO NOTHING;

RESET row_security;
