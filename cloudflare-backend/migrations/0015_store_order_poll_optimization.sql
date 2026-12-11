-- Reduce Store order polling scans without slowing the 2-second foreground refresh.
-- The expression index turns the checkout sibling-count subquery into an indexed lookup.
CREATE INDEX IF NOT EXISTS idx_orders_effective_group_status
ON orders(COALESCE(NULLIF(batch_group_id,''),id),LOWER(status));

-- One integer token per Store lets unchanged polls return without re-reading orders/items.
CREATE TABLE IF NOT EXISTS store_order_versions (
  store_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0
);


CREATE TRIGGER IF NOT EXISTS trg_orders_store_version_insert
AFTER INSERT ON orders
BEGIN
  INSERT INTO store_order_versions(store_id,version) VALUES(NEW.store_id,1)
  ON CONFLICT(store_id) DO UPDATE SET version=version+1;
END;

DROP TRIGGER IF EXISTS trg_orders_store_version_update;

CREATE TRIGGER IF NOT EXISTS trg_orders_store_version_card_update
AFTER UPDATE ON orders
WHEN OLD.store_id = NEW.store_id AND (
  OLD.customer_id IS NOT NEW.customer_id OR
  OLD.rider_id IS NOT NEW.rider_id OR
  OLD.rider_accepted_at IS NOT NEW.rider_accepted_at OR
  OLD.pickup_code_hash IS NOT NEW.pickup_code_hash OR
  OLD.pickup_verified_at IS NOT NEW.pickup_verified_at OR
  OLD.cancellation_locked IS NOT NEW.cancellation_locked OR
  OLD.subtotal_paise IS NOT NEW.subtotal_paise OR
  OLD.delivery_fee_paise IS NOT NEW.delivery_fee_paise OR
  OLD.total_paise IS NOT NEW.total_paise OR
  OLD.payment_status IS NOT NEW.payment_status OR
  OLD.payment_method IS NOT NEW.payment_method OR
  OLD.customer_address IS NOT NEW.customer_address OR
  OLD.customer_phone IS NOT NEW.customer_phone OR
  OLD.delivery_latitude IS NOT NEW.delivery_latitude OR
  OLD.delivery_longitude IS NOT NEW.delivery_longitude OR
  OLD.cancel_reason IS NOT NEW.cancel_reason
)
BEGIN
  INSERT INTO store_order_versions(store_id,version) VALUES(NEW.store_id,1)
  ON CONFLICT(store_id) DO UPDATE SET version=version+1;
END;

-- Checkout group count is shown on every Store order card. If one member's
-- status/group changes, invalidate the version for all sibling Stores.
CREATE TRIGGER IF NOT EXISTS trg_orders_store_version_group_update
AFTER UPDATE ON orders
WHEN OLD.status IS NOT NEW.status OR OLD.batch_group_id IS NOT NEW.batch_group_id
BEGIN
  INSERT INTO store_order_versions(store_id,version)
  SELECT DISTINCT store_id,1 FROM orders
  WHERE COALESCE(NULLIF(batch_group_id,''),id)=COALESCE(NULLIF(NEW.batch_group_id,''),NEW.id)
  ON CONFLICT(store_id) DO UPDATE SET version=version+1;
  INSERT INTO store_order_versions(store_id,version)
  SELECT DISTINCT store_id,1 FROM orders
  WHERE COALESCE(NULLIF(batch_group_id,''),id)=COALESCE(NULLIF(OLD.batch_group_id,''),OLD.id)
  ON CONFLICT(store_id) DO UPDATE SET version=version+1;
END;

CREATE TRIGGER IF NOT EXISTS trg_orders_store_version_move
AFTER UPDATE ON orders
WHEN OLD.store_id <> NEW.store_id
BEGIN
  INSERT INTO store_order_versions(store_id,version) VALUES(NEW.store_id,1)
  ON CONFLICT(store_id) DO UPDATE SET version=version+1;
  INSERT INTO store_order_versions(store_id,version) VALUES(OLD.store_id,1)
  ON CONFLICT(store_id) DO UPDATE SET version=version+1;
END;

CREATE TRIGGER IF NOT EXISTS trg_orders_store_version_delete
AFTER DELETE ON orders
BEGIN
  INSERT INTO store_order_versions(store_id,version) VALUES(OLD.store_id,1)
  ON CONFLICT(store_id) DO UPDATE SET version=version+1;
END;
