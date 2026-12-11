-- Admin Orders checks payment existence once per order. Without this index SQLite
-- scans the payments table for each row in the Admin order list.
CREATE INDEX IF NOT EXISTS idx_payments_order_id
ON payments(order_id);
