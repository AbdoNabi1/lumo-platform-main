-- Wave 3b-3b (money that arrives after a cancellation; provider callbacks on Postgres): owner queries. Supabase SQL Editor,
-- one block at a time. Every block only READS. This wave has no migration.

-- BLOCK 1 - any day, also BEFORE this release: did any online payment ever get recorded?
-- Until this wave a provider's "paid" callback failed on Postgres (the provider's reference was looked up as a UUID).
-- `created` rows and no `captured` row for a provider = its payments were never recorded here. No rows = nobody has
-- opened an online payment, so nobody was affected.
SELECT i.provider, i.status, count(*) AS payments, round(sum(i.amount_minor) / 100.0, 2) AS amount, i.currency,
  min(i.created_at) AS first_opened, max(i.created_at) AS last_opened
FROM payments.payment_intents i
WHERE i.provider NOT IN ('cod', 'manual')
GROUP BY i.provider, i.status, i.currency
ORDER BY i.provider, i.status;

-- BLOCK 2 - only when BLOCK 1 shows open payments: which ones to look up in the provider's dashboard.
-- `look_for` is Paymob's order id, or Stripe's payment intent id. Paid there = that customer paid and we do not know it.
SELECT i.tenant_id, o.order_number, i.provider, i.psp_reference AS look_for, i.status,
  round(i.amount_minor / 100.0, 2) AS amount, i.currency, i.created_at AS opened_at,
  EXISTS (SELECT 1 FROM orders.order_events e
          WHERE e.order_id = o.id AND e.tenant_id = o.tenant_id AND e.type = 'cancelled') AS order_cancelled
FROM payments.payment_intents i
LEFT JOIN orders.orders o ON o.id::text = i.order_ref AND o.tenant_id = i.tenant_id
WHERE i.provider NOT IN ('cod', 'manual') AND i.psp_reference IS NOT NULL
  AND i.status NOT IN ('captured', 'partially_refunded', 'refunded')
ORDER BY i.created_at DESC
LIMIT 200;

-- BLOCK 3 - any day after: the payment is recorded and its order was not told. Expected: no rows (a row younger than a few
-- minutes may still be on its way). Any other row goes to Opus.
SELECT i.tenant_id, o.order_number, i.provider, i.status, round(i.amount_minor / 100.0, 2) AS amount, i.updated_at
FROM payments.payment_intents i
JOIN orders.orders o ON o.id::text = i.order_ref AND o.tenant_id = i.tenant_id
WHERE i.status IN ('captured', 'partially_refunded', 'refunded')
  AND NOT EXISTS (SELECT 1 FROM orders.order_events e
                  WHERE e.order_id = o.id AND e.tenant_id = o.tenant_id AND e.type IN ('paid', 'payment_received'))
ORDER BY i.updated_at DESC
LIMIT 200;

-- BLOCK 4 - any day after: customers who paid after the cancellation, and whether the money went back. A row that says
-- `captured` still has to be refunded from its order page.
SELECT p.tenant_id, o.order_number, i.provider, i.status AS payment, round(i.amount_minor / 100.0, 2) AS amount, i.currency,
  c.cancelled_at, p.paid_at
FROM (SELECT tenant_id, order_id, min(occurred_at) AS paid_at FROM orders.order_events
      WHERE type IN ('paid', 'payment_received') GROUP BY tenant_id, order_id) p
JOIN (SELECT tenant_id, order_id, min(occurred_at) AS cancelled_at FROM orders.order_events
      WHERE type = 'cancelled' GROUP BY tenant_id, order_id) c
  ON c.order_id = p.order_id AND c.tenant_id = p.tenant_id AND c.cancelled_at < p.paid_at
JOIN orders.orders o ON o.id = p.order_id AND o.tenant_id = p.tenant_id
JOIN payments.payment_intents i ON i.order_ref = o.id::text AND i.tenant_id = o.tenant_id
ORDER BY p.paid_at DESC
LIMIT 200;
