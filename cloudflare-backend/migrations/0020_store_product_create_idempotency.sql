-- Prevent repeated product create requests from producing duplicate Store products.
-- Scope the key to the Store so identical request IDs from different Stores do not collide.
CREATE TABLE IF NOT EXISTS store_product_create_requests (
  store_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (store_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_store_product_create_requests_created_at
ON store_product_create_requests(created_at);
