-- Production D1 schema snapshot for chutki-production.
-- Generated from the existing production database on 2026-12-01.
-- Safe additive form: IF NOT EXISTS only. This file does not DROP, ALTER, or copy user data.
-- Do not replace this with the legacy riders/admin_settings schema from earlier project versions.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS app_settings (   key TEXT PRIMARY KEY,   value TEXT NOT NULL,   updated_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS delivery_earnings (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id),   order_id TEXT NOT NULL REFERENCES orders(id),   amount_paise INTEGER NOT NULL,   status TEXT DEFAULT 'pending',   created_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS order_events (   id TEXT PRIMARY KEY,   order_id TEXT NOT NULL REFERENCES orders(id),   actor_id TEXT REFERENCES users(id),   old_status TEXT,   new_status TEXT NOT NULL,   note TEXT,   created_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS order_items (   id TEXT PRIMARY KEY,   order_id TEXT NOT NULL REFERENCES orders(id),   product_id TEXT NOT NULL REFERENCES products(id),   product_name TEXT NOT NULL,   quantity INTEGER NOT NULL CHECK(quantity > 0),   unit_price_paise INTEGER NOT NULL );

CREATE TABLE IF NOT EXISTS orders (   id TEXT PRIMARY KEY,   customer_id TEXT NOT NULL REFERENCES users(id),   store_id TEXT NOT NULL REFERENCES stores(id),   rider_id TEXT REFERENCES users(id),   status TEXT NOT NULL DEFAULT 'placed',   subtotal_paise INTEGER NOT NULL,   delivery_fee_paise INTEGER NOT NULL DEFAULT 0,   total_paise INTEGER NOT NULL,   payment_status TEXT NOT NULL DEFAULT 'pending',   payment_method TEXT,   pickup_code_hash TEXT,   created_at TEXT DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT DEFAULT CURRENT_TIMESTAMP , delivery_latitude REAL, delivery_longitude REAL, rider_accepted_at TEXT, pickup_verified_at TEXT, delivery_otp_hash TEXT, delivery_otp_expires_at TEXT, delivery_proof_photo TEXT, cancellation_locked INTEGER NOT NULL DEFAULT 0, rider_latitude REAL, rider_longitude REAL, rider_accuracy REAL, distance_km REAL, rider_earning_paise INTEGER);

CREATE TABLE IF NOT EXISTS payments (   id TEXT PRIMARY KEY,   order_id TEXT NOT NULL REFERENCES orders(id),   gateway TEXT NOT NULL,   gateway_payment_id TEXT,   amount_paise INTEGER NOT NULL,   status TEXT NOT NULL DEFAULT 'pending',   created_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS products (   id TEXT PRIMARY KEY,   store_id TEXT NOT NULL REFERENCES stores(id),   name TEXT NOT NULL,   description TEXT,   price_paise INTEGER NOT NULL CHECK(price_paise >= 0),   stock INTEGER NOT NULL DEFAULT 0 CHECK(stock >= 0),   image_key TEXT,   active INTEGER NOT NULL DEFAULT 1,   created_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_agreement_acceptances (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, agreement_version TEXT NOT NULL, agreement_hash TEXT, agreement_title TEXT, privacy_title TEXT, accepted_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_cod_settlements (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),   payment_reference TEXT,   rider_note TEXT,   status TEXT NOT NULL DEFAULT 'pending'     CHECK (status IN ('pending', 'verified', 'rejected')),   admin_note TEXT,   verified_by TEXT REFERENCES users(id) ON DELETE SET NULL,   verified_at TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_feedback (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT, phone TEXT, subject TEXT, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', admin_reply TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_kyc_submissions (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE, license_number TEXT, vehicle_reg_number TEXT, id_last4 TEXT, emergency_contact_name TEXT, emergency_contact_phone TEXT, id_document_photo TEXT, selfie_photo TEXT, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT, submitted_at TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_order_location_history (id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, latitude REAL NOT NULL, longitude REAL NOT NULL, accuracy REAL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_payout_allocations (   id TEXT PRIMARY KEY,   payout_request_id TEXT NOT NULL     REFERENCES rider_payout_requests(id) ON DELETE RESTRICT,   earning_id TEXT NOT NULL UNIQUE     REFERENCES delivery_earnings(id) ON DELETE RESTRICT,   amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_payout_requests (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),   upi_id_snapshot TEXT,   status TEXT NOT NULL DEFAULT 'pending'     CHECK (status IN ('pending','approved','paid','rejected','cancelled')),   rider_note TEXT,   admin_note TEXT,   reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,   reviewed_at TEXT,   paid_at TEXT,   payment_reference TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_profiles (   rider_id TEXT PRIMARY KEY,   vehicle_type TEXT,   vehicle_number TEXT,   upi_id TEXT,   approved INTEGER NOT NULL DEFAULT 0     CHECK (approved IN (0, 1)),   online INTEGER NOT NULL DEFAULT 0     CHECK (online IN (0, 1)),   suspended INTEGER NOT NULL DEFAULT 0     CHECK (suspended IN (0, 1)),   admin_note TEXT,   rating_avg REAL NOT NULL DEFAULT 0,   rating_count INTEGER NOT NULL DEFAULT 0,   kyc_status TEXT NOT NULL DEFAULT 'pending',   kyc_document_key TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, shift_started_at INTEGER NOT NULL DEFAULT 0, last_seen TEXT, gps_accuracy REAL,   FOREIGN KEY (rider_id) REFERENCES users(id)     ON DELETE CASCADE );

CREATE TABLE IF NOT EXISTS rider_ratings (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE RESTRICT,   customer_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),   comment TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_security_logs (id TEXT PRIMARY KEY, rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, order_id TEXT, event_type TEXT NOT NULL, attempted_action TEXT, result TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS rider_sos_events (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,   latitude REAL,   longitude REAL,   message TEXT,   status TEXT NOT NULL DEFAULT 'open'     CHECK (status IN ('open', 'acknowledged', 'resolved', 'cancelled')),   acknowledged_by TEXT REFERENCES users(id) ON DELETE SET NULL,   acknowledged_at TEXT,   resolved_at TEXT,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS rider_status_events (   id TEXT PRIMARY KEY,   rider_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,   old_status TEXT,   new_status TEXT NOT NULL,   reason TEXT,   changed_by TEXT REFERENCES users(id) ON DELETE SET NULL,   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS stores (   id TEXT PRIMARY KEY,   owner_id TEXT NOT NULL REFERENCES users(id),   name TEXT NOT NULL,   address TEXT,   latitude REAL,   longitude REAL,   status TEXT NOT NULL DEFAULT 'pending',   created_at TEXT DEFAULT CURRENT_TIMESTAMP );

CREATE TABLE IF NOT EXISTS users (   id TEXT PRIMARY KEY,   email TEXT UNIQUE NOT NULL,   password_hash TEXT,   name TEXT NOT NULL,   phone TEXT,   role TEXT NOT NULL DEFAULT 'customer'     CHECK(role IN ('customer','store','rider','admin')),   status TEXT NOT NULL DEFAULT 'active'     CHECK(status IN ('active','blocked','pending')),   created_at TEXT DEFAULT CURRENT_TIMESTAMP , current_latitude REAL, current_longitude REAL, token_version INTEGER NOT NULL DEFAULT 0);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, created_at);

CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at);

CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id, status);

CREATE INDEX IF NOT EXISTS idx_orders_store ON orders(store_id, status);

CREATE INDEX IF NOT EXISTS idx_products_store ON products(store_id, active);

CREATE INDEX IF NOT EXISTS idx_rider_cod_settlements_rider_created ON rider_cod_settlements(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_cod_settlements_status_created ON rider_cod_settlements(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_payout_allocations_request ON rider_payout_allocations(payout_request_id);

CREATE INDEX IF NOT EXISTS idx_rider_payout_requests_rider_created ON rider_payout_requests(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_payout_requests_status_created ON rider_payout_requests(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_ratings_rider_created ON rider_ratings(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_sos_events_rider_created ON rider_sos_events(rider_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_status_events_rider_created ON rider_status_events(rider_id, created_at DESC);
