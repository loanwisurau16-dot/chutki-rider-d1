-- Chutki Rider — Cloudflare D1 SQLite Schema
-- Apply with: wrangler d1 execute chutki-rider-db --remote --file=./schema.sql

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS riders (
  uid TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  upi_id TEXT NOT NULL DEFAULT '',
  vehicle TEXT NOT NULL DEFAULT '',
  approved INTEGER NOT NULL DEFAULT 0,
  online INTEGER NOT NULL DEFAULT 0,
  suspended INTEGER NOT NULL DEFAULT 0,
  admin_note TEXT NOT NULL DEFAULT '',
  rating_avg REAL NOT NULL DEFAULT 5.0,
  rating_count INTEGER NOT NULL DEFAULT 0,
  lat REAL,
  lng REAL,
  accuracy INTEGER,
  speed_kmh INTEGER,
  bearing INTEGER,
  battery_pct INTEGER,
  last_seen INTEGER NOT NULL DEFAULT 0,
  shift_started_at INTEGER NOT NULL DEFAULT 0,
  agreement_accepted INTEGER NOT NULL DEFAULT 0,
  privacy_policy_accepted INTEGER NOT NULL DEFAULT 0,
  agreement_accepted_version TEXT NOT NULL DEFAULT '',
  agreement_accepted_hash TEXT NOT NULL DEFAULT '',
  agreement_accepted_at INTEGER NOT NULL DEFAULT 0,
  kyc_license_number TEXT NOT NULL DEFAULT '',
  kyc_vehicle_reg_number TEXT NOT NULL DEFAULT '',
  kyc_id_last4 TEXT NOT NULL DEFAULT '',
  kyc_emergency_contact_name TEXT NOT NULL DEFAULT '',
  kyc_emergency_contact_phone TEXT NOT NULL DEFAULT '',
  kyc_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED',
  kyc_note TEXT NOT NULL DEFAULT '',
  kyc_id_document_photo TEXT NOT NULL DEFAULT '',
  kyc_selfie_photo TEXT NOT NULL DEFAULT '',
  kyc_submitted_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_riders_email ON riders(email);
CREATE INDEX IF NOT EXISTS idx_riders_phone ON riders(phone);
CREATE INDEX IF NOT EXISTS idx_riders_online ON riders(online, approved, suspended);

CREATE TABLE IF NOT EXISTS stores (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT 'Gossaigaon Bazar',
  phone TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  location_link TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  batch_group_id TEXT NOT NULL DEFAULT '',
  customer_uid TEXT NOT NULL DEFAULT '',
  restaurant_id TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT 'Gossaigaon',
  customer_lat REAL,
  customer_lng REAL,
  location_link TEXT,
  payment_mode TEXT NOT NULL DEFAULT 'COD',
  payment_status TEXT NOT NULL DEFAULT 'PENDING',
  status TEXT NOT NULL DEFAULT 'PENDING',
  ready_for_pickup INTEGER NOT NULL DEFAULT 0,
  ready_for_pickup_at INTEGER,
  total_amount REAL NOT NULL DEFAULT 0.0,
  delivery_charge REAL,
  distance_km REAL,
  rider_per_km_rate REAL,
  rider_earning REAL,
  delivery_uid TEXT,
  assigned_rider_id TEXT,
  rider_accepted INTEGER,
  rider_accepted_at INTEGER,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  pickup_otp TEXT,
  pickup_otp_hash TEXT,
  pickup_verified INTEGER NOT NULL DEFAULT 0,
  pickup_verified_at INTEGER,
  cancellation_locked INTEGER NOT NULL DEFAULT 0,
  delivery_otp TEXT,
  delivery_otp_hash TEXT,
  delivery_otp_expires_at INTEGER,
  delivery_proof_photo TEXT,
  emergency_alert INTEGER NOT NULL DEFAULT 0,
  emergency_details TEXT,
  cancellation_requested INTEGER NOT NULL DEFAULT 0,
  cancellation_reason TEXT,
  last_location_update INTEGER,
  rider_lat REAL,
  rider_lng REAL,
  rejected_by_riders_json TEXT NOT NULL DEFAULT '{}',
  items_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_orders_delivery_uid ON orders(delivery_uid);
CREATE INDEX IF NOT EXISTS idx_orders_assigned_rider ON orders(assigned_rider_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS order_location_history (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_uid TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  accuracy INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_loc_order ON order_location_history(order_id, created_at);

CREATE TABLE IF NOT EXISTS rider_payouts (
  id TEXT PRIMARY KEY,
  rider_uid TEXT NOT NULL,
  rider_name TEXT NOT NULL,
  rider_phone TEXT NOT NULL DEFAULT '',
  rider_upi_id TEXT NOT NULL,
  amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',
  admin_ref TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payouts_rider ON rider_payouts(rider_uid, created_at);

CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY,
  rider_uid TEXT NOT NULL,
  rider_name TEXT NOT NULL,
  amount REAL NOT NULL,
  mode TEXT NOT NULL DEFAULT 'UPI',
  utr TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_settlements_rider ON settlements(rider_uid, created_at);

CREATE TABLE IF NOT EXISTS rider_ratings (
  id TEXT PRIMARY KEY,
  rider_uid TEXT NOT NULL,
  customer_name TEXT NOT NULL DEFAULT 'Customer',
  rating INTEGER NOT NULL DEFAULT 5,
  comment TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ratings_rider ON rider_ratings(rider_uid, created_at);

CREATE TABLE IF NOT EXISTS feedbacks (
  id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'RIDER',
  name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  admin_reply TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedbacks_uid ON feedbacks(uid, created_at);

CREATE TABLE IF NOT EXISTS emergency_requests (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'PENDING',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_emergencies_rider ON emergency_requests(rider_id, created_at);

CREATE TABLE IF NOT EXISTS rider_shift_logs (
  id TEXT PRIMARY KEY,
  rider_uid TEXT NOT NULL,
  action TEXT NOT NULL,
  shift_started_at INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agreement_audit_logs (
  id TEXT PRIMARY KEY,
  rider_uid TEXT NOT NULL,
  agreement_version TEXT NOT NULL,
  agreement_hash TEXT NOT NULL,
  agreement_title TEXT NOT NULL DEFAULT '',
  privacy_policy_title TEXT NOT NULL DEFAULT '',
  accepted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rider_security_logs (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  attempted_action TEXT NOT NULL,
  result TEXT NOT NULL DEFAULT 'BLOCKED',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS password_reset_requests (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  upi_id TEXT NOT NULL DEFAULT 'gossaigaonbazar@apl',
  rider_base_fee REAL NOT NULL DEFAULT 25.0,
  distance_earnings_enabled INTEGER NOT NULL DEFAULT 1,
  rider_per_km_rate REAL NOT NULL DEFAULT 10.0,
  rider_distance_base_pay REAL NOT NULL DEFAULT 0.0,
  rider_base_distance_km REAL NOT NULL DEFAULT 0.0,
  rider_min_trip_earning REAL NOT NULL DEFAULT 0.0,
  distance_road_multiplier REAL NOT NULL DEFAULT 1.0,
  max_rider_cash_limit REAL NOT NULL DEFAULT 3000.0,
  rider_accept_timeout_sec INTEGER NOT NULL DEFAULT 45,
  min_rider_payout REAL NOT NULL DEFAULT 10.0,
  max_rider_payout REAL NOT NULL DEFAULT 10000.0,
  min_rider_cod_deposit REAL NOT NULL DEFAULT 10.0,
  max_rider_cod_deposit REAL NOT NULL DEFAULT 25000.0,
  allow_rider_pass_trip INTEGER NOT NULL DEFAULT 1,
  allow_rider_sos INTEGER NOT NULL DEFAULT 1,
  rider_announcement TEXT NOT NULL DEFAULT '',
  support_phone TEXT NOT NULL DEFAULT '',
  support_whatsapp TEXT NOT NULL DEFAULT '',
  support_hours TEXT NOT NULL DEFAULT '',
  daily_trip_target INTEGER NOT NULL DEFAULT 10,
  daily_bonus_amount REAL NOT NULL DEFAULT 100.0,
  require_delivery_photo INTEGER NOT NULL DEFAULT 0,
  maintenance_mode INTEGER NOT NULL DEFAULT 0,
  maintenance_message TEXT NOT NULL DEFAULT ''
);

INSERT OR IGNORE INTO admin_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS legal_documents (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  agreement_version TEXT NOT NULL DEFAULT '1.0',
  agreement_title TEXT NOT NULL DEFAULT 'Chutki Rider Partner Agreement',
  agreement_content TEXT NOT NULL DEFAULT '',
  privacy_policy_title TEXT NOT NULL DEFAULT 'Chutki Rider Privacy Policy',
  privacy_policy_content TEXT NOT NULL DEFAULT '',
  agreement_url TEXT NOT NULL DEFAULT '',
  privacy_policy_url TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0,
  require_agreement_acceptance INTEGER NOT NULL DEFAULT 1
);

INSERT OR IGNORE INTO legal_documents (id) VALUES (1);
