-- Wave 3b-2a (refund money): owner queries. Supabase SQL Editor, one block at a time, in the order of the runbook.
-- Every block only READS. The one script that changes anything is the migration itself (runbook step R4).

-- BLOCK 1 - before: is the database ready, and is this change not there yet?
-- Expected: sees_all_tenants = true, returns_wave_present = true, new_columns_present = 0, unknown_status = 0.
SELECT
  (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) AS sees_all_tenants,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'returns' AND table_name = 'return_requests'
          AND column_name = 'submission_key') AS returns_wave_present,
  (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'payments' AND table_name = 'refunds'
   AND column_name IN ('sent_at', 'settled_at', 'settled_by', 'settlement_note', 'failure_reason')) AS new_columns_present,
  (SELECT count(*) FROM payments.refunds WHERE status NOT IN ('pending', 'completed', 'failed')) AS unknown_status,
  (SELECT count(*) FROM payments.refunds) AS refunds_total;

-- BLOCK 2 - before: refunds that are not known to be paid. Every row is looked up at the payment provider first.
-- Expected: no rows. Rows do not stop the release, but each needs a written answer (runbook section 3).
SELECT r.status, r.tenant_id, i.provider, i.order_ref, r.amount_minor, i.currency, r.occurred_at,
       i.provider_transaction_ref, i.psp_reference, r.id AS refund_id, i.id AS payment_id
FROM payments.refunds r JOIN payments.payment_intents i ON i.id = r.intent_id
WHERE r.status IN ('pending', 'failed')
ORDER BY r.occurred_at DESC
LIMIT 200;

-- BLOCK 3 - before: returns with a refund decision that are still open. "refund_status" empty = Payments has no refund for it.
-- Expected: a list to go through, or no rows.
SELECT q.tenant_id, q.order_ref, q.id AS return_id, q.refund_decision->>'amountMinor' AS amount_minor,
       (SELECT string_agg(r.status, ', ' ORDER BY r.occurred_at) FROM payments.refunds r
        WHERE r.tenant_id = q.tenant_id AND r.idempotency_key LIKE q.id::text || ':refund%') AS refund_status
FROM returns.return_requests q
WHERE q.status = 'refund_requested'
ORDER BY q.updated_at DESC
LIMIT 200;

-- BLOCK 4 - after the migration. Expected: migration_ok = true, new_columns = 5, pending_without_sent = 0.
SELECT
  c.n = 5 AND d.ok AND k.ok AND p.n = 0 AS migration_ok,
  c.n AS new_columns, d.ok AS default_ok, k.ok AS status_check_ok, p.n AS pending_without_sent
FROM (SELECT count(*) n FROM information_schema.columns WHERE table_schema = 'payments' AND table_name = 'refunds'
      AND column_name IN ('sent_at', 'settled_at', 'settled_by', 'settlement_note', 'failure_reason') AND is_nullable = 'YES') c,
     (SELECT count(*) = 1 ok FROM information_schema.columns WHERE table_schema = 'payments' AND table_name = 'refunds'
      AND column_name = 'sent_at' AND column_default = 'CURRENT_TIMESTAMP') d,
     (SELECT count(*) = 1 ok FROM pg_constraint WHERE conname = 'refunds_status_check'
      AND conrelid = 'payments.refunds'::regclass AND convalidated) k,
     (SELECT count(*) n FROM payments.refunds WHERE status = 'pending' AND to_jsonb(refunds)->>'sent_at' IS NULL) p;

-- BLOCK 5 - any day after, and ALWAYS before the API is ever moved back: refunds that were sent and are not confirmed.
-- Expected: no rows. With a row the API must NOT go back: the old version would send that refund again.
SELECT r.tenant_id, i.provider, i.order_ref, r.amount_minor, i.currency, r.sent_at, now() AT TIME ZONE 'UTC' - r.sent_at AS waiting,
       i.provider_transaction_ref, i.psp_reference, r.id AS refund_id
FROM payments.refunds r JOIN payments.payment_intents i ON i.id = r.intent_id
WHERE r.status = 'pending'
ORDER BY r.occurred_at
LIMIT 200;

-- BLOCK 6 - after: who settled a refund by hand, and why.
SELECT r.settled_at, r.status, r.amount_minor, i.order_ref, r.settled_by, r.settlement_note, r.id AS refund_id
FROM payments.refunds r JOIN payments.payment_intents i ON i.id = r.intent_id
WHERE r.settled_by IS NOT NULL
ORDER BY r.settled_at DESC
LIMIT 100;
