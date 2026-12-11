-- Exact read-only schema snapshot from chutki-production D1 (2026-12-03).
-- This file is for reference/fresh-environment setup only. Never apply to the populated production DB.
-- All tables and indexes use IF NOT EXISTS; no DROP, ALTER, or data-copy statements.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL DEFAULT '',
  actor_email TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS admin_documents (
  path TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_admin_docs_store_feedback_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'store_feedback/*';

CREATE INDEX IF NOT EXISTS idx_admin_docs_refund_requests_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'refund_requests/*';

CREATE INDEX IF NOT EXISTS idx_admin_docs_feedbacks_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'feedbacks/*';

CREATE INDEX IF NOT EXISTS idx_admin_docs_wallet_request_meta_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'wallet_request_meta/*';

CREATE INDEX IF NOT EXISTS idx_admin_docs_store_profile_settings_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'store/*/profile_settings';

CREATE INDEX IF NOT EXISTS idx_admin_docs_order_meta_updated
ON admin_documents(updated_at DESC)
WHERE path GLOB 'order_meta/*';

CREATE TABLE IF NOT EXISTS app_settings (   key TEXT PRIMARY KEY,   value TEXT NOT NULL,   updated_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS customer_account_deletion_requests (
   customer_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
   requested_at TEXT NOT NULL,
   scheduled_for TEXT NOT NULL,
   cancelled_at TEXT
 );

CREATE TABLE IF NOT EXISTS customer_auth_tokens (id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,purpose TEXT NOT NULL CHECK(purpose IN ('VERIFY_EMAIL','RESET_PASSWORD')),token_hash TEXT NOT NULL UNIQUE,expires_at TEXT NOT NULL,used_at TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS customer_checkout_requests (id TEXT PRIMARY KEY,customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,idempotency_key TEXT NOT NULL,payment_method TEXT NOT NULL CHECK(payment_method IN ('cod','upi','wallet')),transaction_id TEXT NOT NULL DEFAULT '',total_paise INTEGER NOT NULL CHECK(total_paise>0),created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, cashback_paise INTEGER NOT NULL DEFAULT 0,UNIQUE(customer_id,idempotency_key));

CREATE TABLE IF NOT EXISTS customer_favorites (customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(customer_id,product_id));

CREATE TABLE IF NOT EXISTS customer_feedback (id TEXT PRIMARY KEY,customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,subject TEXT NOT NULL,message TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'OPEN' CHECK(status IN ('OPEN','IN_PROGRESS','RESOLVED','CLOSED')),admin_reply TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS customer_memberships (
   customer_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
   plan_code TEXT NOT NULL,
   starts_at TEXT NOT NULL,
   expires_at TEXT NOT NULL,
   status TEXT NOT NULL DEFAULT 'ACTIVE',
   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
 );

CREATE TABLE IF NOT EXISTS customer_profiles (customer_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,address TEXT NOT NULL DEFAULT '',location_link TEXT NOT NULL DEFAULT '',referral_code TEXT,referred_by TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS customer_store_favorites (
   customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
   store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
   PRIMARY KEY(customer_id,store_id)
 );

CREATE TABLE IF NOT EXISTS delivery_earnings (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id),   order_id TEXT NOT NULL REFERENCES orders(id),   amount_paise INTEGER NOT NULL,   status TEXT DEFAULT 'pending',   created_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS order_events (   id TEXT PRIMARY KEY,   order_id TEXT NOT NULL REFERENCES orders(id),   actor_id TEXT REFERENCES users(id),   old_status TEXT,   new_status TEXT NOT NULL,   note TEXT,   created_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS order_items (   id TEXT PRIMARY KEY,   order_id TEXT NOT NULL REFERENCES orders(id),   product_id TEXT NOT NULL REFERENCES products(id),   product_name TEXT NOT NULL,   quantity INTEGER NOT NULL CHECK(quantity > 0),   unit_price_paise INTEGER NOT NULL );

CREATE TABLE IF NOT EXISTS orders (   id TEXT PRIMARY KEY,   customer_id TEXT NOT NULL REFERENCES users(id),   store_id TEXT NOT NULL REFERENCES stores(id),   rider_id TEXT REFERENCES users(id),   status TEXT NOT NULL DEFAULT 'placed',   subtotal_paise INTEGER NOT NULL,   delivery_fee_paise INTEGER NOT NULL DEFAULT 0,   total_paise INTEGER NOT NULL,   payment_status TEXT NOT NULL DEFAULT 'pending',   payment_method TEXT,   pickup_code_hash TEXT,   created_at TEXT DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT DEFAULT CURRENT_TIMESTAMP , delivery_latitude REAL, delivery_longitude REAL, rider_accepted_at TEXT, pickup_verified_at TEXT, delivery_otp_hash TEXT, delivery_otp_expires_at TEXT, delivery_proof_photo TEXT, cancellation_locked INTEGER NOT NULL DEFAULT 0, rider_latitude REAL, rider_longitude REAL, rider_accuracy REAL, distance_km REAL, rider_earning_paise INTEGER, order_notes TEXT, order_notes_updated_at TEXT, order_notes_updated_by TEXT, cancelled_by TEXT, cancel_reason TEXT, transaction_id TEXT, payment_reference TEXT, emergency_alert INTEGER NOT NULL DEFAULT 0, bill_printed INTEGER NOT NULL DEFAULT 0, bill_printed_at TEXT, checkout_request_id TEXT, batch_group_id TEXT NOT NULL DEFAULT '', customer_address TEXT NOT NULL DEFAULT '', customer_phone TEXT NOT NULL DEFAULT '', delivery_slot TEXT NOT NULL DEFAULT 'EXPRESS_15', discount_paise INTEGER NOT NULL DEFAULT 0, handling_fee_paise INTEGER NOT NULL DEFAULT 0, rider_tip_paise INTEGER NOT NULL DEFAULT 0, coupon_code TEXT NOT NULL DEFAULT '');

CREATE TABLE IF NOT EXISTS payments (   id TEXT PRIMARY KEY,   order_id TEXT NOT NULL REFERENCES orders(id),   gateway TEXT NOT NULL,   gateway_payment_id TEXT,   amount_paise INTEGER NOT NULL,   status TEXT NOT NULL DEFAULT 'pending',   created_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE INDEX IF NOT EXISTS idx_payments_order_id
  ON payments(order_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_one_active_gateway_attempt
  ON payments(UPPER(gateway),order_id)
  WHERE UPPER(gateway) IN ('PAYTM','FAMGATEWAY')
    AND LOWER(status) IN ('initiating','initiated','pending');

CREATE TABLE IF NOT EXISTS products (   id TEXT PRIMARY KEY,   store_id TEXT NOT NULL REFERENCES stores(id),   name TEXT NOT NULL,   description TEXT,   price_paise INTEGER NOT NULL CHECK(price_paise >= 0),   stock INTEGER NOT NULL DEFAULT 0 CHECK(stock >= 0),   image_key TEXT,   active INTEGER NOT NULL DEFAULT 1,   created_at TEXT DEFAULT CURRENT_TIMESTAMP , mrp_paise INTEGER NOT NULL DEFAULT 0, discount_percent INTEGER NOT NULL DEFAULT 0, category TEXT, search_keywords TEXT, available INTEGER NOT NULL DEFAULT 1, admin_approved INTEGER NOT NULL DEFAULT 0, approval_status TEXT NOT NULL DEFAULT 'PENDING', rejection_reason TEXT, approved_at TEXT, approved_by TEXT, rejected_at TEXT, rejected_by TEXT, updated_at TEXT);

CREATE TABLE IF NOT EXISTS refund_requests (id TEXT PRIMARY KEY,order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,amount_paise INTEGER NOT NULL CHECK(amount_paise >= 0),reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED','PROCESSED')),admin_note TEXT NOT NULL DEFAULT '',reviewed_by TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_agreement_acceptances (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, agreement_version TEXT NOT NULL, agreement_hash TEXT, agreement_title TEXT, privacy_title TEXT, accepted_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_cod_settlements (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),   payment_reference TEXT,   rider_note TEXT,   status TEXT NOT NULL DEFAULT 'pending'     CHECK (status IN ('pending', 'verified', 'rejected')),   admin_note TEXT,   verified_by TEXT REFERENCES users(id) ON DELETE SET NULL,   verified_at TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_cod_settlement_allocations (
  id TEXT PRIMARY KEY,
  settlement_id TEXT NOT NULL REFERENCES rider_cod_settlements(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(settlement_id,order_id)
);
CREATE INDEX IF NOT EXISTS idx_rider_cod_allocations_order ON rider_cod_settlement_allocations(order_id);
CREATE INDEX IF NOT EXISTS idx_rider_cod_allocations_settlement ON rider_cod_settlement_allocations(settlement_id);

CREATE TABLE IF NOT EXISTS rider_feedback (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT, phone TEXT, subject TEXT, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', admin_reply TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_kyc_submissions (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE, license_number TEXT, vehicle_reg_number TEXT, id_last4 TEXT, emergency_contact_name TEXT, emergency_contact_phone TEXT, id_document_photo TEXT, selfie_photo TEXT, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT, submitted_at TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_order_location_history (id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, latitude REAL NOT NULL, longitude REAL NOT NULL, accuracy REAL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_payout_allocations (   id TEXT PRIMARY KEY,   payout_request_id TEXT NOT NULL     REFERENCES rider_payout_requests(id) ON DELETE RESTRICT,   earning_id TEXT NOT NULL UNIQUE     REFERENCES delivery_earnings(id) ON DELETE RESTRICT,   amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_payout_allocation_parts (
  id TEXT PRIMARY KEY,
  payout_request_id TEXT NOT NULL REFERENCES rider_payout_requests(id) ON DELETE RESTRICT,
  earning_id TEXT NOT NULL REFERENCES delivery_earnings(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(payout_request_id,earning_id)
);

CREATE TABLE IF NOT EXISTS rider_payout_requests (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),   upi_id_snapshot TEXT,   status TEXT NOT NULL DEFAULT 'pending'     CHECK (status IN ('pending','approved','paid','rejected','cancelled')),   rider_note TEXT,   admin_note TEXT,   reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,   reviewed_at TEXT,   paid_at TEXT,   payment_reference TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS payout_payment_references (
  reference_norm TEXT PRIMARY KEY,
  payout_kind TEXT NOT NULL CHECK (payout_kind IN ('store','rider')),
  payout_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(payout_kind, payout_id)
);

CREATE TABLE IF NOT EXISTS rider_profiles (   rider_id TEXT PRIMARY KEY,   vehicle_type TEXT,   vehicle_number TEXT,   upi_id TEXT,   approved INTEGER NOT NULL DEFAULT 0     CHECK (approved IN (0, 1)),   online INTEGER NOT NULL DEFAULT 0     CHECK (online IN (0, 1)),   suspended INTEGER NOT NULL DEFAULT 0     CHECK (suspended IN (0, 1)),   admin_note TEXT,   rating_avg REAL NOT NULL DEFAULT 0,   rating_count INTEGER NOT NULL DEFAULT 0,   kyc_status TEXT NOT NULL DEFAULT 'pending',   kyc_document_key TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, shift_started_at INTEGER NOT NULL DEFAULT 0, last_seen TEXT, gps_accuracy REAL, cod_review_flagged INTEGER NOT NULL DEFAULT 0, cod_assignment_restricted INTEGER NOT NULL DEFAULT 0, cod_limit_breaches INTEGER NOT NULL DEFAULT 0, last_cod_breach_at TEXT, cod_restriction_reason TEXT, cod_auto_cleared_at TEXT, cod_settlement_verified_at TEXT,   FOREIGN KEY (rider_id) REFERENCES users(id)     ON DELETE CASCADE );

CREATE TABLE IF NOT EXISTS rider_ratings (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,   customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),   comment TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_security_logs (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, order_id TEXT, event_type TEXT NOT NULL, attempted_action TEXT, result TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_sos_events (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,   latitude REAL,   longitude REAL,   message TEXT,   status TEXT NOT NULL DEFAULT 'open'     CHECK (status IN ('open', 'acknowledged', 'resolved', 'cancelled')),   acknowledged_by TEXT REFERENCES users(id) ON DELETE SET NULL,   acknowledged_at TEXT,   resolved_at TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_status_events (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   old_status TEXT,   new_status TEXT NOT NULL,   reason TEXT,   changed_by TEXT REFERENCES users(id) ON DELETE SET NULL,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS service_areas (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS store_applications (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL COLLATE NOCASE, phone TEXT NOT NULL, cuisine TEXT NOT NULL DEFAULT '', address TEXT NOT NULL, upi_id TEXT NOT NULL DEFAULT '', latitude REAL NOT NULL, longitude REAL NOT NULL, password_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED')), reviewed_by TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at TEXT);

CREATE TABLE IF NOT EXISTS store_payouts (
  id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE RESTRICT,
  amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','PAID','REJECTED')),
  payment_reference TEXT NOT NULL DEFAULT '',
  payment_mode TEXT NOT NULL DEFAULT 'UPI',
  admin_note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS stores (   id TEXT PRIMARY KEY,   owner_id TEXT NOT NULL REFERENCES users(id),   name TEXT NOT NULL,   address TEXT,   latitude REAL,   longitude REAL,   status TEXT NOT NULL DEFAULT 'pending',   created_at TEXT DEFAULT CURRENT_TIMESTAMP , phone TEXT, cuisine TEXT, upi_id TEXT, hours TEXT, image_url TEXT, location_link TEXT, admin_note TEXT, approved INTEGER NOT NULL DEFAULT 0, is_open INTEGER NOT NULL DEFAULT 0, suspended INTEGER NOT NULL DEFAULT 0, updated_at TEXT);

CREATE TABLE IF NOT EXISTS users (   id TEXT PRIMARY KEY,   email TEXT UNIQUE NOT NULL,   password_hash TEXT,   name TEXT NOT NULL,   phone TEXT,   role TEXT NOT NULL DEFAULT 'customer'     CHECK(role IN ('customer','store','rider','admin')),   status TEXT NOT NULL DEFAULT 'active'     CHECK(status IN ('active','blocked','pending')),   created_at TEXT DEFAULT CURRENT_TIMESTAMP , current_latitude REAL, current_longitude REAL, token_version INTEGER NOT NULL DEFAULT 0, restriction_reason TEXT, restriction_note TEXT, restriction_expires_at TEXT, email_verified_at TEXT, email_verification_required INTEGER NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS wallet_accounts (
  customer_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance_paise INTEGER NOT NULL DEFAULT 0 CHECK(balance_paise >= 0),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS wallet_requests (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('DEPOSIT','WITHDRAWAL')),
  amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
  utr TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED')),
  admin_note TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
, payout_upi_id TEXT NOT NULL DEFAULT '');

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('CREDIT','DEBIT')),
  amount_paise INTEGER NOT NULL CHECK(amount_paise > 0),
  note TEXT NOT NULL DEFAULT '',
  reference_type TEXT NOT NULL DEFAULT 'ADMIN',
  reference_id TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_normalized ON users(lower(trim(email)));

CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at);

CREATE INDEX IF NOT EXISTS idx_admin_documents_updated ON admin_documents(updated_at);

CREATE INDEX IF NOT EXISTS idx_customer_auth_tokens_expiry ON customer_auth_tokens(expires_at);

CREATE INDEX IF NOT EXISTS idx_customer_auth_tokens_user_purpose ON customer_auth_tokens(user_id,purpose,created_at);

CREATE INDEX IF NOT EXISTS idx_customer_deletion_due ON customer_account_deletion_requests(scheduled_for,cancelled_at);

CREATE INDEX IF NOT EXISTS idx_customer_favorites_product ON customer_favorites(product_id);

CREATE INDEX IF NOT EXISTS idx_customer_feedback_customer ON customer_feedback(customer_id,created_at);

CREATE INDEX IF NOT EXISTS idx_customer_feedback_status ON customer_feedback(status,created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_profiles_referral ON customer_profiles(referral_code) WHERE referral_code IS NOT NULL AND referral_code <> '';

CREATE INDEX IF NOT EXISTS idx_customer_store_favorites_customer ON customer_store_favorites(customer_id,created_at);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_checkout_store ON orders(checkout_request_id,store_id) WHERE checkout_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at);

CREATE INDEX IF NOT EXISTS idx_orders_customer_batch ON orders(customer_id,batch_group_id,created_at);

CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id, status);

CREATE INDEX IF NOT EXISTS idx_orders_store ON orders(store_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_unique_upi_transaction ON orders(transaction_id) WHERE payment_method='upi' AND transaction_id<>'';

CREATE INDEX IF NOT EXISTS idx_products_store ON products(store_id, active);

CREATE INDEX IF NOT EXISTS idx_refund_requests_customer ON refund_requests(customer_id,created_at);

CREATE INDEX IF NOT EXISTS idx_refund_requests_status ON refund_requests(status,created_at);

CREATE INDEX IF NOT EXISTS idx_rider_cod_settlements_rider_created ON rider_cod_settlements(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_cod_settlements_status_created ON rider_cod_settlements(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_payout_allocations_request ON rider_payout_allocations(payout_request_id);

CREATE INDEX IF NOT EXISTS idx_rider_payout_allocation_parts_earning ON rider_payout_allocation_parts(earning_id);

CREATE INDEX IF NOT EXISTS idx_rider_payout_allocation_parts_request ON rider_payout_allocation_parts(payout_request_id);

CREATE INDEX IF NOT EXISTS idx_rider_payout_requests_rider_created ON rider_payout_requests(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_payout_requests_status_created ON rider_payout_requests(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_ratings_rider_created ON rider_ratings(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_sos_events_rider_created ON rider_sos_events(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_status_events_rider_created ON rider_status_events(rider_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_store_applications_pending_email ON store_applications(email) WHERE status='PENDING';

CREATE INDEX IF NOT EXISTS idx_store_applications_status_created ON store_applications(status,created_at);

CREATE INDEX IF NOT EXISTS idx_store_payouts_status ON store_payouts(status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_payouts_unique_paid_reference ON store_payouts(lower(payment_reference)) WHERE UPPER(status)='PAID' AND TRIM(payment_reference)<>'';


CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_requests_active_deposit_utr ON wallet_requests(lower(utr)) WHERE type='DEPOSIT' AND status IN ('PENDING','APPROVED') AND utr <> '';

CREATE INDEX IF NOT EXISTS idx_wallet_requests_status ON wallet_requests(status, created_at);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_customer ON wallet_transactions(customer_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_single_ref ON wallet_transactions(reference_type,reference_id) WHERE reference_type IN ('WALLET_REQUEST','ORDER_REFUND') AND reference_id<>'';

-- Shared production D1 query-performance indexes
CREATE INDEX IF NOT EXISTS idx_order_items_order_product ON order_items(order_id, product_id);
CREATE INDEX IF NOT EXISTS idx_orders_created_desc ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rider_order_location_order_created ON rider_order_location_history(order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_products_store_sellable_name ON products(store_id, active, available, admin_approved, name);
CREATE INDEX IF NOT EXISTS idx_stores_public_listing ON stores(name) WHERE approved=1 AND suspended=0;
CREATE INDEX IF NOT EXISTS idx_orders_store_created_desc ON orders(store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_effective_group_status ON orders(COALESCE(NULLIF(batch_group_id,''),id),LOWER(status));
CREATE INDEX IF NOT EXISTS idx_orders_rider_created_desc ON orders(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_rider_delivered_cod
ON orders(rider_id,id,total_paise,payment_status,payment_method,transaction_id,payment_reference)
WHERE LOWER(status)='delivered';




-- Change token for cheap Store order polling.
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
