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

CREATE TRIGGER IF NOT EXISTS trg_orders_store_version_update
AFTER UPDATE ON orders
WHEN OLD.store_id = NEW.store_id
BEGIN
  INSERT INTO store_order_versions(store_id,version) VALUES(NEW.store_id,1)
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
;
END;

CREATE TRIGGER IF NOT EXISTS trg_orders_store_version_update
AFTER UPDATE ON orders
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
