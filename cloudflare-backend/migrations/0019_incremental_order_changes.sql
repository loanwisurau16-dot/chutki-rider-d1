-- Incremental order-card updates for Store and Admin panels.
-- GPS-only rider coordinates are intentionally excluded to avoid high-frequency event churn.
CREATE TABLE IF NOT EXISTS order_change_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  order_id TEXT NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0,1))
);

CREATE INDEX IF NOT EXISTS idx_order_change_events_scope_id
ON order_change_events(scope,id);

CREATE TRIGGER IF NOT EXISTS trg_order_change_events_insert
AFTER INSERT ON orders
BEGIN
  INSERT INTO order_change_events(scope,order_id,is_deleted)
  VALUES ('__admin__',NEW.id,0),(NEW.store_id,NEW.id,0);

  INSERT INTO order_change_events(scope,order_id,is_deleted)
  SELECT '__admin__',id,0 FROM orders
  WHERE id<>NEW.id
    AND COALESCE(NULLIF(batch_group_id,''),id)=COALESCE(NULLIF(NEW.batch_group_id,''),NEW.id)
  UNION
  SELECT store_id,id,0 FROM orders
  WHERE id<>NEW.id
    AND COALESCE(NULLIF(batch_group_id,''),id)=COALESCE(NULLIF(NEW.batch_group_id,''),NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS trg_order_change_events_update
AFTER UPDATE ON orders
WHEN
  OLD.store_id IS NOT NEW.store_id OR
  OLD.customer_id IS NOT NEW.customer_id OR
  OLD.rider_id IS NOT NEW.rider_id OR
  OLD.status IS NOT NEW.status OR
  OLD.subtotal_paise IS NOT NEW.subtotal_paise OR
  OLD.discount_paise IS NOT NEW.discount_paise OR
  OLD.delivery_fee_paise IS NOT NEW.delivery_fee_paise OR
  OLD.total_paise IS NOT NEW.total_paise OR
  OLD.payment_status IS NOT NEW.payment_status OR
  OLD.payment_method IS NOT NEW.payment_method OR
  OLD.pickup_code_hash IS NOT NEW.pickup_code_hash OR
  OLD.rider_accepted_at IS NOT NEW.rider_accepted_at OR
  OLD.pickup_verified_at IS NOT NEW.pickup_verified_at OR
  OLD.delivery_otp_hash IS NOT NEW.delivery_otp_hash OR
  OLD.delivery_otp_expires_at IS NOT NEW.delivery_otp_expires_at OR
  OLD.delivery_proof_photo IS NOT NEW.delivery_proof_photo OR
  OLD.cancellation_locked IS NOT NEW.cancellation_locked OR
  OLD.order_notes IS NOT NEW.order_notes OR
  OLD.order_notes_updated_at IS NOT NEW.order_notes_updated_at OR
  OLD.order_notes_updated_by IS NOT NEW.order_notes_updated_by OR
  OLD.cancel_reason IS NOT NEW.cancel_reason OR
  OLD.transaction_id IS NOT NEW.transaction_id OR
  OLD.payment_reference IS NOT NEW.payment_reference OR
  OLD.emergency_alert IS NOT NEW.emergency_alert OR
  OLD.bill_printed IS NOT NEW.bill_printed OR
  OLD.bill_printed_at IS NOT NEW.bill_printed_at OR
  OLD.batch_group_id IS NOT NEW.batch_group_id OR
  OLD.customer_address IS NOT NEW.customer_address OR
  OLD.customer_phone IS NOT NEW.customer_phone OR
  OLD.delivery_latitude IS NOT NEW.delivery_latitude OR
  OLD.delivery_longitude IS NOT NEW.delivery_longitude
BEGIN
  INSERT INTO order_change_events(scope,order_id,is_deleted)
  VALUES ('__admin__',NEW.id,0),(NEW.store_id,NEW.id,0);

  INSERT INTO order_change_events(scope,order_id,is_deleted)
  SELECT OLD.store_id,OLD.id,1
  WHERE OLD.store_id IS NOT NEW.store_id;

  -- Status/group changes affect the displayed checkout-store count on every sibling card.
  INSERT INTO order_change_events(scope,order_id,is_deleted)
  SELECT '__admin__',id,0 FROM orders
  WHERE id<>NEW.id
    AND COALESCE(NULLIF(batch_group_id,''),id) IN (
      COALESCE(NULLIF(OLD.batch_group_id,''),OLD.id),
      COALESCE(NULLIF(NEW.batch_group_id,''),NEW.id)
    )
  UNION
  SELECT store_id,id,0 FROM orders
  WHERE id<>NEW.id
    AND COALESCE(NULLIF(batch_group_id,''),id) IN (
      COALESCE(NULLIF(OLD.batch_group_id,''),OLD.id),
      COALESCE(NULLIF(NEW.batch_group_id,''),NEW.id)
    );
END;

CREATE TRIGGER IF NOT EXISTS trg_order_change_events_delete
AFTER DELETE ON orders
BEGIN
  INSERT INTO order_change_events(scope,order_id,is_deleted)
  VALUES ('__admin__',OLD.id,1),(OLD.store_id,OLD.id,1);

  INSERT INTO order_change_events(scope,order_id,is_deleted)
  SELECT '__admin__',id,0 FROM orders
  WHERE COALESCE(NULLIF(batch_group_id,''),id)=COALESCE(NULLIF(OLD.batch_group_id,''),OLD.id)
  UNION
  SELECT store_id,id,0 FROM orders
  WHERE COALESCE(NULLIF(batch_group_id,''),id)=COALESCE(NULLIF(OLD.batch_group_id,''),OLD.id);
END;

-- Payment screenshots live in admin_documents rather than orders.
CREATE TRIGGER IF NOT EXISTS trg_order_change_events_payment_proof_insert
AFTER INSERT ON admin_documents
WHEN NEW.path GLOB 'payment_proofs/*'
BEGIN
  INSERT INTO order_change_events(scope,order_id,is_deleted)
  VALUES ('__admin__',substr(NEW.path,length('payment_proofs/')+1),0);
END;

CREATE TRIGGER IF NOT EXISTS trg_order_change_events_payment_proof_update
AFTER UPDATE ON admin_documents
WHEN NEW.path GLOB 'payment_proofs/*' OR OLD.path GLOB 'payment_proofs/*'
BEGIN
  INSERT INTO order_change_events(scope,order_id,is_deleted)
  SELECT '__admin__',substr(NEW.path,length('payment_proofs/')+1),0
  WHERE NEW.path GLOB 'payment_proofs/*';

  INSERT INTO order_change_events(scope,order_id,is_deleted)
  SELECT '__admin__',substr(OLD.path,length('payment_proofs/')+1),1
  WHERE OLD.path GLOB 'payment_proofs/*' AND OLD.path IS NOT NEW.path;
END;

CREATE TRIGGER IF NOT EXISTS trg_order_change_events_payment_proof_delete
AFTER DELETE ON admin_documents
WHEN OLD.path GLOB 'payment_proofs/*'
BEGIN
  INSERT INTO order_change_events(scope,order_id,is_deleted)
  VALUES ('__admin__',substr(OLD.path,length('payment_proofs/')+1),1);
END;
