-- Rider COD and financial sync repeatedly aggregate delivered orders by Rider.
-- Keep those summaries inside the delivered-order subset and cover the COD predicates.
CREATE INDEX IF NOT EXISTS idx_orders_rider_delivered_cod
ON orders(rider_id,id,total_paise,payment_status,payment_method,transaction_id,payment_reference)
WHERE LOWER(status)='delivered';
