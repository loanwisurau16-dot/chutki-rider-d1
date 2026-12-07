-- Prevent the same payment reference from being recorded as paid twice across Stores.
-- Production store_payouts was checked for duplicate paid references before this index was applied.
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_payouts_unique_paid_reference
ON store_payouts(lower(payment_reference))
WHERE UPPER(status)='PAID' AND TRIM(payment_reference)<>'';
